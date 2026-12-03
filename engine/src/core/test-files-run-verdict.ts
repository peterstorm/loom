/**
 * ADR-0106's pass rule for one run, defined once: did one run pass a set of
 * test files? Each test file must be collected, with at least one testcase
 * that ran (executed, not skipped), none failed and no collection error, and
 * the runner must exit 0. A reported file reaches a test file only through
 * `attributedResults` (INV-5).
 *
 * The test-files-pass judge (`test-files-pass.ts`) applies it to every
 * qualifying run of an epoch's ledger; the baseline-arm plan
 * (`armsTheRunPassed` in `baseline-arm.ts`) applies it to the one run
 * `helper run-tests` just made, which has no ledger yet. Both read the same
 * rule, so the helper and settlement cannot disagree on what "passed" means.
 *
 * Pure.
 */

import { attributedResults } from "./red-then-green";
import type { TestFileResult, TestReportSummary } from "./structured-test-report";

/**
 * Why one run is no pass of its test files, the first problem found: the
 * test files in the order given, each by its first problem in this order
 * (not collected, a collection error, a failed testcase, no testcase ran),
 * then a non-zero runner exit.
 */
export type TestFilesRunGap =
  | Readonly<{ kind: "test-file-not-collected"; file: string }>
  | Readonly<{ kind: "test-file-collection-error"; file: string }>
  | Readonly<{ kind: "test-file-failed"; file: string; failed: number }>
  | Readonly<{ kind: "test-file-ran-no-tests"; file: string }>
  | Readonly<{ kind: "runner-exit-nonzero"; exit: number }>;

/** One run as the rule reads it: its exit, and its per-file results attributed to the test files, keyed by test file. */
export type AttributedTestRun = Readonly<{ exit: number; results: ReadonlyMap<string, readonly TestFileResult[]> }>;

/** How many of one test file's testcases ran (executed, not skipped), over its attributed results. */
export const ranTestcases = (results: readonly TestFileResult[]): number =>
  results.reduce((sum, { executed, skipped }) => sum + executed - skipped, 0);

function testFileGap(run: AttributedTestRun, file: string): TestFilesRunGap | null {
  const results = run.results.get(file);
  if (results === undefined || results.length === 0) return Object.freeze({ kind: "test-file-not-collected", file });
  if (results.some(({ collectionError }) => collectionError)) return Object.freeze({ kind: "test-file-collection-error", file });
  const failed = results.reduce((sum, result) => sum + result.failed, 0);
  if (failed > 0) return Object.freeze({ kind: "test-file-failed", file, failed });
  return ranTestcases(results) >= 1 ? null : Object.freeze({ kind: "test-file-ran-no-tests", file });
}

/** Why `run` is no pass of `testFiles`, or null when it passed every one and exited 0. */
export function testFilesRunGap(run: AttributedTestRun, testFiles: readonly string[]): TestFilesRunGap | null {
  for (const file of testFiles) {
    const gap = testFileGap(run, file);
    if (gap !== null) return gap;
  }
  return run.exit === 0 ? null : Object.freeze({ kind: "runner-exit-nonzero", exit: run.exit });
}

/**
 * Whether one finished run, read from its exit and its report, passed every
 * one of `testFiles`. A report that records no per-file results passes none.
 */
export function runPassesTestFiles(
  run: Readonly<{ exit: number; report: TestReportSummary | null }>,
  testFiles: readonly string[],
  repositoryRoot: string,
): boolean {
  const results = attributedResults(run, testFiles, repositoryRoot);
  return results !== null && testFilesRunGap({ exit: run.exit, results }, testFiles) === null;
}
