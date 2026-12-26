/**
 * Which completion checks a suite may answer from an earlier run (ADR-0191,
 * loom#256). A check is reusable when the operator declared the paths that
 * cannot affect it (`unaffectedBy`). Its pass then stands for as long as the
 * check itself, every other path of the workspace and the report it left on
 * disk are what they were.
 *
 * Only a clean pass is ever recorded, and a suite that rejects a check forgets
 * its pass, so a rejection is always looked at afresh by the next run. Pure:
 * the shell observes the digests, runs what does not stand and stores what this
 * module says holds afterwards.
 */

import {
  completionCheckDigest,
  isCleanPass,
  isPassingReport,
  isReusableCheck,
  parseCompletionCheckId,
  parseCompletionReportOutcome,
  rejectionFailures,
  type AuthorizedWaveCompletionSuite,
  type ClassLevelErrorFailure,
  type CompletionCheckId,
  type CompletionCheckResult,
  type CompletionSuiteEvaluation,
  type PassingReport,
  type RejectedCompletionSuite,
  type ReusableCheck,
} from "./completion-suite";
import {
  parseArtifactDigest,
  parseOrchestrationRunId,
  type ArtifactDigest,
  type DomainResult,
  type OrchestrationRunId,
} from "./orchestration-contract";
import { exactRecordErrors, parseExactRecord } from "./plain-record";
import { isUnaffectedBy } from "./unaffected-paths";

/** One check's last clean pass, and what it was a pass of. */
export type CompletionCheckPass = Readonly<{
  checkId: CompletionCheckId;
  /** The whole check: its command, its limits and its `unaffectedBy`. */
  checkDigest: ArtifactDigest;
  /** The workspace without the paths that cannot affect the check. */
  inputDigest: ArtifactDigest;
  /** The Wave Gate run that ran it. */
  runId: OrchestrationRunId;
  report: PassingReport;
}>;

/** A reusable check beside the digest of what it reads now. */
export type CheckInput = Readonly<{ check: ReusableCheck; inputDigest: ArtifactDigest }>;

const freeze = Object.freeze;

/** The suite's checks a recorded pass may answer. */
export const reusableChecks = (suite: AuthorizedWaveCompletionSuite): readonly ReusableCheck[] => suite.checks.filter(isReusableCheck);

/**
 * Which paths `check`'s input digest leaves out: those its operator declared,
 * but never one of `alwaysRead`, the frozen files of the TaskGraph's Acceptance
 * Contracts.
 */
export function pathsLeftOut(check: ReusableCheck, alwaysRead: readonly string[]): (path: string) => boolean {
  const read = new Set(alwaysRead);
  return (path) => !read.has(path) && isUnaffectedBy(check.unaffectedBy, path);
}

/** The digests of the reports now on disk, by path. A report that is gone or cannot be read has none. */
export type ReportDigests = ReadonlyMap<string, string>;

/** The check result a pass gives a later suite, naming the run that earned it. */
const reusedResult = ({ checkId, runId, report }: CompletionCheckPass): CompletionCheckResult => freeze({
  checkId,
  scope: "wave",
  outcome: freeze({ kind: "observed", exitCode: 0, timedOut: false, signal: null, report }),
  reusedFrom: runId,
});

/** The results of the checks in `inputs` whose recorded pass still stands: the suite need not run them. */
export function answeredResults(
  passes: readonly CompletionCheckPass[],
  inputs: readonly CheckInput[],
  reports: ReportDigests,
): readonly CompletionCheckResult[] {
  return freeze(passes.filter(({ checkId, checkDigest, inputDigest, report }) =>
    inputs.some((input) => input.check.checkId === checkId && input.inputDigest === inputDigest && completionCheckDigest(input.check) === checkDigest) &&
    (report.kind === "not-required" || reports.get(report.path) === report.digest)).map(reusedResult));
}

/** What one executed suite says about its reusable checks. */
export type JudgedSuite = Readonly<{
  runId: OrchestrationRunId;
  inputs: readonly CheckInput[];
  results: readonly CompletionCheckResult[];
  evaluation: CompletionSuiteEvaluation;
  classLevel: readonly ClassLevelErrorFailure[];
}>;

