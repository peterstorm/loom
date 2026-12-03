/**
 * How a modified test file's new tests are decided (ADR-0118): by the run that
 * passed it against its baseline run, or, when no run compared it, by source
 * text, with the typed reason no run could.
 *
 * A file the diff changes in place (`ModifiedFile`) existed at the Task's
 * `start_sha`, so its run alone cannot tell which of its testcases are new.
 * The engine run that passed it also ran it at its `start_sha` bytes and
 * recorded both arms (`TestcaseComparison`); the first run after the epoch's
 * last write to the file that passes it (`passingTestFilesRuns`, ADR-0106) and
 * carries its comparison decides it, by `compareArms`. Every other modified
 * file falls back to source text (`ModifiedFileFallback`), which
 * `new-test-observation.ts` composes into the verdict.
 *
 * Pure.
 */

import { match } from "ts-pattern";
import type { Evidence } from "../machine/types";
import type { GitSha } from "./git-sha";
import type { ModifiedFile } from "./new-test-source-text";
import { normalizePlanPath } from "./plan-path-match";
import type { TestEvidencePolicy } from "./test-evidence-policy";
import { passingTestFilesRuns } from "./test-files-pass";
import {
  compareArms,
  MAX_RECORDED_TESTCASES,
  type ArmComparison,
  type ArmUnobservedReason,
  type RecordedComparisons,
  type TestcaseComparison,
} from "./testcase-comparison";

/**
 * Why a modified file falls back to source text:
 * - `no-trusted-passing-run`: no admitted run after the epoch's last write to
 *   it passed it (it is no test file, it failed, or its runner's report does
 *   not attribute it, as pytest's class-qualified classname does not);
 * - `no-baseline-arm`: runs passed it, but none compared it with its
 *   baseline (an agent's own command, or an engine run that planned no arm);
 * - `comparisons-unreadable`: runs passed it and none carried a readable
 *   comparison for it, and at least one carried a `testcases` field the
 *   ledger parse refused (damaged evidence, not absent evidence);
 * - `no-baseline-revision`: the Task records no exact `start_sha`;
 * - `baseline-revision-mismatch`: the arm ran another revision's bytes;
 * - `arm-unobserved`: an arm yielded no identities, for its reason.
 */
export type ModifiedFileFallback =
  | Readonly<{ kind: "no-trusted-passing-run" }>
  | Readonly<{ kind: "no-baseline-arm" }>
  | Readonly<{ kind: "comparisons-unreadable" }>
  | Readonly<{ kind: "no-baseline-revision" }>
  | Readonly<{ kind: "baseline-revision-mismatch"; revision: GitSha }>
  | Readonly<{ kind: "arm-unobserved"; arm: "baseline" | "current"; reason: ArmUnobservedReason }>;

/**
 * How one modified file is decided: a run compared it with its baseline run
 * (`run-compared`: its new tests are the comparison's `credited` testcases,
 * none when it is 0), or no run could and source text decides
 * (`source-text`, with why).
 */
export type ModifiedFileDecision =
  | Readonly<{ kind: "run-compared"; file: ModifiedFile; comparison: ArmComparison }>
  | Readonly<{ kind: "source-text"; file: ModifiedFile; fallback: ModifiedFileFallback }>;

/** The attempt epoch's ledger as a decision reads it: its ordered events, the root reports are relative to, and the admission policy. */
type EpochRuns = Readonly<{ events: readonly Evidence[]; repositoryRoot: string; policy: TestEvidencePolicy }>;

const sourceText = (file: ModifiedFile, fallback: ModifiedFileFallback): ModifiedFileDecision =>
  Object.freeze({ kind: "source-text", file, fallback: Object.freeze(fallback) });

/** What the ledger event at `index` records of its comparisons, or undefined when it records none. */
function recordedAt(events: readonly Evidence[], index: number): RecordedComparisons | undefined {
  const event = events[index];
  return event?.kind === "TestRun" ? event.testcases : undefined;
}

