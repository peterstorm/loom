/**
 * `helper run-tests` (loom#198, Cause 1): run the frozen Verification
 * Manifest's `affectedRunner` over the test files an implementation agent
 * names, and print the engine's receipt of that run as the LAST stdout line.
 * Usage: bun cli.ts helper run-tests --files <path> [--files <path>]...
 *
 * In a graph that froze engine-run test evidence (`test_evidence`), this is
 * the only test run that proves I6: the evidence recorder mints an engine-run
 * TestRun from the receipt (`machine/extract-evidence.ts`), and settlement
 * admits only such runs. The agent chooses the files; the engine chooses the
 * runner, its arguments, its working directory, its timeout and its report
 * path, all from the frozen manifest.
 *
 * A manifest may name another runner for each of some directories (ADR-0207).
 * Each named file then goes to the runner that owns it (`toolchainRuns`), the
 * runners run one after another under the one lock and Run Scope, and the
 * receipt carries the first exit that is not zero and the joined report
 * (`toolchain-reports.ts`). One runner that did not finish leaves no receipt.
 *
 * A shell around `affectedRunnerCheck` (the command), the completion check
 * runner (which resets the report before it runs and contains the process
 * tree), and the pure `readEngineRunReport` / `formatEngineTestRunReceipt`. The
 * run holds the tree's runner lock the stop checks hold, so a stop
 * check and this run never write the same report at once; a held lock is
 * waited for, within a bound.
 *
 * The runner's own output goes to stderr, before the receipt: nothing a test
 * prints can become the last stdout line. A run that finished prints its
 * receipt and exits 0, whatever its tests did (the receipt carries the
 * runner's exit). A run that did not finish (timed out, killed, could not
 * start) prints no receipt and is an error: it proves nothing.
 *
 * The baseline arm (ADR-0118): when the run passed a test file that the one
 * executing Task declaring it changed since its `start_sha`, and that Task
 * owes new tests (`baselineArmPlan`, `armsTheRunPassed`), the helper runs
 * that file once more at its `start_sha` bytes, in an isolated worktree that
 * differs from the workspace in that file only (`withMutationWorkspace`),
 * after the runner lock is released: that run writes its report inside its
 * own worktree. The receipt carries both arms' testcase identities
 * (`testcases`), which settlement compares. A baseline arm that fails is
 * recorded as unobserved, never as an error: the run it pairs with finished.
 * Why it failed (could not run, timed out, was killed, left no readable
 * report) is named on stderr, since the ledger records only the reason.
 *
 * The Run Scope (ADR-0127): under the runner lock, just before the runner
 * starts and just after it exits, the helper captures the bytes of every
 * live attempt's scope (`attemptScope` of each Task with an attempt
 * baseline) and the receipt carries what it saw (`steady`, `moved` or
 * `unobserved`). A run is evidence only for the bytes it ran over:
 * settlement refuses an attesting attempt's run whose scope differs from its
 * attempt baseline, and an I6 red over moved implementation code. The helper
 * says so on stderr at once: a scope it could not observe, with why; each
 * attesting Task the run counts for nothing, with why; and each implementing
 * Task whose recorded baseline cannot be read.
 *
 * It never writes the State File or the ledger.
 */