/**
 * Whether `rejection` counts against a check. An acceptance rejection is
 * against every report it may have been read from, whichever check it names,
 * and a result that was not the authorized one is no evidence for any check.
 */
function rejectionCountsAgainst(rejection: RejectedCompletionSuite, checkId: CompletionCheckId, report: PassingReport): boolean {
  const { authority, infrastructure, semantic } = rejectionFailures(rejection);
  return authority.length > 0 ||
    [...infrastructure, ...semantic].some((failure) => failure.checkId === checkId) ||
    (report.kind === "produced" && semantic.some(({ kind }) => kind === "acceptance-rejected"));
}

/** Whether the suite holds something against a check: its rejection, or a class-level error in the check's report. */
const isHeldAgainst = ({ evaluation, classLevel }: JudgedSuite, checkId: CompletionCheckId, report: PassingReport): boolean =>
  classLevel.some((failure) => failure.checkId === checkId) ||
  (evaluation.kind === "rejected" && rejectionCountsAgainst(evaluation, checkId, report));

/**
 * The passes that hold after `suite`: one for each reusable check that passed
 * cleanly and that the suite holds nothing against. A reused pass keeps the
 * run that earned it.
 */
export function passesAfter(suite: JudgedSuite): readonly CompletionCheckPass[] {
  return freeze(suite.inputs.flatMap(({ check, inputDigest }): CompletionCheckPass[] => {
    const result = suite.results.find(({ checkId }) => checkId === check.checkId);
    if (result === undefined) return [];
    const { outcome, reusedFrom } = result;
    if (!isCleanPass(outcome) || isHeldAgainst(suite, check.checkId, outcome.report)) return [];
    return [freeze({ checkId: check.checkId, checkDigest: completionCheckDigest(check), inputDigest, runId: reusedFrom ?? suite.runId, report: outcome.report })];
  }));
}

/** Parse one recorded pass. */
function parsePass(raw: unknown, path: string): DomainResult<CompletionCheckPass, string> {
  const fail = (error: string): DomainResult<never, string> => freeze({ ok: false as const, error });
  const record = parseExactRecord(raw, ["checkId", "checkDigest", "inputDigest", "runId", "report"], path);
  if (!record.ok) return fail(exactRecordErrors(record, path, "an object").join("; "));
  const checkId = parseCompletionCheckId(record.value.checkId, `${path}.checkId`);
  if (!checkId.ok) return fail(checkId.error.errors.join("; "));
  const checkDigest = parseArtifactDigest(record.value.checkDigest);
  if (!checkDigest.ok) return fail(`${path}.checkDigest: ${checkDigest.error.message}`);
  const inputDigest = parseArtifactDigest(record.value.inputDigest);
  if (!inputDigest.ok) return fail(`${path}.inputDigest: ${inputDigest.error.message}`);
  const runId = parseOrchestrationRunId(record.value.runId);
  if (!runId.ok) return fail(`${path}.runId: ${runId.error.message}`);
  const report = parseCompletionReportOutcome(record.value.report, `${path}.report`);
  if (!report.ok) return fail(report.error.errors.join("; "));
  if (!isPassingReport(report.value)) return fail(`${path}.report is not the report of a pass`);
  return freeze({ ok: true as const, value: freeze({
    checkId: checkId.value, checkDigest: checkDigest.value, inputDigest: inputDigest.value, runId: runId.value, report: report.value,
  }) });
}

/** Parse the recorded passes a TaskGraph carries: at most one per check. */
export function parseCompletionCheckPasses(raw: unknown): DomainResult<readonly CompletionCheckPass[], string> {
  const field = "completion_check_passes";
  if (!Array.isArray(raw)) return freeze({ ok: false as const, error: `${field} must be an array when present` });
  const passes: CompletionCheckPass[] = [];
  for (const [index, entry] of (raw as readonly unknown[]).entries()) {
    const pass = parsePass(entry, `${field}[${index}]`);
    if (!pass.ok) return pass;
    if (passes.some(({ checkId }) => checkId === pass.value.checkId)) {
      return freeze({ ok: false as const, error: `${field} records ${pass.value.checkId} more than once` });
    }
    passes.push(pass.value);
  }
  return freeze({ ok: true as const, value: freeze(passes) });
}
