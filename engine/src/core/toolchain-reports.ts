/**
 * The reports of one engine run over several toolchains (ADR-0207), read so
 * that no judge has to know there were several: each runner's report is first
 * cut down to the files that runner may vouch for (`ownResults`), and the
 * parts are then joined into the one report of the run (`joinedReport`).
 *
 * A result for a test file another toolchain owns is dropped. A runner that
 * runs more than it was asked could otherwise prove a file its own runner
 * never ran.
 *
 * Pure. Every summary is minted by `parseReportSummary`.
 */

import type { NonEmpty } from "./orchestration-contract/identity";
import { normalizePlanPath } from "./plan-path-match";
import { attributeReportedFile, repositoryRelative } from "./report-file-attribution";
import { mergeSummaries, parseReportSummary, type TestFileResult, type TestReportSummary } from "./structured-test-report";
import { owningRunner, type RunnableRunners } from "./toolchains";
import type { AffectedRunner } from "./verification-manifest";

/** Where a runner ran, and the known test files: those it owns, and those another toolchain owns. */
export type RunnerFiles = Readonly<{
  cwd: string;
  own: readonly string[];
  foreign: readonly string[];
  repositoryRoot: string;
}>;

/** Who owns each of `testFiles`, as `runner` sees it. */
export const runnerFilesOf = (
  runners: RunnableRunners,
  runner: AffectedRunner,
  testFiles: readonly string[],
  repositoryRoot: string,
): RunnerFiles => {
  const owns = (file: string): boolean => owningRunner(runners, file) === runner;
  return { cwd: runner.cwd, own: testFiles.filter(owns), foreign: testFiles.filter((file) => !owns(file)), repositoryRoot };
};

/**
 * The name one reported file goes by in the run's report, or null when the
 * runner may not vouch for it. A relative path is read from the runner's cwd
 * first: two toolchains may each hold a file of the same relative path. A
 * file nobody declares keeps the report's own name.
 */
function vouchedName(reported: string, { cwd, own, foreign, repositoryRoot }: RunnerFiles): string | null {
  const written = normalizePlanPath(reported);
  const relative = repositoryRelative(written, repositoryRoot);
  if (relative === null) return reported;
  const located = relative === written && cwd !== "." ? `${cwd}/${relative}` : relative;
  const isLocated = (file: string): boolean => normalizePlanPath(file) === located;
  const exact = own.find(isLocated);
  if (exact !== undefined) return exact;
  if (foreign.some(isLocated)) return null;
  const attributed = attributeReportedFile(own, reported, repositoryRoot);
  if (attributed !== null) return attributed;
  // Asked one by one: a name that fits two foreign files belongs to neither, yet is foreign.
  return foreign.some((file) => attributeReportedFile([file], reported, repositoryRoot) !== null) ? null : reported;
}

const summaryOf = (source: TestReportSummary["source"], results: readonly TestFileResult[]): TestReportSummary | null =>
  parseReportSummary(
    results.reduce((sum, { executed }) => sum + executed, 0),
    results.reduce((sum, { failed }) => sum + failed, 0),
    source,
    { kind: "recorded", results },
  );

/** The report joined from `parts`, or null when one of them is missing. */
function merged(parts: readonly (TestReportSummary | null)[]): TestReportSummary | null {
  const present = parts.filter((part) => part !== null);
  return present.length === parts.length ? mergeSummaries(present) : null;
}

/**
 * One runner's report as it counts for the run: its own files under their
 * repository paths, two entries of one file summed, and none of another
 * toolchain's. A report without per-file results credits no file, and is
 * returned as it is.
 */
export function ownResults(summary: TestReportSummary, runner: RunnerFiles): TestReportSummary | null {
  if (summary.files.kind !== "recorded") return summary;
  const own = summary.files.results.flatMap((result) => {
    const file = vouchedName(result.file, runner);
    return file === null ? [] : [{ ...result, file }];
  });
  return own.length === 0 ? summaryOf(summary.source, []) : merged(own.map((result) => summaryOf(summary.source, [result])));
}

/** A summary under the JUnit rule, in which a file that failed to load is one failing testcase. */
const asJunit = ({ files, total, failed }: TestReportSummary): TestReportSummary | null =>
  files.kind === "recorded"
    ? summaryOf("junit-xml", files.results.map((result) => (result.collectionError && result.failed === 0 ? { ...result, executed: 1, failed: 1 } : result)))
    : parseReportSummary(total, failed, "junit-xml", files);

/**
 * The run's one report: every runner's, or null when one of them left none
 * that can be read. Reports of one format join in it; reports of two formats
 * are restated under the JUnit rule first.
 */
export function joinedReport(parts: NonEmpty<TestReportSummary | null>): TestReportSummary | null {
  const [first] = parts;
  if (parts.length === 1) return first;
  const oneFormat = parts.every((part) => part?.source === first?.source);
  return merged(oneFormat ? parts : parts.map((part) => (part === null ? null : asJunit(part))));
}