import { join } from "node:path";
import { match } from "ts-pattern";
import type { HookHandler, TaskGraph } from "../../types";
import { taskGraphPath } from "../../config";
import { StateManager } from "../../state-manager";
import { nonEmpty, type NonEmpty } from "../../core/orchestration-contract";
import type { GitSha } from "../../core/git-sha";
import { parseReviewPath } from "../../core/review-packet";
import { sha256Bytes } from "../../core/digest";
import {
  engineRunReportNotice,
  formatEngineTestRunReceipt,
  readEngineRunReport,
  type EngineTestRunReceipt,
  type LeftReport,
} from "../../core/engine-test-run";
import type { CompletionReportOutcome } from "../../core/completion-suite";
import { readTestReportText, type TestReportRead } from "../../core/structured-test-report";
import { removedResultsNotice, runVerdict, type RanPart, type RemovedResults, type RunFiles } from "../../core/toolchain-reports";
import { toolchainRuns, type RunnableRunners, type ToolchainRun } from "../../core/toolchains";
import { armObservationOf, armsTheRunPassed, baselineArmObservation, baselineArmOf, baselineArmPlan } from "../../core/baseline-arm";
import { unobservedArm, type ArmObservation, type TestcaseComparison } from "../../core/testcase-comparison";
import type { MatrixTestRun } from "../../core/owner-verification/types";
import { failure, mapNonEmpty, nonEmptyOf, success, type DomainResult } from "../../core/orchestration-contract/identity";
import { engineRunnable } from "../../core/test-evidence-authority";
import { affectedRunnerCheck, type AffectedRunner, type FrozenVerificationManifest } from "../../core/verification-manifest";
import type { StopCheckCommand, StopCheckRunnerLock } from "../../core/affected-stop-check-types";
import type { CompletionCheckRunnerResult } from "../../orchestration/completion-check-runner";
import { ownerAtBase, readRepositoryText, runOnce } from "../../orchestration/mutation-run-steps";
import { withMutationWorkspace } from "../../orchestration/owner-mutation-workspace";
import type { AttemptRepositoryRoot, AttemptRootObservation } from "../../attempt-workspace";
import { observeCallerRepositoryRoot } from "../../orchestration/attempt-code-root";
import type { CanonicalRepositoryRoot } from "../../utils/workspace-digest";
import { describeCause } from "../../utils/describe-cause";
import { PRODUCTION_STOP_CHECK_PORTS } from "../subagent-stop/acceptance-stop-check";
import { argumentValues, unconsumedValueArguments } from "./cli-args";
import { frozenNonTestFiles } from "../../core/task-scope-rules";
import type { ArtifactBaseline } from "../../core/artifact-baseline";
import { runScopeOf, unobserved, type RunScope } from "../../core/run-scope";
import {
  attestedScopeDrift,
  implementationBaselineDefects,
  liveAttemptScope,
  type AttestedScopeDrift,
  type ImplementationBaselineDefect,
  type LiveAttemptTask,
} from "../../core/attempt-bytes";
import { captureDeclaredArtifactBaseline } from "../../utils/declared-artifact-snapshot";

const FLAGS: ReadonlySet<string> = new Set(["--files"]);

/** How long a run waits for a stop check (or another run) to release the runner lock. */
export const RUNNER_LOCK_WAIT_MS = 10 * 60 * 1000;
const RUNNER_LOCK_POLL_MS = 1000;

/** What the helper reaches the world through. */
export type RunTestsPorts = Readonly<{
  /** Engine-authored stdout: the summary line and, last, the receipt. */
  write: (text: string) => void;
  /** The runner's own output and every diagnostic. */
  writeDiagnostic: (text: string) => void;
  /** The tree the command is run in (ADR-0167): an attempt's own worktree, or the main tree. */
  callerRoot: (stateFilePath: string) => AttemptRootObservation<CanonicalRepositoryRoot>;
  acquireRunner: (root: AttemptRepositoryRoot) => StopCheckRunnerLock;
  runCheck: (check: StopCheckCommand, root: AttemptRepositoryRoot) => Promise<CompletionCheckRunnerResult>;
  readReport: (path: string) => Uint8Array;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  /** A file's text at a revision; null when it is absent there (a file created since). */
  fileAtRevision: (root: AttemptRepositoryRoot, revision: GitSha, file: string) => DomainResult<string | null, string>;
  /** A workspace file's current text, or null when it cannot be read. */
  currentText: (root: AttemptRepositoryRoot, file: string) => string | null;
  /** One run of the frozen runner over `file` in an isolated worktree, `file` rewritten to `text`. */
  runBaselineArm: (root: AttemptRepositoryRoot, runner: AffectedRunner, file: string, text: string) => Promise<MatrixTestRun>;
  /** The bytes of `artifacts` now, as the attempt baselines capture them; throws when they cannot be read. */
  captureScope: (root: AttemptRepositoryRoot, artifacts: readonly string[]) => ArtifactBaseline<"declared-artifact">;
}>;

