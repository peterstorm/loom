/**
 * The baseline arm (ADR-0118), the helper's side: which files a green
 * `helper run-tests` run pays a baseline arm for, how a reported name becomes
 * a bounded testcase identity, and how either arm's report is read as an
 * observation of the file. `testcase-comparison.ts` holds what is recorded
 * and how it is compared.
 *
 * Pure.
 */

import { sha256Hex } from "./digest";
import { isExactGitSha } from "./git-sha";
import { normalizePlanPath } from "./plan-path-match";
import { attributeReportedFile, repositoryRelative } from "./report-file-attribution";
import {
  isCollectionErrorTestcase,
  readTestReport,
  reportedTestcases,
  type ReportTestcase,
  type TestReportRead,
  type TestReportSummary,
} from "./structured-test-report";
import { AGENT_COMMAND_EVIDENCE } from "./test-evidence-policy";
import { passingTestFilesRun } from "./test-files-pass";
import {
  MAX_IDENTITY_LENGTH,
  MAX_RECORDED_TESTCASES,
  parseTestcaseIdentity,
  unobservedArm,
  type ArmObservation,
  type ObservedTestcase,
  type TestcaseIdentity,
} from "./testcase-comparison";
import type { MatrixTestRun } from "./owner-verification/types";
import { taskVerificationPolicy } from "./verification-policy";
import { AGENT_COMMAND_ORIGIN, type Evidence } from "../machine/types";
import type { Task } from "../types";

// --- Identities ---

const KEPT_PREFIX = 180;
const DIGEST_HEX = 16;

/**
 * A reported name as the ledger records it, or null when it is blank. A name
 * of at most `MAX_IDENTITY_LENGTH` characters is kept exactly; a longer one is
 * its first 180 characters, `…`, and the first 16 hex digits of the sha256 of
 * the whole name, so both arms bound it alike and two long names that share a
 * prefix stay apart.
 */
export function testcaseIdentity(name: string): TestcaseIdentity | null {
  return parseTestcaseIdentity(name.length <= MAX_IDENTITY_LENGTH ? name : `${name.slice(0, KEPT_PREFIX)}…${sha256Hex(name).slice(0, DIGEST_HEX)}`);
}

/** A JUnit entry's identity: `<classname>#<name>`, the classname relative to the arm's root when absolute; the name alone without one. */
function reportedName(testcase: ReportTestcase, armRoot: string): string {
  if (testcase.classname === "") return testcase.name;
  const classname = repositoryRelative(normalizePlanPath(testcase.classname), armRoot) ?? testcase.classname;
  return `${classname}#${testcase.name}`;
}

/**
 * What one arm's report says of `file`, its repository-relative path. Each
 * reported testcase reaches the file only through `attributeReportedFile`
 * against the arm's own root (an isolated worktree's, for the baseline arm).
 * A zero-test entry speaks for the file but is no testcase: a file with only
 * that is observed with none.
 */
export function armObservationOf(read: TestReportRead, file: string, armRoot: string): ArmObservation {
  const testcases = reportedTestcases(read);
  if (testcases === null) return unobservedArm("identities-unreported");
  const attributed = testcases.filter((testcase) => attributeReportedFile([file], testcase.file, armRoot) === file);
  if (attributed.length === 0) return unobservedArm("not-attributed");
  if (attributed.some(isCollectionErrorTestcase)) return unobservedArm("not-collected");
  const tests = attributed.filter((testcase) => testcase.kind === "test");
  if (tests.length > MAX_RECORDED_TESTCASES) return unobservedArm("over-budget");
  const observed: ObservedTestcase[] = [];
  for (const testcase of tests) {
    const identity = testcaseIdentity(reportedName(testcase, armRoot));
    // A test entry's name is never blank (`classifyTestcase`), so its identity always exists.
    if (identity !== null) observed.push(Object.freeze({ identity, outcome: testcase.outcome }));
  }
  return Object.freeze({ kind: "observed", testcases: Object.freeze(observed) });
}

// --- Which files get a baseline arm ---

/** A file the run named that gets a baseline arm, and the Task `start_sha` its baseline bytes are read at. */
export type PlannedBaselineArm = Readonly<{ file: string; revision: string }>;

const declaredPaths = (task: Task): ReadonlySet<string> =>
  new Set([...(task.file_list ?? []), ...(task.files_modified ?? [])].map(normalizePlanPath));

/**
 * The named files that get a baseline arm, in the order named: each is
 * declared by exactly one Task holding an implementation attempt, and that
 * Task's Verification Policy requires new tests and records a `start_sha`. The
 * baseline is protected Task state, never chosen by the agent; a file two
 * executing Tasks declare, or none, gets no arm. Whether the file exists at
 * the revision, changed since and passed in the run is the shell's to read.
 */
export function baselineArmPlan(tasks: readonly Task[], files: readonly string[]): readonly PlannedBaselineArm[] {
  const executing = tasks.filter((task) => task.active_implementation_attempt !== undefined);
  return Object.freeze(files.flatMap((file): readonly PlannedBaselineArm[] => {
    const owners = executing.filter((task) => declaredPaths(task).has(normalizePlanPath(file)));
    if (owners.length !== 1) return [];
    const [owner] = owners;
    const revision = owner.start_sha;
    if (revision === undefined || !isExactGitSha(revision)) return [];
    return taskVerificationPolicy(owner).newTests.kind === "required" ? [Object.freeze({ file, revision })] : [];
  }));
}

/**
 * The planned arms whose file the current arm passed, by the rule
 * test-files-pass judges with (`passingTestFilesRun`, ADR-0106): collected,
 * at least one testcase ran, none failed, the runner exited 0. A red run pays
 * for no baseline arm.
 */
export function armsTheRunPassed(
  plan: readonly PlannedBaselineArm[],
  run: Readonly<{ exit: number; report: TestReportSummary | null }>,
  repositoryRoot: string,
): readonly PlannedBaselineArm[] {
  if (plan.length === 0) return plan;
  const events: readonly Evidence[] = [
    { kind: "TestRun", origin: AGENT_COMMAND_ORIGIN, command: "helper run-tests", exit: run.exit, report: run.report },
  ];
  return Object.freeze(plan.filter(({ file }) =>
    passingTestFilesRun(events, [file], repositoryRoot, AGENT_COMMAND_EVIDENCE) !== null));
}

/**
 * What a baseline arm's run observed of `file`. A run that did not finish
 * with a report (it could not start, timed out, was killed, or wrote none) is
 * `run-failed`; a finished one is read against the root it ran in, whatever
 * its exit: the baseline bytes may fail against the current code.
 */
export function baselineArmObservation(run: MatrixTestRun, file: string): ArmObservation {
  if (run.kind !== "exited" || run.signal !== null || run.report.kind !== "produced") return unobservedArm("run-failed");
  return armObservationOf(readTestReport(run.report.bytes), file, run.report.runRoot);
}
