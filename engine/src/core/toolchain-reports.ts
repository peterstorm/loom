/**
 * The verdict of one engine run over several toolchains (ADR-0207), formed so
 * that no judge has to know there were several (`runVerdict`): each runner's
 * report is first cut down to the files that runner may vouch for
 * (`ownResults`), and the parts are then joined into the one report of the run
 * (`joinedReport`).
 *
 * A result for a test file another toolchain owns is removed. A runner that
 * runs more than it was asked could otherwise prove a file its own runner
 * never ran. What was removed is part of the verdict, so it is never silent.
 *
 * Pure. Every summary is minted by `parseReportSummary`.
 */

import { mapNonEmpty, nonEmpty, type NonEmpty } from "./orchestration-contract/identity";
import { normalizePlanPath } from "./plan-path-match";
import { attributeReportedFile, repositoryRelative } from "./report-file-attribution";
import { mergeSummaries, parseReportSummary, type TestFileResult, type TestReportSummary } from "./structured-test-report";
import { describeOwner, ownedBy, type RunnableRunners, type ToolchainOwner, type ToolchainRun } from "./toolchains";

/** Where a runner ran, and the known test files: those it owns, and those another toolchain owns. */
export type RunnerFiles = Readonly<{
  cwd: string;
  own: readonly string[];
  foreign: readonly string[];
  repositoryRoot: string;
}>;

/** What every part of a run is read against: the declared runners, every known test file, and the repository root. */
export type RunFiles = Readonly<{ runners: RunnableRunners; knownTests: readonly string[]; repositoryRoot: string }>;

/** Who owns each known test file, as the runner of one part sees it. */
function runnerFilesOf({ owner, runner }: Pick<ToolchainRun, "owner" | "runner">, { runners, knownTests, repositoryRoot }: RunFiles): RunnerFiles {
  const own = ownedBy(runners, owner, knownTests);
  return { cwd: runner.cwd, own, foreign: knownTests.filter((file) => !own.includes(file)), repositoryRoot };
}

/**
 * The name one reported file goes by in the run's report, or null when the
 * runner may not vouch for it. A relative path is read from the runner's cwd
 * first: two toolchains may each hold a file of the same relative path. A
 * file nobody declares keeps the report's own name.
 */
function vouchedName(reported: string, { cwd, own, foreign, repositoryRoot }: RunnerFiles): string | null {
  const written = normalizePlanPath(reported);
  const relative = repositoryRelative(written, repositoryRoot);
  // Null outside the repository: no known file is there, so the report's own name is kept.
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

/** One runner's report as it counts for the run, and the reported names of the results removed from it. */
export type OwnResults = Readonly<{ report: TestReportSummary | null; removed: readonly string[] }>;

/**
 * One runner's report as it counts for the run: its own files under their
 * repository paths, two entries of one file summed, and none of another
 * toolchain's (`removed`). A report without per-file results credits no file,
 * and is returned as it is.
 */
export function ownResults(summary: TestReportSummary, runner: RunnerFiles): OwnResults {
  if (summary.files.kind !== "recorded") return { report: summary, removed: [] };
  const named = summary.files.results.map((result) => ({ result, file: vouchedName(result.file, runner) }));
  const own = named.flatMap(({ result, file }) => (file === null ? [] : [{ ...result, file }]));
  const removed = [...new Set(named.flatMap(({ result, file }) => (file === null ? [result.file] : [])))];
  const report = own.length === 0 ? summaryOf(summary.source, []) : merged(own.map((result) => summaryOf(summary.source, [result])));
  return { report, removed };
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

/** One finished runner of a run: its exit, and what its report says, null when it left none that can be read. */
export type RanPart = ToolchainRun & Readonly<{ exit: number; report: TestReportSummary | null }>;

/** The results one runner reported for test files other toolchains own, by the names it gave them. */
export type RemovedResults = Readonly<{ reportedBy: ToolchainOwner; files: NonEmpty<string> }>;

/** What the parts of one run say together: the first exit that is not zero, the joined report, and what was removed from it. */
export type RunVerdict = Readonly<{ exit: number; report: TestReportSummary | null; removed: readonly RemovedResults[] }>;

/** The one verdict of a run's parts. The only runner of a manifest owns every file, so its report is kept exactly as it is. */
export function runVerdict(parts: NonEmpty<RanPart>, run: RunFiles): RunVerdict {
  const vouched = mapNonEmpty(parts, (part) => {
    const kept = part.report === null || run.runners.toolchainRunners === undefined
      ? { report: part.report, removed: [] }
      : ownResults(part.report, runnerFilesOf(part, run));
    return { owner: part.owner, ...kept };
  });
  return Object.freeze({
    exit: parts.find(({ exit }) => exit !== 0)?.exit ?? 0,
    report: joinedReport(mapNonEmpty(vouched, ({ report }) => report)),
    removed: vouched.flatMap(({ owner, removed }) => {
      const files = nonEmpty(removed);
      return files === null ? [] : [{ reportedBy: owner, files }];
    }),
  });
}

/** What the operator is told of removed results. */
export const removedResultsNotice = ({ reportedBy, files }: RemovedResults): string =>
  `${describeOwner(reportedBy)} also reported ${files.join(", ")}, which another toolchain's runner owns; ` +
  `${files.length === 1 ? "that result was" : "those results were"} removed and ${files.length === 1 ? "proves" : "prove"} nothing`;
