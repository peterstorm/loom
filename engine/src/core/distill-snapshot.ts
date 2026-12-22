/**
 * The Distill Snapshot (ADR-0068 §5): the bytes a Distill Task attempt's scope
 * held at registration, kept in Git's object store as one tree under
 * `distillSnapshotRef(authorityDigest)` so a pass that cannot prove it
 * preserved behaviour is written back.
 *
 * This module owns the pure half: the port the shells capture, restore and
 * discard through, its typed failures, and what a settlement means for the
 * attempt's bytes and for its snapshot (`distillSettlementOutcome`). The tree
 * itself is a scope tree (`scope-tree.ts`), and
 * `orchestration/distill-snapshot.ts` is the Git adapter. Pure.
 */
import { match } from "ts-pattern";
import { observableEntries } from "./file-list-entry";
import { distillSnapshotRef, isDistillTask } from "./distill-task";
import { nonEmpty, type DomainResult, type NonEmpty } from "./orchestration-contract";
import { receiptFaultOf, type FaultRecordingReceipt } from "./attempt-fault";
import { describeScopeTreeFailure, type ScopeTreeFailure } from "./scope-tree";
import type { ImplementationSettlementKind } from "./settlement-kind";

// ---------------------------------------------------------------------------
// The port
// ---------------------------------------------------------------------------

/** Why a snapshot operation did not happen. Expected failures are values. */
export type DistillSnapshotFailure =
  /** No snapshot is stored under the attempt's ref: never captured, or already discarded. */
  | Readonly<{ kind: "no-snapshot"; ref: string }>
  /** Its tree could not be captured, read or written. */
  | ScopeTreeFailure;

/** A stored, restored or discarded snapshot names its ref. */
export type DistillSnapshotResult = DomainResult<Readonly<{ ref: string }>, DistillSnapshotFailure>;

/**
 * Where a Distill Task attempt's scope bytes are kept. `scope` is the
 * attempt's own scope (`distillSnapshotScope`), as repository-relative paths.
 *
 * - `capture` stores each scope path as it is on disk (a missing path is
 *   absent from the snapshot) and replaces any snapshot the ref already holds.
 * - `restore` makes each scope path what the snapshot holds: bytes, the
 *   executable bit and symlinks written back, a path the snapshot lacks
 *   removed. It is idempotent and keeps the snapshot.
 * - `discard` forgets the snapshot; discarding none is not a failure.
 *
 * `Root` is the repository root as the shell types it: the core may not import
 * the shell's resolved base, so the port is parametric, and the git store takes
 * a `ResolvedBaseDirectory` (ADR-0116). Fakes keep the plain `string` default.
 */
export type DistillSnapshotPort<Root extends string = string> = Readonly<{
  capture: (root: Root, authorityDigest: string, scope: readonly string[]) => DistillSnapshotResult;
  restore: (root: Root, authorityDigest: string, scope: readonly string[]) => DistillSnapshotResult;
  discard: (root: Root, authorityDigest: string) => DistillSnapshotResult;
}>;

/** One failure as an operator reads it. */
export const describeDistillSnapshotFailure = (failure: DistillSnapshotFailure): string =>
  failure.kind === "no-snapshot" ? `no distill snapshot is stored under ${failure.ref}` : describeScopeTreeFailure(failure);

/**
 * The paths one attempt's snapshot covers: exactly the artifacts of its
 * attempt baseline, which are the paths `behaviour-preserved` judges
 * (`attemptScopeChangedPaths`). Registration captures them and settlement
 * restores them, so the two cannot name different scopes. A glob a graph
 * populated before ADR-0142 inherited (`unobservableGlobOf`) names no file
 * to snapshot or restore, and is left out.
 */
export const distillSnapshotScope = (
  attemptBaseline: readonly Readonly<{ artifact: string }>[] | undefined,
): readonly string[] => observableEntries((attemptBaseline ?? []).map(({ artifact }) => artifact));

// ---------------------------------------------------------------------------
// Settlement: what a settlement does with the attempt's bytes and its snapshot
// ---------------------------------------------------------------------------

/** What settlement does with a Distill Task attempt's bytes. */
export type DistillRestoreDecision =
  | Readonly<{ kind: "keep" }>
  | Readonly<{ kind: "restore"; after: NonEmpty<string> }>;

/** Whether a settled attempt's snapshot is still needed. */
export type DistillSnapshotRetention = "discard" | "keep";

/**
 * What this module reads of a settlement. It is declared here, not imported:
 * `core/implementation-application` reaches `distill-task`, so importing its
 * result type back would close an import cycle. Every
 * `ImplementationSettlementApplicationResult` has this shape, and a new
 * application or transition kind makes it unassignable here until
 * `distillSettlementOutcome` says what the kind means.
 */
export type DistillTrialSettlement =
  | Readonly<{
      kind: "applied";
      transition: Readonly<{
        kind: Exclude<ImplementationSettlementKind, "escalation-remediated">;
        receipt: FaultRecordingReceipt;
      }>;
    }>
  | Readonly<{ kind: "ignored" }>
  | Readonly<{ kind: "error" }>;

