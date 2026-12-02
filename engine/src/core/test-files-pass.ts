/**
 * The test-files-pass judge (ADR-0106): did one attempt epoch hold a trusted
 * run, after the attempt's last write to a scope test file, that ran every
 * test file of a tests-only scope and passed?
 *
 * A tests-only reopening (ADR-0093) of a Task whose Verification Policy waives
 * regression owes this instead of `regression-test-pass`: the waiver takes away
 * the full suite (an Acceptance Contract's red window keeps it red by design),
 * never the proof that the tests the attempt added pass.
 *
 * A run counts when it qualifies exactly as an I6 run does (an admitted TestRun
 * with an exit code and recorded per-file results, `admitsTestRun`), every
 * reported file reaching a scope test file only through `attributedResults`.
 * It passes when it is I6's green over the scope's test files: exit 0, and each
 * test file collected, with at least one testcase that ran, none failed and no
 * collection error.
 *
 * Pure, total and deterministic over the ordered ledger facts.
 */

import type { Evidence } from "../machine/types";
import { normalizePlanPath } from "./plan-path-match";
import { attributedResults } from "./red-then-green";
import type { RunRef, TestFileResult } from "./red-then-green-types";
import { repositoryRelative } from "./report-file-attribution";
import { admitsTestRun, type TestEvidencePolicy } from "./test-evidence-policy";

/**
 * Why the judge found no run proving the scope's test files pass, one named step:
 *
 * - `run-missing`: no qualifying run after the last scope test-file write.
 *   `untrustedOnly` is true when a non-qualifying TestRun followed that write
 *   (an agent's own command in an engine-run graph, a run with no report) or
 *   the Task's test result is Pi-structured: tests ran, but none counts.
 * - `run-before-last-test-write`: qualifying runs exist, all before the
 *   attempt's last write to `lastTestWrite`, so none ran the final bytes.
 * - `test-file-not-collected`, `test-file-collection-error`,
 *   `test-file-failed`, `test-file-ran-no-tests`: the last qualifying run after
 *   the write, judged file by file in scope order, the first problem of the
 *   first file that has one. `file` is a scope test file.
 * - `runner-exit-nonzero`: that run passed every scope test file, but its
 *   runner exited `exit`.
 */
export type JudgedTestFilesPassGap =
  | Readonly<{ kind: "run-missing"; untrustedOnly: boolean }>
  | Readonly<{ kind: "run-before-last-test-write"; lastTestWrite: string }>
  | Readonly<{ kind: "test-file-not-collected"; run: RunRef; file: string }>
  | Readonly<{ kind: "test-file-collection-error"; run: RunRef; file: string }>
  | Readonly<{ kind: "test-file-failed"; run: RunRef; file: string; failed: number }>
  | Readonly<{ kind: "test-file-ran-no-tests"; run: RunRef; file: string }>
  | Readonly<{ kind: "runner-exit-nonzero"; run: RunRef; exit: number }>;

/**
 * Why a `test-files-pass` obligation failed, as its stored failure carries it:
 * a judged gap, or `ledger-unavailable`, which proof evaluation adds when no
 * judgment reached it.
 */
export type TestFilesPassGap = JudgedTestFilesPassGap | Readonly<{ kind: "ledger-unavailable" }>;

/** The gaps that name one scope test file. */
export type TestFileGap = Extract<JudgedTestFilesPassGap, { file: string }>;

/**
 * The verdict over one epoch. `passed` names the first passing run after the
 * last scope test-file write, and that write's scope file, or null when the
 * epoch wrote none (the test change came in an earlier attempt of the lineage).
 */
export type TestFilesPassObservation =
  | Readonly<{ kind: "passed"; run: RunRef; lastTestWrite: string | null }>
  | Readonly<{ kind: "unproven"; gap: JudgedTestFilesPassGap }>;

/** The settlement receipt failure kind a test-files-pass gap mints. */
export type TestFilesPassFailureKind = `proof:test-files-pass-unproven:${TestFilesPassGap["kind"]}`;

const TEST_FILES_PASS_FAILURE_PREFIX = "proof:test-files-pass-unproven:";

/** The receipt failure kind one gap mints: each gap is its own kind, as each I6 gap is. */
export const testFilesPassFailureKind = (gap: TestFilesPassGap): TestFilesPassFailureKind =>
  `${TEST_FILES_PASS_FAILURE_PREFIX}${gap.kind}`;

type TestRunFact = Extract<Evidence, { kind: "TestRun" }>;