const comparisonOf = (recorded: RecordedComparisons | undefined, file: ModifiedFile): TestcaseComparison | undefined => {
  if (recorded?.kind !== "compared") return undefined;
  const wanted = normalizePlanPath(file);
  return recorded.comparisons.find((comparison) => normalizePlanPath(comparison.file) === wanted);
};

/** One modified file's decision, from the first passing run that compared it. */
function decideModifiedTestFile(runs: EpochRuns, file: ModifiedFile, baselineRevision: GitSha | null): ModifiedFileDecision {
  const passing = passingTestFilesRuns(runs.events, [file], runs.repositoryRoot, runs.policy);
  if (passing.length === 0) return sourceText(file, { kind: "no-trusted-passing-run" });
  const recorded = passing.map(({ ref }) => recordedAt(runs.events, ref.index));
  const comparison = recorded.map((comparisons) => comparisonOf(comparisons, file)).find((found) => found !== undefined);
  if (comparison === undefined) {
    return sourceText(file, { kind: recorded.some((comparisons) => comparisons?.kind === "unreadable") ? "comparisons-unreadable" : "no-baseline-arm" });
  }
  if (baselineRevision === null) return sourceText(file, { kind: "no-baseline-revision" });
  if (comparison.baselineRevision !== baselineRevision) {
    return sourceText(file, { kind: "baseline-revision-mismatch", revision: comparison.baselineRevision });
  }
  if (comparison.baseline.kind === "unobserved") {
    return sourceText(file, { kind: "arm-unobserved", arm: "baseline", reason: comparison.baseline.reason });
  }
  if (comparison.current.kind === "unobserved") {
    return sourceText(file, { kind: "arm-unobserved", arm: "current", reason: comparison.current.reason });
  }
  return Object.freeze({ kind: "run-compared", file, comparison: compareArms(comparison.baseline.testcases, comparison.current.testcases) });
}

/**
 * Each modified file's decision, in `modifiedFiles` order. A file is decided
 * by the first run `passingTestFilesRuns` finds passing it after the epoch's
 * last write to it that also carries its baseline comparison, which must be
 * of the Task's `baselineRevision`. With no ledger, every file falls back to
 * source text.
 */
export function decideModifiedTestFiles(
  runs: EpochRuns | null,
  modifiedFiles: readonly ModifiedFile[],
  baselineRevision: GitSha | null,
): readonly ModifiedFileDecision[] {
  return Object.freeze(modifiedFiles.map((file) =>
    runs === null ? sourceText(file, { kind: "no-trusted-passing-run" }) : decideModifiedTestFile(runs, file, baselineRevision)));
}

const ARM_UNOBSERVED: Readonly<Record<ArmUnobservedReason, string>> = Object.freeze({
  "run-failed": "did not finish with a report",
  "identities-unreported": "reported no testcase identities",
  "not-attributed": "attributed no testcase to it",
  "not-collected": "did not collect it",
  "over-budget": `reported more than ${MAX_RECORDED_TESTCASES} testcases`,
});

/** Why a modified file fell back to source text, as a verdict names it. */
export const describeModifiedFileFallback = (fallback: ModifiedFileFallback): string => match(fallback)
  .with({ kind: "no-trusted-passing-run" }, () => "no trusted run passed it")
  .with({ kind: "no-baseline-arm" }, () => "no passing run ran its baseline")
  .with({ kind: "comparisons-unreadable" }, () => "a passing run's baseline comparisons could not be read from the ledger")
  .with({ kind: "no-baseline-revision" }, () => "the Task records no start_sha")
  .with({ kind: "baseline-revision-mismatch" }, ({ revision }) => `its baseline arm ran ${revision}, not the Task's start_sha`)
  .with({ kind: "arm-unobserved" }, ({ arm, reason }) => `its ${arm} arm ${ARM_UNOBSERVED[reason]}`)
  .exhaustive();
