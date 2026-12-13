/**
 * The green-baseline judge (ADR-0151): did one attempt epoch of a
 * refactor-scoped Task show a green run of the scope's test files, over the
 * code before the Task's implementation, before its first write to a scope
 * implementation file?
 *
 * A refactor reopening fixes a Finding by a behaviour-preserving change to
 * implementation files (a comment and a type narrowing in one, a switch made
 * exhaustive). No honest run is red before such a change, so it owes no I6
 * order; it owes the order I6 inverts instead: green, then the first
 * implementation write, then passing tests (the scope's passing-tests
 * obligation, judged apart). The green before the write is what tells a
 * refactor from a fix: a change that turns a red suite green changed
 * behaviour, and is an implementation.
 *
 * It reads the epoch exactly as I6 does (`readImplementationEpoch`: the same
 * admitted, qualifying runs, the same first implementation write) and a run
 * is green by I6's one rule (`isGreenRun`). The green is bound as I6's red is
 * (ADR-0127): it must have run over each implementation file at its
 * attempt-baseline or proof-baseline bytes, so a green over bytes the attempt
 * had already rewritten proves nothing about the code before it.
 *
 * Pure, total and deterministic over the ordered ledger facts.
 */

import { match } from "ts-pattern";
import type { Evidence } from "../machine/types";
import type { NonEmpty } from "./orchestration-contract";
import { isGreenRun, readImplementationEpoch, type EpochReading, type QualifyingRun } from "./red-then-green";
import type { RunRef, TestFileClassification } from "./red-then-green-types";
import type { TestEvidencePolicy } from "./test-evidence-policy";

/** A refactor scope's two file lists, each non-empty: the test files a green must run, the implementation files it precedes a write to. */
export type RefactorFiles = Readonly<{ testFiles: NonEmpty<string>; implementationFiles: NonEmpty<string> }>;

/**
 * Why the judge found no green baseline, one named step, with this precedence:
 *
 *   implementation-write-missing > green-missing
 *
 * - `implementation-write-missing`: the epoch wrote no scope implementation
 *   file, so there is no refactor in it to have preceded.
 * - `green-missing`: the first implementation write came before every
 *   qualifying green over the pre-implementation bytes. `untrustedOnly` is
 *   true when the epoch holds a TestRun that did not qualify, a green before
 *   the write over other bytes, or the Task's test result is Pi-structured:
 *   tests ran, but none counts.
 * - `ledger-unavailable` is minted by proof evaluation, never by the judge:
 *   no judgment reached it (the stored-evidence reconcile).
 */
export type GreenBaselineGap =
  | Readonly<{ kind: "implementation-write-missing" }>
  | Readonly<{ kind: "green-missing"; untrustedOnly: boolean }>
  | Readonly<{ kind: "ledger-unavailable" }>;

/**
 * The verdict over one epoch. `shown` names the first qualifying green over
 * the pre-implementation bytes and the first implementation write after it.
 */
export type GreenBaselineObservation =
  | Readonly<{ kind: "shown"; green: RunRef; implementationWrite: string }>
  | Readonly<{ kind: "unproven"; gap: GreenBaselineGap }>;

/**
 * Where one epoch stands on the green-first order at its latest fact:
 *
 * - `green-owed`: no implementation write and no qualifying green yet. The
 *   next implementation write breaks the order.
 * - `implementation-open`: a qualifying green, and no implementation write yet.
 * - `order-broken`: the first implementation write preceded every qualifying
 *   green. No later fact repairs the epoch.
 * - `shown`: the green, then the first implementation write.
 */
export type GreenBaselineProgress =
  | Readonly<{ kind: "green-owed" }>
  | Readonly<{ kind: "implementation-open"; green: RunRef }>
  | Readonly<{ kind: "order-broken"; implementationWrite: string }>
  | Readonly<{ kind: "shown"; green: RunRef; implementationWrite: string }>;

/** One epoch's progress, and whether it holds a run that could not count (the source of a gap's `untrustedOnly`). */
export type GreenBaselineReading = Readonly<{ progress: GreenBaselineProgress; holdsUntrustedRun: boolean }>;

/** The settlement receipt failure kind a green-baseline gap mints. */
export type GreenBaselineFailureKind = `proof:green-baseline-unproven:${GreenBaselineGap["kind"]}`;

const GREEN_BASELINE_FAILURE_PREFIX = "proof:green-baseline-unproven:";