type QualifyingRun = Readonly<{
  ref: RunRef;
  exit: number;
  results: ReadonlyMap<string, readonly TestFileResult[]>;
}>;

/** One epoch read once: the last scope test-file write and every TestRun after it, in ledger order. */
type EpochReading = Readonly<{
  lastTestWrite: Readonly<{ index: number; path: string }> | null;
  qualifyingRuns: readonly QualifyingRun[];
  untrustedRunIndexes: readonly number[];
}>;

function qualifying(
  run: TestRunFact,
  index: number,
  scopeTestFiles: readonly string[],
  repositoryRoot: string,
  policy: TestEvidencePolicy,
): QualifyingRun | null {
  const results = admitsTestRun(policy, run) ? attributedResults(run, scopeTestFiles, repositoryRoot) : null;
  return results === null || run.exit === null
    ? null
    : Object.freeze({ ref: Object.freeze({ index, command: run.command }), exit: run.exit, results });
}

function readEpoch(
  events: readonly Evidence[],
  scopeTestFiles: readonly string[],
  repositoryRoot: string,
  policy: TestEvidencePolicy,
): EpochReading {
  const declared = new Map(scopeTestFiles.map((file) => [normalizePlanPath(file), file] as const));
  let lastTestWrite: EpochReading["lastTestWrite"] = null;
  const qualifyingRuns: QualifyingRun[] = [];
  const untrustedRunIndexes: number[] = [];
  // Local accumulation over one ordered pass; nothing escapes but the frozen reading.
  for (const [index, event] of events.entries()) {
    if (event.kind === "FileWrite") {
      const relative = repositoryRelative(normalizePlanPath(event.path), repositoryRoot);
      const file = relative === null ? undefined : declared.get(relative);
      if (file !== undefined) lastTestWrite = Object.freeze({ index, path: file });
      continue;
    }
    if (event.kind !== "TestRun") continue;
    const run = qualifying(event, index, scopeTestFiles, repositoryRoot, policy);
    if (run === null) untrustedRunIndexes.push(index);
    else qualifyingRuns.push(run);
  }
  return Object.freeze({ lastTestWrite, qualifyingRuns: Object.freeze(qualifyingRuns), untrustedRunIndexes: Object.freeze(untrustedRunIndexes) });
}

/** The first problem of one scope test file in one run, in precedence order, or null when it passed. */
function fileGap(run: QualifyingRun, file: string): TestFileGap | null {
  const results = run.results.get(file);
  if (results === undefined || results.length === 0) return Object.freeze({ kind: "test-file-not-collected", run: run.ref, file });
  if (results.some(({ collectionError }) => collectionError)) return Object.freeze({ kind: "test-file-collection-error", run: run.ref, file });
  const failed = results.reduce((sum, result) => sum + result.failed, 0);
  if (failed > 0) return Object.freeze({ kind: "test-file-failed", run: run.ref, file, failed });
  return ranTestcases(results) >= 1 ? null : Object.freeze({ kind: "test-file-ran-no-tests", run: run.ref, file });
}

/** How many of one test file's testcases ran (executed, not skipped), over its attributed results. */
export const ranTestcases = (results: readonly TestFileResult[]): number =>
  results.reduce((sum, { executed, skipped }) => sum + executed - skipped, 0);

/** Why one run is no pass of the scope's test files, or null when it is one. */
function runGap(run: QualifyingRun, scopeTestFiles: readonly string[]): JudgedTestFilesPassGap | null {
  for (const file of scopeTestFiles) {
    const gap = fileGap(run, file);
    if (gap !== null) return gap;
  }
  return run.exit === 0 ? null : Object.freeze({ kind: "runner-exit-nonzero", run: run.ref, exit: run.exit });
}

const unproven = (gap: JudgedTestFilesPassGap): TestFilesPassObservation => Object.freeze({ kind: "unproven", gap });

/** The qualifying runs after the epoch's last scope test-file write, each with its gap (null when it passed). */
type JudgedEpoch = Readonly<{
  epoch: EpochReading;
  after: number;
  judged: readonly Readonly<{ run: QualifyingRun; gap: JudgedTestFilesPassGap | null }>[];
}>;

function judgeEpoch(
  events: readonly Evidence[],
  scopeTestFiles: readonly string[],
  repositoryRoot: string,
  policy: TestEvidencePolicy,
): JudgedEpoch {
  const epoch = readEpoch(events, scopeTestFiles, repositoryRoot, policy);
  const after = epoch.lastTestWrite?.index ?? -1;
  const judged = epoch.qualifyingRuns
    .filter((run) => run.ref.index > after)
    .map((run) => Object.freeze({ run, gap: runGap(run, scopeTestFiles) }));
  return Object.freeze({ epoch, after, judged: Object.freeze(judged) });
}

