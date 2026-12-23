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
 * admitted, qualifying runs, the same first implementation write, witnessed
 * by a ledger write or by a run's observed bytes, loom#397) and a run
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
import { isGreenRun, precedesFirstImplementationWrite, readImplementationEpoch, type EpochReading, type QualifyingRun } from "./red-then-green";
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
 *   the write that shows no pre-implementation bytes, or the Task's test result is Pi-structured:
 *   tests ran, but none counts.
 */
export type JudgedGreenBaselineGap =
  | Readonly<{ kind: "implementation-write-missing" }>
  | Readonly<{ kind: "green-missing"; untrustedOnly: boolean }>;

/**
 * Every gap a `green-baseline-unproven` failure names: the judge's, and
 * `ledger-unavailable`, which proof evaluation mints when no judgment reached
 * it (the stored-evidence reconcile) and the judge never does.
 */
export type GreenBaselineGap = JudgedGreenBaselineGap | Readonly<{ kind: "ledger-unavailable" }>;

/**
 * The verdict over one epoch. `shown` names the first qualifying green over
 * the pre-implementation bytes and the first implementation write after it.
 */
export type GreenBaselineObservation =
  | Readonly<{ kind: "shown"; green: RunRef; implementationWrite: string }>
  | Readonly<{ kind: "unproven"; gap: JudgedGreenBaselineGap }>;

/**
 * Where one epoch stands on the green-first order at its latest fact:
 *
 * - `green-owed`: no implementation write and no qualifying green yet. The
 *   next implementation write breaks the order.
 * - `implementation-open`: a qualifying green, and no implementation write yet.
 * - `order-broken`: the first implementation write preceded every qualifying
 *   green. No later fact repairs the epoch.
 * - `shown`: the green, then the first implementation write.
 *
 * The two stages a green is still missing from carry `untrustedRunSeen`: the
 * epoch holds a run that could not count (a TestRun that did not qualify, or
 * a green before the write over other bytes). It is the source of a gap's
 * `untrustedOnly` and of the refusal's note on runs that did not count.
 */
export type GreenBaselineProgress =
  | Readonly<{ kind: "green-owed"; untrustedRunSeen: boolean }>
  | Readonly<{ kind: "implementation-open"; green: RunRef }>
  | Readonly<{ kind: "order-broken"; implementationWrite: string; untrustedRunSeen: boolean }>
  | Readonly<{ kind: "shown"; green: RunRef; implementationWrite: string }>;

/** The settlement receipt failure kind a green-baseline gap mints. */
export type GreenBaselineFailureKind = `proof:green-baseline-unproven:${GreenBaselineGap["kind"]}`;

/** The receipt failure kind one gap mints: each gap is its own kind, as each I6 gap is. */
export const greenBaselineFailureKind = (gap: GreenBaselineGap): GreenBaselineFailureKind =>
  `proof:green-baseline-unproven:${gap.kind}`;

/** The classification the shared epoch reading takes: a refactor scope deletes and creates nothing it judges,
 *  and lists no Test Support File, so a write to one is no implementation write (ADR-0152). */
const classificationOf = (files: RefactorFiles): TestFileClassification => Object.freeze({
  testFiles: files.testFiles,
  deletedTestFiles: Object.freeze([]),
  testSupportFiles: Object.freeze([]),
  implementationFiles: files.implementationFiles,
  createdImplementationFiles: Object.freeze([]),
});

/** The qualifying greens before the epoch's first implementation write, split by whether each ran over the pre-implementation bytes. */
function greensBeforeWrite(epoch: EpochReading, testFiles: readonly string[]): Readonly<{ bound: QualifyingRun | undefined; unbound: boolean }> {
  const greens = epoch.qualifyingRuns.filter((run) => precedesFirstImplementationWrite(epoch, run) && isGreenRun(run, testFiles));
  return Object.freeze({
    bound: greens.find((run) => run.overPreImplementationBytes),
    unbound: greens.some((run) => !run.overPreImplementationBytes),
  });
}

/** The stage of the order an epoch's first implementation write and its first bound green before it put it at. */
function progressOf(write: string | null, green: RunRef | undefined, untrustedRunSeen: boolean): GreenBaselineProgress {
  if (write === null) {
    return green === undefined ? Object.freeze({ kind: "green-owed", untrustedRunSeen }) : Object.freeze({ kind: "implementation-open", green });
  }
  if (green === undefined) return Object.freeze({ kind: "order-broken", implementationWrite: write, untrustedRunSeen });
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
): GreenBaselineProgress {
  const epoch = readImplementationEpoch(events, classificationOf(files), repositoryRoot, policy);
  const greens = greensBeforeWrite(epoch, files.testFiles);
  return progressOf(epoch.firstImplementationWrite?.path ?? null, greens.bound?.ref, epoch.holdsUntrustedRun || greens.unbound);
}

const unproven = (gap: JudgedGreenBaselineGap): GreenBaselineObservation => Object.freeze({ kind: "unproven", gap: Object.freeze(gap) });

/**
 * The stop verdict a progress gives. A missing green is `untrustedOnly` when
 * the epoch holds a run that could not count or the Task's test result is
 * Pi-structured (`untrustedEvidence`).
 */
export function greenBaselineVerdict(progress: GreenBaselineProgress, untrustedEvidence: boolean): GreenBaselineObservation {
  return match(progress)
    .returnType<GreenBaselineObservation>()
    .with({ kind: "green-owed" }, { kind: "implementation-open" }, () => unproven({ kind: "implementation-write-missing" }))
    .with({ kind: "order-broken" }, ({ untrustedRunSeen }) => unproven({ kind: "green-missing", untrustedOnly: untrustedEvidence || untrustedRunSeen }))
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