/** The receipt failure kind one gap mints: each gap is its own kind, as each I6 gap is. */
export const greenBaselineFailureKind = (gap: GreenBaselineGap): GreenBaselineFailureKind =>
  `${GREEN_BASELINE_FAILURE_PREFIX}${gap.kind}`;

/** The classification the shared epoch reading takes: a refactor scope deletes and creates nothing it judges. */
const classificationOf = (files: RefactorFiles): TestFileClassification => Object.freeze({
  testFiles: files.testFiles,
  deletedTestFiles: Object.freeze([]),
  implementationFiles: files.implementationFiles,
  createdImplementationFiles: Object.freeze([]),
});

/** The qualifying greens before the epoch's first implementation write, split by whether each ran over the pre-implementation bytes. */
function greensBeforeWrite(epoch: EpochReading, testFiles: readonly string[]): Readonly<{ bound: QualifyingRun | undefined; unbound: boolean }> {
  const writeIndex = epoch.firstImplementationWrite?.index ?? Number.POSITIVE_INFINITY;
  const greens = epoch.qualifyingRuns.filter((run) => run.ref.index < writeIndex && isGreenRun(run, testFiles));
  return Object.freeze({
    bound: greens.find((run) => run.overPreImplementationBytes),
    unbound: greens.some((run) => !run.overPreImplementationBytes),
  });
}

/** The stage of the order an epoch's first implementation write and its first bound green before it put it at. */
function progressOf(write: string | null, green: RunRef | undefined): GreenBaselineProgress {
  if (write === null) return green === undefined ? Object.freeze({ kind: "green-owed" }) : Object.freeze({ kind: "implementation-open", green });
  if (green === undefined) return Object.freeze({ kind: "order-broken", implementationWrite: write });
  return Object.freeze({ kind: "shown", green, implementationWrite: write });
}

/**
 * Where one epoch stands on the green-first order at its latest fact: the
 * one fold the stop verdict (`judgeGreenBaseline`) reads.
 */
export function readGreenBaseline(
  events: readonly Evidence[],
  files: RefactorFiles,
  repositoryRoot: string,
  policy: TestEvidencePolicy,
): GreenBaselineReading {
  const epoch = readImplementationEpoch(events, classificationOf(files), repositoryRoot, policy);
  const greens = greensBeforeWrite(epoch, files.testFiles);
  const progress = progressOf(epoch.firstImplementationWrite?.path ?? null, greens.bound?.ref);
  return Object.freeze({ progress, holdsUntrustedRun: epoch.holdsUntrustedRun || greens.unbound });
}

const unproven = (gap: GreenBaselineGap): GreenBaselineObservation => Object.freeze({ kind: "unproven", gap: Object.freeze(gap) });

/**
 * The stop verdict a reading gives. A missing green is `untrustedOnly` when
 * the epoch holds a run that could not count or the Task's test result is
 * Pi-structured (`untrustedEvidence`).
 */
export function greenBaselineVerdict(reading: GreenBaselineReading, untrustedEvidence: boolean): GreenBaselineObservation {
  return match(reading.progress)
    .returnType<GreenBaselineObservation>()
    .with({ kind: "green-owed" }, { kind: "implementation-open" }, () => unproven({ kind: "implementation-write-missing" }))
    .with({ kind: "order-broken" }, () => unproven({ kind: "green-missing", untrustedOnly: untrustedEvidence || reading.holdsUntrustedRun }))
    .with({ kind: "shown" }, ({ green, implementationWrite }) => Object.freeze({ kind: "shown", green, implementationWrite }))
    .exhaustive();
}

/**
 * Judge the green baseline over one epoch's ordered events. `policy` is the
 * TaskGraph's test-evidence policy, the one admission rule I6 reads too;
 * `untrustedEvidence` is true when the Task's test result is Pi-structured.
 */
export function judgeGreenBaseline(
  events: readonly Evidence[],
  files: RefactorFiles,
  repositoryRoot: string,
  untrustedEvidence: boolean,
  policy: TestEvidencePolicy,
): GreenBaselineObservation {
  return greenBaselineVerdict(readGreenBaseline(events, files, repositoryRoot, policy), untrustedEvidence);
}

/** One gap as an operator reads it: its kind, marked when only untrusted runs were seen. */
export function describeGreenBaselineGap(gap: GreenBaselineGap): string {
  return match(gap)
    .with({ kind: "green-missing" }, ({ kind, untrustedOnly }) => (untrustedOnly ? `${kind} (only untrusted runs)` : kind))
    .with({ kind: "implementation-write-missing" }, { kind: "ledger-unavailable" }, ({ kind }) => kind)
    .exhaustive();
}