/** The run `judgeTestFilesPass` finds passing, with every scope test file's attributed results. */
export type PassingTestFilesRun = Readonly<{
  ref: RunRef;
  results: ReadonlyMap<string, readonly TestFileResult[]>;
}>;

/**
 * The run that makes `judgeTestFilesPass` pass, with the results it judged,
 * or null when that judge finds none: every scope test file has at least one
 * testcase that ran (`ranTestcases`), none failed and none hit a collection
 * error, and the runner exited 0.
 */
export function passingTestFilesRun(
  events: readonly Evidence[],
  scopeTestFiles: readonly string[],
  repositoryRoot: string,
  policy: TestEvidencePolicy,
): PassingTestFilesRun | null {
  return passingTestFilesRuns(events, scopeTestFiles, repositoryRoot, policy)[0] ?? null;
}

/**
 * Every run `judgeTestFilesPass` would accept, in ledger order: each ran the
 * final bytes of every scope test file and passed them. The first is
 * `passingTestFilesRun`'s; the new-test comparison (ADR-0118) reads the first
 * that also carries a baseline comparison.
 */
export function passingTestFilesRuns(
  events: readonly Evidence[],
  scopeTestFiles: readonly string[],
  repositoryRoot: string,
  policy: TestEvidencePolicy,
): readonly PassingTestFilesRun[] {
  return Object.freeze(judgeEpoch(events, scopeTestFiles, repositoryRoot, policy).judged
    .filter(({ gap }) => gap === null)
    .map(({ run }) => run));
}

/**
 * Judge test-files-pass over one epoch's ordered events, for a tests-only
 * scope's test files (never empty: a scope names at least one). The first run
 * after the last scope test-file write that passes satisfies it; otherwise the
 * last qualifying run after that write names the gap. With none, an untrusted
 * run after the write (or a Pi-structured test result, `untrustedEvidence`)
 * makes the gap `run-missing` with `untrustedOnly`, and a qualifying run before
 * the write makes it `run-before-last-test-write`.
 *
 * `policy` is the TaskGraph's test-evidence policy, the one admission rule the
 * I6 judge reads too.
 */
export function judgeTestFilesPass(
  events: readonly Evidence[],
  scopeTestFiles: readonly string[],
  repositoryRoot: string,
  untrustedEvidence: boolean,
  policy: TestEvidencePolicy,
): TestFilesPassObservation {
  const { epoch, after, judged } = judgeEpoch(events, scopeTestFiles, repositoryRoot, policy);
  const passing = judged.find(({ gap }) => gap === null);
  if (passing !== undefined) {
    return Object.freeze({ kind: "passed", run: passing.run.ref, lastTestWrite: epoch.lastTestWrite?.path ?? null });
  }
  const lastGap = judged.at(-1)?.gap;
  if (lastGap !== undefined && lastGap !== null) return unproven(lastGap);
  const untrustedOnly = untrustedEvidence || epoch.untrustedRunIndexes.some((index) => index > after);
  if (untrustedOnly || epoch.lastTestWrite === null || epoch.qualifyingRuns.length === 0) {
    return unproven(Object.freeze({ kind: "run-missing", untrustedOnly }));
  }
  return unproven(Object.freeze({ kind: "run-before-last-test-write", lastTestWrite: epoch.lastTestWrite.path }));
}

/** One gap as an operator reads it: its kind, then the scope test file, exit or write it names. */
export function describeTestFilesPassGap(gap: TestFilesPassGap): string {
  switch (gap.kind) {
    case "run-missing":
      return gap.untrustedOnly ? `${gap.kind} (only untrusted runs)` : gap.kind;
    case "run-before-last-test-write":
      return `${gap.kind}:${gap.lastTestWrite}`;
    case "test-file-not-collected":
    case "test-file-collection-error":
    case "test-file-ran-no-tests":
      return `${gap.kind}:${gap.file}`;
    case "test-file-failed":
      return `${gap.kind}:${gap.file} (${gap.failed} failed)`;
    case "runner-exit-nonzero":
      return `${gap.kind}:${gap.exit}`;
    case "ledger-unavailable":
      return gap.kind;
    default:
      return assertNever(gap);
  }
}

function assertNever(value: never): never {
  throw new Error(`unreachable test-files-pass gap: ${JSON.stringify(value)}`);
}