/**
 * The production baseline arm: the frozen runner's command over the one file,
 * at the runner's own timeout, in the isolated worktree Owner Verification
 * and the Task Mutation Check run in. Every fault is a run that could not
 * start, never a throw: the arm is recorded as unobserved.
 */
async function runBaselineArmIsolated(
  root: AttemptRepositoryRoot,
  runner: AffectedRunner,
  file: string,
  text: string,
): Promise<MatrixTestRun> {
  const couldNot = (message: string): MatrixTestRun => Object.freeze({ kind: "spawn-failed", message });
  const command = affectedRunnerCheck(runner, [file]);
  if (!command.ok) return couldNot(command.error.errors.join("; "));
  const ownerPath = parseReviewPath(file, "baseline test file");
  if (!ownerPath.ok) return couldNot(ownerPath.errors.join("; "));
  try {
    const ran = await withMutationWorkspace(
      { repositoryRoot: root, ownerPath: ownerPath.value, reportPaths: [runner.report.path], runnerCwd: runner.cwd },
      (workspace) => runOnce(workspace, command.value, Object.freeze({ kind: "mutant", text })),
    );
    return ran.ok ? ran.value : couldNot(`${ran.error.kind}: ${ran.error.detail}`);
  } catch (cause) {
    return couldNot(describeCause(cause));
  }
}