/**
 * Whether a receipt's attempt ended on the agent's own fault, before its bytes
 * were read (ADR-0130). A remediation receipt restates its escalation's failure
 * kinds but records no fault of its own (`receiptFaultOf`), so it never reads
 * as one.
 */
const endedOnAgentFault = (receipt: FaultRecordingReceipt): boolean => receiptFaultOf(receipt).party === "agent";

/** What one settlement means for a Distill Task attempt: its bytes, and its snapshot. */
export type DistillSettlementOutcome = Readonly<{
  /** Whether the shell writes the snapshot back before the settlement stands. */
  restore: DistillRestoreDecision;
  /** Whether the snapshot is still needed once the settlement is persisted. */
  retention: DistillSnapshotRetention;
}>;

const KEEP: DistillRestoreDecision = Object.freeze({ kind: "keep" });

/** An application that settled nothing changes nothing: bytes and snapshot both stay. */
const NOTHING_SETTLED: DistillSettlementOutcome = Object.freeze({ restore: KEEP, retention: "keep" });

/**
 * The one rule for which transition settles a snapshot. A semantic transition
 * (`implemented`, `retry-required`, `escalation-required`, and the
 * `escalation-remediated` receipt that restates an escalated attempt) judged
 * the scope bytes and restored them where they were unproven, so the snapshot
 * has no reader left. `infrastructure-blocked` judged nothing: its snapshot is
 * the only copy of the bytes the attempt started from, and it is kept for the
 * operator. Neither did a semantic receipt an agent fault caused (ADR-0130):
 * its attempt ended before its bytes were read, so its snapshot is kept too,
 * until the remediation of its escalation (if it escalated) retires it.
 */
const snapshotRetentionAfter = (receipt: FaultRecordingReceipt): DistillSnapshotRetention =>
  endedOnAgentFault(receipt)
    ? "keep"
    : match(receipt.transition)
      .with("implemented", "retry-required", "escalation-required", "escalation-remediated", (): DistillSnapshotRetention => "discard")
      .with("infrastructure-blocked", (): DistillSnapshotRetention => "keep")
      .exhaustive();

/**
 * What a settlement means for a Distill Task attempt, decided in one place.
 *
 * `restore`: the snapshot is written back exactly when the attempt changed
 * scope paths and the settlement is a semantic failure. The pass could not
 * prove it preserved behaviour, so its edits must not reach review; the
 * receipt's failure kinds become the evidence's `after`. `implemented` proved
 * the bytes, and an `infrastructure-blocked`, `ignored` or `error` application
 * judged nothing, so none of them restores.
 *
 * `retention`: `snapshotRetentionAfter` for an applied transition; an
 * `ignored` or `error` application settled nothing and keeps the snapshot.
 *
 * The shell reads `restore` of the trial settlement, with the attempt's raw
 * scope delta, and `retention` of the settlement it persisted.
 */
export const distillSettlementOutcome = (
  changedScopePaths: readonly string[],
  settlement: DistillTrialSettlement,
): DistillSettlementOutcome =>
  match(settlement)
    .with({ kind: "applied" }, ({ transition }) => Object.freeze({
      restore: match(transition.kind)
        .with("retry-required", "escalation-required", (): DistillRestoreDecision => {
          const after = nonEmpty(transition.receipt.failureKinds);
          return changedScopePaths.length === 0 || after === null || endedOnAgentFault(transition.receipt)
            ? KEEP
            : Object.freeze({ kind: "restore", after });
        })
        .with("implemented", "infrastructure-blocked", () => KEEP)
        .exhaustive(),
      retention: snapshotRetentionAfter(transition.receipt),
    }))
    .with({ kind: "ignored" }, { kind: "error" }, () => NOTHING_SETTLED)
    .exhaustive();

/** What `settledDistillSnapshotDigests` reads of a Task: its agent and its settlement receipts. */
export type DistillSnapshotHistory = Readonly<{
  agent?: unknown;
  implementation_attempt_history?: readonly (FaultRecordingReceipt & Readonly<{ authorityDigest: string }>)[];
}>;

/**
 * The attempts of a Distill Task whose snapshot nothing needs any more: every
 * attempt whose receipt `snapshotRetentionAfter` discards. Registration
 * discards these, so a snapshot whose discard was lost after its settlement
 * persisted does not outlive the Task's next attempt. Empty for any other
 * Task.
 */
export function settledDistillSnapshotDigests(task: DistillSnapshotHistory): readonly string[] {
  if (!isDistillTask(task)) return Object.freeze([]);
  const settled = (task.implementation_attempt_history ?? [])
    .filter((receipt) => snapshotRetentionAfter(receipt) === "discard")
    .map(({ authorityDigest }) => authorityDigest);
  return Object.freeze([...new Set(settled)]);
}

/** How a kept snapshot is named to the operator who may need its bytes. */
export const keptDistillSnapshotNote = (authorityDigest: string): string =>
  `the attempt's starting bytes are kept as the Git tree ${distillSnapshotRef(authorityDigest)}`;