/** The helper's production ports; a test replaces only those it pins. */
export const PRODUCTION_RUN_TESTS_PORTS: RunTestsPorts = Object.freeze({
  write: (text: string) => {
    process.stdout.write(text);
  },
  writeDiagnostic: (text: string) => {
    process.stderr.write(text);
  },
  callerRoot: (stateFilePath) => observeCallerRepositoryRoot(stateFilePath, process.cwd()),
  acquireRunner: PRODUCTION_STOP_CHECK_PORTS.acquireRunner,
  runCheck: PRODUCTION_STOP_CHECK_PORTS.runCheck,
  readReport: PRODUCTION_STOP_CHECK_PORTS.readReport,
  sleep: (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
  now: () => Date.now(),
  fileAtRevision: (root, revision, file) => {
    const read = ownerAtBase(root, revision, file);
    return read.ok ? success(read.value) : failure(read.error.detail);
  },
  currentText: (root, file) => {
    const read = readRepositoryText(root, file);
    return read.kind === "text" ? read.text : null;
  },
  runBaselineArm: runBaselineArmIsolated,
  captureScope: captureDeclaredArtifactBaseline,
});

type Refusal = Readonly<{ ok: false; message: string }>;
const refuse = (message: string): Refusal => ({ ok: false, message: `run-tests: ${message}` });

/** The distinct repository-relative test files the caller named, or the refusal of the command line. */
function parseFilesArgument(args: readonly string[]): Readonly<{ ok: true; files: NonEmpty<string> }> | Refusal {
  const unconsumed = unconsumedValueArguments(args, FLAGS);
  if (unconsumed.length > 0) return refuse(`unknown or unconsumed argument(s): ${unconsumed.join(" ")}`);
  const values = argumentValues(args, "--files");
  if (values === null) return refuse("every --files needs a path");
  const files = nonEmpty([...values]);
  if (files === null) return refuse("requires --files <test file> (repeat it for each of the Task's test files)");
  for (const file of files) {
    const path = parseReviewPath(file, `--files ${file}`);
    if (!path.ok) return refuse(path.errors.join("; "));
  }
  if (new Set(files).size !== files.length) return refuse("names a file more than once");
  return { ok: true, files };
}

/** Wait for the runner lock, within `RUNNER_LOCK_WAIT_MS`. */
async function acquireWithin(root: AttemptRepositoryRoot, ports: RunTestsPorts): Promise<StopCheckRunnerLock> {
  const deadline = ports.now() + RUNNER_LOCK_WAIT_MS;
  let lock = ports.acquireRunner(root);
  while (lock.kind === "held" && ports.now() < deadline) {
    await ports.sleep(RUNNER_LOCK_POLL_MS);
    lock = ports.acquireRunner(root);
  }
  return lock;
}

type ReadBack = Readonly<{ ok: true; text: string }> | Readonly<{ ok: false; reason: string }>;

/**
 * The text of the report the runner produced, read back while the lock is
 * held, or why it cannot be trusted: unreadable, not UTF-8, or rewritten
 * after the runner produced it. Never a silent absence: a report the runner
 * wrote but this run cannot read is not a crash, and must not pass for one.
 */
function readBackReport(root: AttemptRepositoryRoot, report: Readonly<{ path: string; digest: string }>, ports: RunTestsPorts): ReadBack {
  let bytes: Uint8Array;
  try {
    bytes = ports.readReport(join(root, report.path));
  } catch (cause) {
    return { ok: false, reason: `the report ${report.path} could not be read back: ${describeCause(cause)}` };
  }
  if (sha256Bytes(bytes) !== report.digest) return { ok: false, reason: `the report ${report.path} changed after the runner produced it` };
  try {
    return { ok: true, text: new TextDecoder("utf-8", { fatal: true }).decode(bytes) };
  } catch {
    return { ok: false, reason: `the report ${report.path} is not UTF-8` };
  }
}

/** The runner's captured output, for the agent to read on stderr. */
function runnerOutput(run: CompletionCheckRunnerResult): string {
  const diagnostics = run.ok ? run.value.diagnostics : "diagnostics" in run.error ? run.error.diagnostics : null;
  if (diagnostics === null) return "";
  return [
    diagnostics.stdoutTail === "" ? "" : `--- runner stdout${diagnostics.stdoutTruncated ? " (tail)" : ""} ---\n${diagnostics.stdoutTail}\n`,
    diagnostics.stderrTail === "" ? "" : `--- runner stderr${diagnostics.stderrTruncated ? " (tail)" : ""} ---\n${diagnostics.stderrTail}\n`,
  ].join("");
}

/** One runner's part of the run: the named files it owns, and its command over them. */
type RunnerPart = ToolchainRun & Readonly<{ command: StopCheckCommand }>;

/**
 * One runner's part, finished. `current` is the read of the report the runner
 * wrote (null when it wrote none), and `reportNotice` is what the operator is
 * told when no summary comes from it (`engineRunReportNotice`), null when one
 * does.
 */
type FinishedPart = RanPart & Readonly<{
  current: TestReportRead | null;
  reportNotice: string | null;
}>;

/** One finished run, before its baseline arms: every receipt field but `testcases`, which only the arms decide. */
type FinishedRun = Readonly<{
  receipt: Omit<EngineTestRunReceipt, "testcases">;
  parts: NonEmpty<FinishedPart>;
  removed: readonly RemovedResults[];
}>;

/** What every part of a run shares: where it runs, the manifest, and what its reports are read against. */
type RunContext = RunFiles & Readonly<{ repositoryRoot: AttemptRepositoryRoot; manifest: FrozenVerificationManifest }>;

/** The bytes of `artifacts` now, or why they could not be read. */
function captured(
  root: AttemptRepositoryRoot,
  artifacts: readonly string[],
  ports: RunTestsPorts,
): Readonly<{ ok: true; baseline: ArtifactBaseline<"declared-artifact"> }> | Readonly<{ ok: false; reason: string }> {
  try {
    return { ok: true, baseline: ports.captureScope(root, artifacts) };
  } catch (cause) {
    return { ok: false, reason: `the attempt scope could not be captured: ${describeCause(cause)}` };
  }
}

/**
 * Run `run` between two captures of every live attempt's scope (ADR-0127),
 * taken while the caller holds the runner lock: the Run Scope says whether
 * the bytes held still while the runner ran, and which they were. A capture
 * that fails leaves the scope unobserved, never the run unrun: the run still
 * finished, it just shows no bytes.
 */
async function withRunScope<T>(
  root: AttemptRepositoryRoot,
  artifacts: readonly string[],
  ports: RunTestsPorts,
  run: () => Promise<T>,
): Promise<Readonly<{ ran: T; scope: RunScope }>> {
  const before = captured(root, artifacts, ports);
  const ran = await run();
  const after = captured(root, artifacts, ports);
  return { ran, scope: scopeOfCaptures(before, after) };
}

/** The Run Scope two captures show: unobserved, with the first failure's reason, when either failed. */
function scopeOfCaptures(before: ReturnType<typeof captured>, after: ReturnType<typeof captured>): RunScope {
  if (!before.ok) return unobserved(before.reason);
  if (!after.ok) return unobserved(after.reason);
  return runScopeOf(before.baseline, after.baseline);
}

/** What the runner left at its report path, or why the run proves nothing. */
function leftReport(root: AttemptRepositoryRoot, report: CompletionReportOutcome, ports: RunTestsPorts): DomainResult<LeftReport, string> {
  return match(report)
    .returnType<DomainResult<LeftReport, string>>()
    .with({ kind: "missing" }, (left) => success(left))
    .with({ kind: "produced" }, (produced) => {
      const read = readBackReport(root, produced, ports);
      return read.ok
        ? success({ kind: "text", path: produced.path, text: read.text })
        : failure(`${read.reason}; a run without its report proves nothing`);
    })
    .with({ kind: "unreadable" }, ({ message }) => failure(`the runner's report could not be read: ${message}`))
    .with({ kind: "not-required" }, () => failure("the runner was asked for no report; a run without its report proves nothing"))
    .exhaustive();
}

/** One finished part of the run, or why it proves nothing. */
function finishedPart(
  run: CompletionCheckRunnerResult,
  { owner, runner, files }: ToolchainRun,
  { repositoryRoot }: RunContext,
  ports: RunTestsPorts,
): DomainResult<FinishedPart, string> {
  if (!run.ok) return failure(`the runner did not complete: ${run.error.message}`);
  const outcome = run.value.checkResult.outcome;
  if (outcome.kind === "spawn-failed") return failure(`the runner could not start: ${outcome.message}`);
  if (outcome.timedOut) return failure("the runner timed out; a partial run proves nothing");
  if (outcome.signal !== null) return failure(`the runner was killed by ${outcome.signal}; a partial run proves nothing`);
  if (outcome.exitCode === null) return failure("the runner's exit is unknown");
  const observed = leftReport(repositoryRoot, outcome.report, ports);
  if (!observed.ok) return observed;
  const left = observed.value;
  const report = readEngineRunReport(files, outcome.exitCode, left);
  return success(Object.freeze({
    owner,
    runner,
    files,
    exit: outcome.exitCode,
    report: report.summary,
    current: left.kind === "text" ? readTestReportText(left.text) : null,
    reportNotice: engineRunReportNotice(report),
  }));
}

/** Each runner's part of a run over `files`, or why a command cannot be formed. */
function runnerParts(runners: RunnableRunners, files: NonEmpty<string>): Readonly<{ ok: true; parts: NonEmpty<RunnerPart> }> | Refusal {
  const formed = mapNonEmpty(toolchainRuns(runners, files), (part) => ({ part, command: affectedRunnerCheck(part.runner, part.files) }));
  const errors = formed.flatMap(({ command }) => (command.ok ? [] : command.error.errors));
  const parts = nonEmpty(formed.flatMap(({ part, command }) => (command.ok ? [{ ...part, command: command.value }] : [])));
  return errors.length > 0 || parts === null ? refuse(errors.join("; ")) : { ok: true, parts };
}

/** One part as the operator reads it: its runner and its files. */
const partName = ({ runner, files }: ToolchainRun): string => `${runner.executable} over ${files.join(", ")}`;

/** `message` with the part it is about, wherever the manifest declares more than one runner. */
const ofPart = (part: ToolchainRun, { runners }: RunContext, message: string): string =>
  runners.toolchainRunners === undefined ? message : `${partName(part)}: ${message}`;

/**
 * Run every part in turn, stopping at the first that did not finish: the run
 * then proves nothing. The caller holds the runner lock, and each report is
 * read back under it, so no stop check can overwrite one first.
 */
async function runParts(
  parts: NonEmpty<RunnerPart>,
  context: RunContext,
  ports: RunTestsPorts,
): Promise<Readonly<{ ok: true; finished: NonEmpty<FinishedPart> }> | Refusal> {
  const runPart = async (part: RunnerPart): Promise<DomainResult<FinishedPart, string>> => {
    const run = await ports.runCheck(part.command, context.repositoryRoot);
    if (parts.length > 1) ports.writeDiagnostic(`run-tests: ${partName(part)}\n`);
    ports.writeDiagnostic(runnerOutput(run));
    const outcome = finishedPart(run, part, context, ports);
    return outcome.ok ? outcome : failure(ofPart(part, context, outcome.error));
  };
  const [first, ...rest] = parts;
  const lead = await runPart(first);
  if (!lead.ok) return refuse(lead.error);
  const others: FinishedPart[] = [];
  for (const part of rest) {
    const outcome = await runPart(part);
    if (!outcome.ok) return refuse(outcome.error);
    others.push(outcome.value);
  }
  return { ok: true, finished: nonEmptyOf(lead.value, ...others) };
}

/** The parts as the one run the receipt states (`runVerdict`). */
function finishedRun(parts: NonEmpty<FinishedPart>, files: NonEmpty<string>, context: RunContext, scope: RunScope): FinishedRun {
  const { exit, report, removed } = runVerdict(parts, context);
  return Object.freeze({
    receipt: Object.freeze({ repositoryRoot: context.repositoryRoot, manifestDigest: context.manifest.manifestDigest, files, exit, report, scope }),
    parts,
    removed,
  });
}

/** What the operator is told of the reports: each that gave no summary, then the results removed from the rest. */
const reportNotices = ({ parts, removed }: FinishedRun, context: RunContext): readonly string[] => [
  ...parts.flatMap((part) => (part.reportNotice === null ? [] : [ofPart(part, context, part.reportNotice)])),
  ...removed.map(removedResultsNotice),
];

const armText = (arm: ArmObservation): string =>
  arm.kind === "observed" ? `${arm.testcases.length} testcases` : arm.reason;

/**
 * What `file`'s baseline arm observed, or null when it gets none: absent at
 * `revision` (created since) or unchanged since. Bytes that cannot be read
 * are a `run-failed` arm, and nothing runs. Why an arm is `run-failed` is
 * written to the diagnostic stream.
 */
async function baselineArm(
  root: AttemptRepositoryRoot,
  runner: AffectedRunner,
  file: string,
  revision: GitSha,
  ports: RunTestsPorts,
): Promise<ArmObservation | null> {
  const atRevision = ports.fileAtRevision(root, revision, file);
  if (!atRevision.ok) {
    ports.writeDiagnostic(`run-tests: ${file} at ${revision} cannot be read: ${atRevision.error}\n`);
    return unobservedArm("run-failed");
  }
  if (atRevision.value === null || atRevision.value === ports.currentText(root, file)) return null;
  const result = baselineArmObservation(await ports.runBaselineArm(root, runner, file, atRevision.value), file);
  if (result.kind === "run-failed") ports.writeDiagnostic(`run-tests: the baseline arm of ${file} at ${revision} did not finish: ${result.cause}\n`);
  return baselineArmOf(result);
}

/**
 * The baseline comparison of each file the finished run passed that gets a
 * baseline arm (ADR-0118), in the order named. A file absent at its revision
 * (created since) or unchanged since gets none; one whose baseline bytes
 * cannot be read gets a `run-failed` baseline arm.
 *
 * A run that left no report text passed no file: its report is null (exit 0)
 * or a runner-crash summary (non-zero), neither of which records per-file
 * results, so `armsTheRunPassed` keeps nothing. The current arm is therefore
 * always read from a report. Both arms of a file come from the runner that
 * owns it.
 */
async function baselineComparisons(
  graph: TaskGraph,
  finished: FinishedRun,
  root: AttemptRepositoryRoot,
  ports: RunTestsPorts,
): Promise<readonly TestcaseComparison[]> {
  const arms = armsTheRunPassed(baselineArmPlan(graph.tasks, finished.receipt.files), finished.receipt, root);
  const owned = arms.flatMap(({ file, revision }) =>
    finished.parts.flatMap(({ files, runner, current }) => (current !== null && files.includes(file) ? [{ file, revision, runner, current }] : [])));
  const comparisons: TestcaseComparison[] = [];
  for (const { file, revision, runner, current } of owned) {
    const baseline = await baselineArm(root, runner, file, revision, ports);
    if (baseline === null) continue;
    const comparison = Object.freeze({ file, baselineRevision: revision, baseline, current: armObservationOf(current, file, root) });
    ports.writeDiagnostic(`run-tests: ${file} against its baseline at ${revision}: ${armText(comparison.baseline)} then, ${armText(comparison.current)} now\n`);
    comparisons.push(comparison);
  }
  return Object.freeze(comparisons);
}

const ATTESTING_REMEDY = "An attesting attempt changes nothing and owes no red run; " +
  "leave every scope file as it was when the attempt began, run the tests over those bytes, and report.";

/** A scope the helper could not observe, with the stored reason: the run shows no bytes to any Task. */
function unobservedScopeNotice(reason: string, attesting: readonly string[]): string {
  const attestingClause = attesting.length === 0 ? "" : `, and it is no evidence for attesting Task ${attesting.join(", ")}`;
  return `run-tests: this run's scope bytes were not observed (${reason}), so it shows no bytes: ` +
    `it cannot count as an implementing Task's I6 red${attestingClause}. ` +
    "Fix what kept the scope from being read and run the tests again.\n";
}

/** Why this run counts for nothing one attesting Task needs; an unobserved scope is named once, by `unobservedScopeNotice`. */
const attestedDriftNotice = (drift: AttestedScopeDrift): readonly string[] =>
  match(drift)
    .returnType<readonly string[]>()
    .with({ kind: "differs" }, ({ taskId, artifacts }) => [
      `run-tests: this run is no evidence for attesting Task ${taskId}: ${artifacts.join(", ")} ` +
      `${artifacts.length === 1 ? "differs" : "differ"} from its attempt baseline. ${ATTESTING_REMEDY}\n`,
    ])
    .with({ kind: "unbound" }, ({ taskId, reason }) => [
      `run-tests: this run is no evidence for attesting Task ${taskId}: ${reason}, so no run can show its attempt baseline. ` +
      "Report this to the orchestrator.\n",
    ])
    .with({ kind: "unobserved" }, () => [])
    .exhaustive();

/** An implementing Task whose recorded baseline cannot be read, and what that does to its I6 red. */
const baselineDefectNotice = ({ taskId, baseline, reason }: ImplementationBaselineDefect): string =>
  `run-tests: Task ${taskId}'s ${baseline} baseline cannot be read (${reason}); ` +
  `${baseline === "proof" ? "an I6 red counts for it only over its attempt-baseline bytes" : "no run can count as its I6 red"}. ` +
  "Report this to the orchestrator.\n";

/**
 * What this run counts for nothing, said on stderr at the run, not at
 * settlement (ADR-0127): an unobserved scope once, with its stored reason;
 * each attesting Task the run is no evidence for, with why; and each
 * implementing Task whose recorded baseline cannot be read.
 */
function runScopeNotices(tasks: readonly LiveAttemptTask[], scope: RunScope): readonly string[] {
  const drift = attestedScopeDrift(tasks, scope);
  const unseen = drift.flatMap((entry) => (entry.kind === "unobserved" ? [entry.taskId] : []));
  return [
    ...(scope.kind === "unobserved" ? [unobservedScopeNotice(scope.reason, unseen)] : []),
    ...drift.flatMap(attestedDriftNotice),
    ...implementationBaselineDefects(tasks).map(baselineDefectNotice),
  ];
}

/** One line a reader can scan: the exit and what the report says. */
function summaryLine(receipt: EngineTestRunReceipt): string {
  const report = receipt.report === null
    ? "no readable report"
    : `${receipt.report.total} tests, ${receipt.report.failed} failed (${receipt.report.source})`;
  const compared = receipt.testcases === undefined ? "" : `; ${receipt.testcases.length} compared with their baseline run`;
  return `run-tests: exit ${receipt.exit} — ${report} over ${receipt.files.length} file(s)${compared}\n`;
}

function loadGraph(): Readonly<{ ok: true; graph: TaskGraph; statePath: string }> | Refusal {
  const statePath = taskGraphPath();
  const manager = StateManager.fromPath(statePath);
  if (manager === null) return refuse(`no task graph at ${statePath}`);
  try {
    return { ok: true, graph: manager.load(), statePath: manager.getPath() };
  } catch (cause) {
    return refuse(describeCause(cause));
  }
}

/** Every test file the graph's Tasks declare or have modified, or the caller names, once. */
function knownTestFiles(manifest: FrozenVerificationManifest, graph: TaskGraph, named: readonly string[]): readonly string[] {
  const declared = [...new Set([...named, ...graph.tasks.flatMap(({ file_list, files_modified }) => [...(file_list ?? []), ...(files_modified ?? [])])])];
  const others = new Set(frozenNonTestFiles(manifest, declared));
  return declared.filter((file) => !others.has(file));
}

export function createRunTestsHandler(ports: RunTestsPorts = PRODUCTION_RUN_TESTS_PORTS): HookHandler {
  return async (_stdin, args) => {
    const parsed = parseFilesArgument(args);
    if (!parsed.ok) return { kind: "error", message: parsed.message };
    const loaded = loadGraph();
    if (!loaded.ok) return { kind: "error", message: loaded.message };
    const runnable = engineRunnable(loaded.graph.verification_manifest);
    if (!runnable.ok) return { kind: "error", message: `run-tests: ${runnable.error}; there is no engine runner to run` };
    const { manifest, runners } = runnable.value;
    const notTests = frozenNonTestFiles(manifest, parsed.files);
    if (notTests.length > 0) {
      return { kind: "error", message: `run-tests: ${notTests.join(", ")} ${notTests.length === 1 ? "is" : "are"} not a test file under the frozen test-file suffixes; name the Task's test files` };
    }
    const planned = runnerParts(runners, parsed.files);
    if (!planned.ok) return { kind: "error", message: planned.message };
    const root = ports.callerRoot(loaded.statePath);
    if (!root.ok) return { kind: "error", message: `run-tests: ${root.reason}` };
    const knownTests = knownTestFiles(manifest, loaded.graph, parsed.files);
    const context: RunContext = { repositoryRoot: root.root, manifest, runners, knownTests };

    const lock = await acquireWithin(root.root, ports);
    if (lock.kind === "held") return { kind: "error", message: `run-tests: the runner lock stayed held: ${lock.reason}` };
    const { ran, scope } = await (async () => {
      try {
        return await withRunScope(root.root, liveAttemptScope(loaded.graph.tasks), ports, () => runParts(planned.parts, context, ports));
      } finally {
        const released = lock.release();
        if (released !== null) ports.writeDiagnostic(`run-tests: ${released}\n`);
      }
    })();
    if (!ran.ok) return { kind: "error", message: ran.message };
    const finished = finishedRun(ran.finished, parsed.files, context, scope);
    for (const notice of reportNotices(finished, context)) ports.writeDiagnostic(`run-tests: ${notice}\n`);
    for (const notice of runScopeNotices(loaded.graph.tasks, scope)) ports.writeDiagnostic(notice);
    // The baseline arms run outside the lock: each writes its report in its own worktree.
    const testcases = nonEmpty(await baselineComparisons(loaded.graph, finished, root.root, ports));
    const receipt: EngineTestRunReceipt = Object.freeze(testcases === null ? finished.receipt : { ...finished.receipt, testcases });
    ports.write(summaryLine(receipt));
    ports.write(`${formatEngineTestRunReceipt(receipt)}\n`);
    return { kind: "passthrough" };
  };
}

export default createRunTestsHandler();
