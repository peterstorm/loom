/**
 * The one stop shell for the stop checks (G4, AD-10): the acceptance check
 * (I-slice 1, a claimant's owed acceptance testcases), the affected-test
 * check (I7, the tests the attempt's changed files affect and the test files
 * its Task declares) and the Task
 * mutation check (ADR-0071) and the Task owner check (ADR-0092), which run no
 * runner here: each reads the record its helper (`helper mutation-check`,
 * `helper owner-check`) left, and `taskMutationStopVerdict` or
 * `taskOwnerCheckStopVerdict` decides. The lint check (ADR-0164) lints the
 * files the Task changed, in this process.
 *
 * `runStopChecks` is the shell; every decision is pure and lives elsewhere:
 * - what each check would run comes from `planStopChecks` (INV-1), over the
 *   changed files only `changedFilesAtStop` derives (INV-7);
 * - whether a check may block, and what each counter records, comes from
 *   `stopCheckBlockDecision`;
 * - verdicts come from `judgeStopCheck` and `judgeFinishedRun`, and the one
 *   combined block message from `renderStopChecksBlock`. The affected judge
 *   reads what the Task's own Wave Gate owes each contract
 *   (`graphAcceptanceExpectation`), so a failure that gate excuses as
 *   expected RED never blocks here.
 *
 * The order of operations at one stop: load the TaskGraph, resolve the
 * repository root, derive the changed files, plan, read each runnable check's
 * counter, acquire the tree's runner lock once, run acceptance then
 * affected under it (each report read back digest-checked while the lock is
 * held, AS-031), release, decide. The affected runner launches only when the
 * hook budget still holds its whole timeout; the timeout is never clipped.
 *
 * Total: every infrastructure fault fails OPEN with a note naming its cause,
 * and the stop proceeds for the Wave Gate to judge. The outcome carries only
 * text (INV-3): nothing here reaches settlement, proof, receipts or Wave Gate
 * evidence. What the stop did not answer is also left as the attempt's Open
 * Stop Checks (ADR-0171), which status reports and the two record checks'
 * helpers bring up to date.
 */

import { join } from "node:path";
import { match } from "ts-pattern";
import { graphAcceptanceExpectation, judgeStopCheck, renderStopCheckBlock, type AcceptanceExpectation } from "../../core/acceptance-contract";
// Not in the barrel: re-exporting it there would close an import cycle (see the module's header).
import { planStopChecks } from "../../core/acceptance-contract/stop-check-planner";
import {
  AFFECTED_NOTE_TEXT,
  AFFECTED_OUTSIDE_CWD_PREFIX,
  AFFECTED_OUTSIDE_CWD_SUPPORT_PREFIX,
  AFFECTED_UNREACHED_SUPPORT_PREFIX,
  AFFECTED_STOP_CHECK_MAX_BLOCKS,
  affectedRunnerFiles,
  renderOtherToolchainFile,
  SETTLEMENT_RESERVE_MS,
  STOP_CHECK_NAMES,
  STOP_HOOK_BUDGET_MS,
  TASK_MUTATION_STOP_CHECK_MAX_BLOCKS,
  LINT_STOP_CHECK_MAX_BLOCKS,
  TASK_OWNER_STOP_CHECK_MAX_BLOCKS,
  type AcceptancePlan,
  type AffectedPlan,
  type AffectedStopCheckNoteKind,
  type StopChecksPorts,
  type ChangedFiles,
  type StopCheckBlockCount,
  type StopCheckName,
  type StopChecksOutcome,
  type StopChecksPlan,
} from "../../core/affected-stop-check-types";
import {
  blockAdmission,
  judgeFinishedRun,
  mapSomeChecks,
  markableFindings,
  outputEnds,
  renderAffectedBlock,
  renderExcusedAcceptanceTestcase,
  renderStopChecksBlock,
  stopCheckBlockDecision,
  type BlockAdmission,
  type Blocking,
  type BlockingChecks,
  type EveryCheck,
  type StopCheckBlockCaps,
  type StopChecksBlockParts,
} from "../../core/affected-stop-check";
import { describeExit } from "../../core/owner-verification/outcome";
import {
  renderTaskMutationBlock,
  taskMutationDuty,
  taskMutationStopVerdict,
  type OwedTaskMutation,
  type TaskMutationObservation,
} from "../../core/task-mutation-check";
import {
  renderTaskOwnerCheckBlock,
  taskOwnerCheckDuty,
  taskOwnerCheckStopVerdict,
  type OwedTaskOwnerCheck,
  type TaskOwnerCheckObservation,
} from "../../core/task-owner-check";
import {
  AFFECTED_NOTE_LEAVES_OPEN,
  OPENABLE_CHECKS,
  recordCauseStanding,
  STILL_FAILED,
  undecided,
  type OpenStanding,
  type OpenStopCheck,
  type RecordBlockCause,
} from "../../core/open-stop-checks";
import type { CompletionReportOutcome } from "../../core/completion-suite";
import { describeMissingReport, type CommandEnd } from "../../core/missing-report";
import type { ImplementationAuthorityDigest } from "../../core/implementation-completion";
import { TASK_RECORD_CHECK_OFF, type TaskRecordStopVerdict, type TaskRecordUnavailable } from "../../core/task-record";
import { changedFilesAtStop, NO_CHANGED_FILES } from "../../core/changed-files";
import { NO_ATTEMPT_TREE, type AttemptTree } from "../../core/attempt-tree";
import { outsideTests } from "../../core/outside-tests";
import { NO_TEST_SUPPORT_REACH } from "../../core/test-support-reach";
import { sha256Bytes } from "../../core/digest";
import { engineStubbedContracts } from "../../core/skeleton/graph-view";
import type { LedgerObservation } from "../../core/red-then-green-types";
import { parseJunitTestcasesUnder } from "../../core/report-run-root";
import { renderChangedFileLintBlock, type ChangedFileLint } from "../../core/changed-file-lint";
import { fileRunnerOf } from "../../core/toolchains";
import type { AffectedRunner, FrozenVerificationManifest } from "../../core/verification-manifest";
import type { Task, TaskGraph } from "../../types";
import type { CompletionCheckRunnerResult } from "../../orchestration/completion-check-runner";
import { runnerCommandWithin } from "../../orchestration/mutation-run-steps";
import type { AttemptRepositoryRoot } from "../../attempt-workspace";
import type { Evidence } from "../../machine/types";
import { failure, nonEmpty, success, type DomainResult } from "../../core/orchestration-contract/identity";
import { describeCause } from "../../utils/describe-cause";
import { ACCEPTANCE_STOP_CHECK_MAX_BLOCKS, type StopCheckShellPorts } from "./acceptance-stop-check";
import { NO_BLOCKS_ISSUED } from "./stop-block-counters";

/** The longest runner output tail a blocked agent is shown, per check. */
const OUTPUT_TAIL_CHARS = 4_000;

const CAPS: StopCheckBlockCaps = Object.freeze({
  acceptance: ACCEPTANCE_STOP_CHECK_MAX_BLOCKS,
  affected: AFFECTED_STOP_CHECK_MAX_BLOCKS,
  mutation: TASK_MUTATION_STOP_CHECK_MAX_BLOCKS,
  owner: TASK_OWNER_STOP_CHECK_MAX_BLOCKS,
  lint: LINT_STOP_CHECK_MAX_BLOCKS,
});

/** The attempt's changed files as the shell observed them, or why they could not be. */
export type ChangedFilesObservation =
  | Readonly<{ kind: "observed"; changed: ChangedFiles }>
  | Readonly<{ kind: "unavailable"; reason: string }>;

export type StopChecksInput = Readonly<{
  /** Read inside the shell, so a load fault is a note like every other fault. */
  loadGraph: () => TaskGraph;
  stateFilePath: string;
  taskId: string;
  /**
   * The attempt the stopping agent was issued, which is not always the Task's
   * current one, or null when the harness cannot name it. What the stop leaves
   * open is kept for this attempt alone, so a late stop never touches a newer one's.
   */
  attempt: ImplementationAuthorityDigest | null;
  /** Session and agent id, unique per spawned agent. */
  agentKey: string;
  /** The attempt's changed files beneath the resolved repository root. */
  changedFiles: (root: AttemptRepositoryRoot) => ChangedFilesObservation;
  /**
   * How the record of a Task that owes the mutation check stands against its
   * files beneath the resolved repository root (ADR-0071). Asked only for a
   * Task `taskMutationDuty` says owes the check; a throw is a note.
   */
  taskMutation: (duty: OwedTaskMutation, root: AttemptRepositoryRoot) => TaskMutationObservation;
  /**
   * How the owner-check record of a Task that owes it stands against its
   * family beneath the resolved repository root (ADR-0092). Asked only for a
   * Task `taskOwnerCheckDuty` says owes the check; a throw is a note.
   */
  taskOwnerCheck: (duty: OwedTaskOwnerCheck, root: AttemptRepositoryRoot) => TaskOwnerCheckObservation;
  /**
   * Full-tier lint of the paths the Task changed, by the rule its settlement
   * applies (ADR-0164). An error or a throw is a note.
   */
  lint: (root: AttemptRepositoryRoot, task: Task, changedPaths: readonly string[], tasks: readonly Task[]) => DomainResult<ChangedFileLint, string>;
  /** The hook clock's first reading at hook entry; the budget is measured from it. */
  hookStartedAtMs: number;
  /**
   * What this harness does with a block: null when it reaches the agent and
   * holds it, else the note it becomes, for an agent that has ended already.
   * Asked only when the checks block, and last, so what the stop keeps
   * says how it really ended. A throw is a note.
   */
  undelivered: (blockMessage: string) => Promise<string | null>;
}>;

/** The two filesystem facts the changed files of an epoch rest on. */
export type EpochFilesystemPorts<Root extends string> = Pick<StopChecksPorts<Root, unknown>, "pathExists" | "spellWrite">;

/**
 * The epoch's events with every write spelled on the root (ADR-0116,
 * "Comparing supplied paths"): an Agent may name the repository through a
 * symlink to it, and `changedFilesAtStop` compares lexically, so such a write
 * would otherwise drop out of the changed files.
 *
 * A write whose spelling cannot be probed is decided by what the probe's
 * cause proves. Only a path lexically outside the root is ever probed, so the
 * question is whether the failing prefix could still name the root:
 * - `reaches: "nothing"` (a symlink loop): nothing resolves through the
 *   prefix, so the write names no repository file now. It is external
 *   evidence, set aside as `changedFilesAtStop` sets aside any write outside
 *   the root, and the epoch's other writes are still observed.
 * - `reaches: "unknown"` (permission denied, an I/O error): the prefix may be
 *   a spelling of the root, so the write could be inside it. The epoch is
 *   `unavailable`, naming the prefix, never an observation that silently
 *   leaves the write out.
 */
function writesSpelledOnRoot<Root extends string>(
  events: readonly Evidence[],
  root: Root,
  spellWrite: EpochFilesystemPorts<Root>["spellWrite"],
): DomainResult<readonly Evidence[], string> {
  const spelled: Evidence[] = [];
  for (const event of events) {
    if (event.kind !== "FileWrite") {
      spelled.push(event);
      continue;
    }
    const path = spellWrite(root, event.path);
    if (path.ok) spelled.push(path.value === event.path ? event : Object.freeze({ ...event, path: path.value }));
    else if (path.error.reaches === "unknown") {
      return failure(`a write's path cannot be spelled on the repository root: ${path.error.reason}`);
    }
  }
  return success(spelled);
}

/**
 * The changed files of one attempt epoch, as every stop shell derives them:
 * the epoch's ledger events, each write spelled on the root by the injected
 * `spellWrite` port, and the stop-time `pathExists` predicate go to
 * `changedFilesAtStop`, the INV-7 owner, unfiltered. A pure join over the two
 * ports: an epoch that could not be read, or a write that could be inside the
 * root but could not be spelled on it, is `unavailable`, never an empty set of
 * changed files. The root reaches it already resolved: the stop shell's
 * `attemptRoot` port answers `no-root` when it cannot be.
 */
export function epochChangedFiles<Root extends string>(
  ledger: LedgerObservation,
  ports: EpochFilesystemPorts<Root>,
): (root: Root) => ChangedFilesObservation {
  return (root) => {
    if (ledger.kind !== "read") {
      return Object.freeze({ kind: "unavailable", reason: `the attempt's ledger epoch is unreadable: ${ledger.reason}` });
    }
    const events = writesSpelledOnRoot(ledger.events, root, ports.spellWrite);
    return events.ok
      ? Object.freeze({ kind: "observed", changed: changedFilesAtStop(events.value, root, (path) => ports.pathExists(root, path)) })
      : Object.freeze({ kind: "unavailable", reason: events.error });
  };
}

// --- Per-check results ---

/** What one check contributes at this stop. A failing check renders its block part once the remaining blocks are known. */
type CheckResult =
  | Readonly<{ kind: "idle" }>
  | Readonly<{ kind: "passed"; note: string | null }>
  | Readonly<{ kind: "failing"; part: (blocksRemaining: number) => string; standing: OpenStanding }>
  /** The check had nothing to answer, and the stop says why. */
  | Readonly<{ kind: "note"; note: string }>
  /** The check did not decide. `note` is null when the stop already says so for several checks at once. */
  | Readonly<{ kind: "undecided"; reason: string; note: string | null }>;

/** A check the plan turned on, with its runner. Everything else has already settled into a result. */
type Arm<Plan> = Readonly<{ kind: "runnable"; plan: Plan }> | CheckResult;

type OnAcceptance = Extract<AcceptancePlan, { kind: "on" }>;
type OnAffected = Extract<AffectedPlan, { kind: "on" }>;

const IDLE: CheckResult = Object.freeze({ kind: "idle" });
const tail = (text: string): string => text.length <= OUTPUT_TAIL_CHARS ? text : `…${text.slice(-OUTPUT_TAIL_CHARS)}`;

/** A run the runner observed to its end, with its output. */
type FinishedRun = Extract<CompletionCheckRunnerResult, { ok: true }>;

const runnerOutput = (run: FinishedRun): string =>
  tail([run.value.diagnostics.stdoutTail, run.value.diagnostics.stderrTail].filter((part) => part.trim() !== "").join("\n"));

/** How each stream of the runner's output ends, for a note. */
const streamEnds = ({ value: { diagnostics } }: FinishedRun): readonly string[] =>
  outputEnds({ stdout: diagnostics.stdoutTail, stderr: diagnostics.stderrTail });

const acceptanceNote = (taskId: string, why: string): CheckResult => Object.freeze({
  kind: "undecided",
  reason: why,
  note: `acceptance stop check for ${taskId} did not decide (${why}); the stop proceeds and the Wave Gate judges`,
});

const affectedReason = (kind: AffectedStopCheckNoteKind, detail: string | null): string =>
  `${AFFECTED_NOTE_TEXT[kind]}${detail === null ? "" : ` (${detail})`}`;

const affectedNoteText = (taskId: string, kind: AffectedStopCheckNoteKind, detail: string | null = null): string =>
  `affected stop check for ${taskId}: ${affectedReason(kind, detail)}; the stop proceeds`;

const affectedNote = (taskId: string, kind: AffectedStopCheckNoteKind, detail: string | null = null): CheckResult => {
  const note = affectedNoteText(taskId, kind, detail);
  return AFFECTED_NOTE_LEAVES_OPEN[kind]
    ? Object.freeze({ kind: "undecided", reason: affectedReason(kind, detail), note })
    : Object.freeze({ kind: "note", note });
};

// --- Arms: what the plan leaves for each check ---

function acceptanceArm(taskId: string, plan: AcceptancePlan, rootFault: string | null): Arm<OnAcceptance> {
  if (plan.kind === "off") {
    return plan.reason.kind === "command-refused"
      ? acceptanceNote(taskId, `the runner command is invalid for these files: ${plan.reason.errors.join("; ")}`)
      : IDLE;
  }
  return rootFault === null ? Object.freeze({ kind: "runnable", plan }) : acceptanceNote(taskId, rootFault);
}

type AffectedObservation = ChangedFilesObservation | Readonly<{ kind: "no-root"; reason: string }>;

/** Why the affected check cannot decide whatever its plan says: no root, or no readable epoch. */
function affectedFault(taskId: string, observation: AffectedObservation): CheckResult | null {
  if (observation.kind === "no-root") return affectedNote(taskId, "repository-unavailable", observation.reason);
  if (observation.kind === "unavailable") return affectedNote(taskId, "crashed", observation.reason);
  return null;
}

function affectedArm(taskId: string, plan: AffectedPlan, observation: AffectedObservation): Arm<OnAffected> {
  if (plan.kind === "on") return affectedFault(taskId, observation) ?? Object.freeze({ kind: "runnable", plan });
  const { reason } = plan;
  // A missing runner is idle before the changed files matter.
  if (reason.kind === "no-runner") return IDLE;
  return affectedFault(taskId, observation) ?? match(reason)
    .returnType<CheckResult>()
    .with({ kind: "no-changed-files" }, ({ outsideCwd }) => affectedNote(taskId, "no-changed-files", outsideCwd === null
      ? null
      : outsideCwd.map((file) => `${AFFECTED_OUTSIDE_CWD_PREFIX}: ${file}`).join("; ")))
    .with({ kind: "other-toolchain" }, ({ files }) => affectedNote(taskId, "other-toolchain", files.map(renderOtherToolchainFile).join("; ")))
    .with({ kind: "only-unreached-test-support" }, ({ files }) =>
      affectedNote(taskId, "only-unreached-test-support", files.map((file) => `${AFFECTED_UNREACHED_SUPPORT_PREFIX}: ${file}`).join("; ")))
    .with({ kind: "test-support-tests-outside-cwd" }, ({ files, unreached }) => affectedNote(taskId, "test-support-tests-outside-cwd", [
      ...files.map((file) => `${AFFECTED_OUTSIDE_CWD_SUPPORT_PREFIX}: ${file}`),
      ...unreached.map((file) => `${AFFECTED_UNREACHED_SUPPORT_PREFIX}: ${file}`),
    ].join("; ")))
    .with({ kind: "command-refused" }, ({ errors }) => affectedNote(taskId, "command-refused", errors.join("; ")))
    .exhaustive();
}

/** The repository root the stop resolved, or why it could not. */
type ResolvedRoot = ReturnType<StopCheckShellPorts["attemptRoot"]>;

/**
 * What a record-reading arm (the Task mutation check, the Task owner check)
 * observes: `off` for a Task that owes nothing, otherwise its record's
 * standing through `observe`. A missing root or a throwing observation is
 * `unavailable`, which each arm's verdict reads as a note, never a block.
 */
function recordObservation<Owed, Observation>(
  owed: Owed | null,
  resolvedRoot: ResolvedRoot,
  observe: (owed: Owed, root: AttemptRepositoryRoot) => Observation,
): Observation | TaskRecordUnavailable | typeof TASK_RECORD_CHECK_OFF {
  if (owed === null) return TASK_RECORD_CHECK_OFF;
  if (!resolvedRoot.ok) return Object.freeze({ kind: "unavailable", reason: resolvedRoot.reason });
  try {
    return observe(owed, resolvedRoot.root);
  } catch (cause) {
    return Object.freeze({ kind: "unavailable", reason: describeCause(cause) });
  }
}

/** A record-reading arm's verdict as the stop's result; it runs no runner. */
const recordArmResult = <Cause extends RecordBlockCause>(
  verdict: TaskRecordStopVerdict<Cause>,
  render: (cause: Cause, command: string, blocksRemaining: number) => string,
): CheckResult =>
  match(verdict)
    .returnType<CheckResult>()
    .with({ kind: "idle" }, () => IDLE)
    .with({ kind: "passed" }, () => Object.freeze({ kind: "passed", note: null }))
    .with({ kind: "reported" }, ({ note }) => Object.freeze({ kind: "note", note }))
    .with({ kind: "note" }, ({ reason, note }) => Object.freeze({ kind: "undecided", reason, note }))
    .with({ kind: "failing" }, ({ cause, command }) =>
      Object.freeze({ kind: "failing", part: (remaining: number) => render(cause, command, remaining), standing: recordCauseStanding(cause) }))
    .exhaustive();

/** The mutation arm's result: `taskMutationStopVerdict` over the record `helper mutation-check` left. */
function mutationResult(input: StopChecksInput, graph: TaskGraph, resolvedRoot: ResolvedRoot): CheckResult {
  const duty = taskMutationDuty(graph, input.taskId);
  const observed = recordObservation(duty.kind === "off" ? null : duty, resolvedRoot, input.taskMutation);
  return recordArmResult(taskMutationStopVerdict(input.taskId, observed), renderTaskMutationBlock);
}

/** The owner arm's result (ADR-0092): `taskOwnerCheckStopVerdict` over the record `helper owner-check` left. */
function ownerResult(input: StopChecksInput, graph: TaskGraph, resolvedRoot: ResolvedRoot): CheckResult {
  const duty = taskOwnerCheckDuty(graph, input.taskId);
  const observed = recordObservation(duty.kind === "off" ? null : duty, resolvedRoot, input.taskOwnerCheck);
  return recordArmResult(taskOwnerCheckStopVerdict(input.taskId, observed), renderTaskOwnerCheckBlock);
}

const lintNote = (taskId: string, why: string): CheckResult =>
  Object.freeze({ kind: "undecided", reason: why, note: `lint stop check for ${taskId} did not decide (${why}); the stop proceeds and the settlement judges` });

/**
 * The lint arm's result (ADR-0164): this attempt's writes, with what the
 * Task's earlier attempts recorded, given to the settlement's own lint and
 * scope rule. The settlement reads the bytes instead of the ledger, so it
 * also judges a change the ledger does not record.
 */
function lintResult(input: StopChecksInput, graph: TaskGraph, resolvedRoot: ResolvedRoot, observation: AffectedObservation): CheckResult {
  const task = graph.tasks.find(({ id }) => id === input.taskId);
  if (task === undefined) return IDLE;
  if (!resolvedRoot.ok) return lintNote(input.taskId, resolvedRoot.reason);
  if (observation.kind !== "observed") return lintNote(input.taskId, observation.reason);
  const changed = observation.changed.kind === "some" ? observation.changed.files : [];
  const paths = [...new Set<string>([...changed, ...(task.files_modified ?? [])])];
  if (paths.length === 0) return IDLE;
  try {
    const linted = input.lint(resolvedRoot.root, task, paths, graph.tasks);
    if (!linted.ok) return lintNote(input.taskId, linted.error);
    const { value } = linted;
    return value.kind === "clean"
      ? Object.freeze({ kind: "passed", note: null })
      : Object.freeze({ kind: "failing", part: (remaining: number) => renderChangedFileLintBlock(value, remaining), standing: STILL_FAILED });
  } catch (cause) {
    return lintNote(input.taskId, describeCause(cause));
  }
}

// --- Running one check under the held lock ---

/** Read a produced report back while the lock is held, refusing one whose bytes changed since the runner produced it. */
function readBack(ports: StopCheckShellPorts, root: AttemptRepositoryRoot, report: Readonly<{ path: string; digest: string }>):
  Readonly<{ ok: true; bytes: Uint8Array }> | Readonly<{ ok: false; reason: string }> {
  let bytes: Uint8Array;
  try {
    bytes = ports.readReport(join(root, report.path));
  } catch (cause) {
    return { ok: false, reason: `the report could not be read back: ${describeCause(cause)}` };
  }
  return sha256Bytes(bytes) === report.digest ? { ok: true, bytes } : { ok: false, reason: "the report changed after the runner produced it" };
}

/** Why a finished run has no report to judge. One that wrote none is told what to correct after a clean exit, and otherwise how its output ends. */
const noReportDetail = (report: Exclude<CompletionReportOutcome, { readonly kind: "produced" }>, end: CommandEnd, run: FinishedRun): string =>
  match(report)
    .with({ kind: "missing" }, (missing) =>
      [describeMissingReport(missing, end), ...(end.exitCode === 0 ? [] : streamEnds(run))].join("; "))
    .with({ kind: "unreadable" }, ({ path, message }) => `${path} could not be read: ${message}`)
    .with({ kind: "not-required" }, ({ kind }) => kind)
    .exhaustive();

async function runAcceptance(taskId: string, plan: OnAcceptance, root: AttemptRepositoryRoot, ports: StopCheckShellPorts): Promise<CheckResult> {
  const note = (why: string): CheckResult => acceptanceNote(taskId, why);
  const run = await ports.runCheck(plan.command, root);
  if (!run.ok) return note(`the runner did not complete: ${run.error.message}`);
  const outcome = run.value.checkResult.outcome;
  if (outcome.kind === "spawn-failed") return note(`the runner could not start: ${outcome.message}`);
  // A report a killed runner left behind is partial: its absent testcases say nothing about the agent.
  if (outcome.timedOut) return note("the runner timed out");
  if (outcome.signal !== null) return note(`the runner was killed by ${outcome.signal}`);
  if (outcome.report.kind !== "produced") return note(`the runner produced no report (${noReportDetail(outcome.report, outcome, run)})`);
  const read = readBack(ports, root, outcome.report);
  if (!read.ok) return note(read.reason);
  const verdict = judgeStopCheck(plan.check, outcome.report.digest, parseJunitTestcasesUnder(read.bytes, root));
  if (verdict.kind === "passed") return Object.freeze({ kind: "passed", note: null });
  if (verdict.kind === "unobservable") return note(verdict.reason);
  const output = runnerOutput(run);
  return Object.freeze({ kind: "failing", part: (remaining) => renderStopCheckBlock(verdict.testcases, output, remaining), standing: STILL_FAILED });
}

/** A pass as it counts for the whole attempt: while the run said nothing about files another toolchain owns, the check stays open (ADR-0207). */
function countingOtherToolchain(taskId: string, { otherToolchain }: OnAffected, result: CheckResult): CheckResult {
  if (result.kind !== "passed" || otherToolchain.length === 0) return result;
  const detail = otherToolchain.map(renderOtherToolchainFile).join("; ");
  const note = affectedNoteText(taskId, "other-toolchain", detail);
  return Object.freeze({
    kind: "undecided",
    reason: affectedReason("other-toolchain", detail),
    note: result.note === null ? note : `${result.note}\n${note}`,
  });
}

/** What the affected judge and renderer read from the TaskGraph for one Task. */
type AffectedContext = Readonly<{
  graph: TaskGraph;
  task: Task;
  expectation: AcceptanceExpectation;
  stubbed: ReadonlySet<string>;
}>;

async function runAffected(
  taskId: string,
  plan: OnAffected,
  { graph, task, expectation, stubbed }: AffectedContext,
  root: AttemptRepositoryRoot,
  ports: StopCheckShellPorts,
): Promise<CheckResult> {
  const note = (kind: AffectedStopCheckNoteKind, detail: string | null = null): CheckResult => affectedNote(taskId, kind, detail);
  const run = await ports.runCheck(plan.command, root);
  if (!run.ok) return note("did-not-complete", run.error.message);
  const outcome = run.value.checkResult.outcome;
  if (outcome.kind === "spawn-failed") return note("start-failed", outcome.message);
  // A killed runner's report is partial, so it is never judged.
  if (outcome.timedOut) return note("timed-out", `${plan.command.timeoutMs} ms`);
  if (outcome.signal !== null) return note("killed", outcome.signal);
  if (outcome.report.kind !== "produced") return note("no-readable-report", noReportDetail(outcome.report, outcome, run));
  const read = readBack(ports, root, outcome.report);
  if (!read.ok) return note("no-readable-report", read.reason);
  const verdict = judgeFinishedRun(outcome, parseJunitTestcasesUnder(read.bytes, root), expectation, stubbed);
  switch (verdict.kind) {
    case "passed":
      return Object.freeze({ kind: "passed", note: verdict.observed === "zero-tests" ? affectedNoteText(taskId, "zero-tests") : null });
    case "excused":
      return Object.freeze({
        kind: "passed",
        note: affectedNoteText(taskId, "acceptance-red-excused", verdict.excused.map(renderExcusedAcceptanceTestcase).join("; ")),
      });
    case "unobservable":
      return note("no-readable-report", verdict.reason);
    case "failed-exit":
      return note("failed-exit", [describeExit(verdict.exit), ...streamEnds(run)].join("; "));
    case "failing": {
      const output = runnerOutput(run);
      const attribution = Object.freeze({
        declared: [...(task.file_list ?? []), ...affectedRunnerFiles(plan.command.cwd, plan.selections)],
        repositoryRoot: root,
        outside: outsideTests(graph, task, markableFindings(verdict.testcases).map(({ file }) => file), {
          repositoryRoot: root,
          directories: [plan.command.cwd],
          mayExist: (path) => ports.pathExists(root, path),
        }),
      });
      return Object.freeze({
        kind: "failing",
        part: (remaining) => renderAffectedBlock(verdict.testcases, verdict.excused, attribution, output, remaining),
        standing: STILL_FAILED,
      });
    }
  }
}

// --- The stop ---

type Results = Readonly<Record<StopCheckName, CheckResult>>;
type Issued = Readonly<Record<StopCheckName, StopCheckBlockCount>>;
type Failing = Extract<CheckResult, { kind: "failing" }>;

const failingOf = (result: CheckResult): Failing | null => result.kind === "failing" ? result : null;

const isRunnable = <Plan>(arm: Arm<Plan>): arm is Readonly<{ kind: "runnable"; plan: Plan }> => arm.kind === "runnable";

/**
 * A runnable check stays runnable only while it may still block this agent,
 * as `blockAdmission` decides from its counter. When it may not, the gate's
 * note says why (the cap, or an unreadable counter), and the check fails open
 * without running.
 */
function admitted<Plan>(taskId: string, arm: Arm<Plan>, admission: BlockAdmission): Arm<Plan> {
  if (!isRunnable(arm) || admission.kind === "may-block") return arm;
  return Object.freeze({ kind: "undecided", reason: admission.note, note: `stop checks for ${taskId}: ${admission.note}` });
}

const notesOf = (results: Results): readonly string[] =>
  STOP_CHECK_NAMES.flatMap((name) => {
    const result = results[name];
    const note = result.kind === "idle" || result.kind === "failing" ? null : result.note;
    return note === null ? [] : [note];
  });

/** Why each check that did not pass lets the stop proceed: it did not decide, or it failed and may not block (`unheld`). */
const unansweredOf = (results: Results, unheld: readonly string[]): readonly string[] =>
  Object.freeze([...new Set([
    ...STOP_CHECK_NAMES.flatMap((name) => {
      const result = results[name];
      return result.kind === "undecided" ? [result.reason] : [];
    }),
    ...unheld,
  ])]);

/** How a result leaves its check, or null when it is answered or had nothing to answer. */
const standingOf = (result: CheckResult): OpenStanding | null =>
  match(result)
    .returnType<OpenStanding | null>()
    .with({ kind: "idle" }, { kind: "passed" }, { kind: "note" }, () => null)
    .with({ kind: "undecided" }, ({ reason }) => undecided(reason))
    .with({ kind: "failing" }, ({ standing }) => standing)
    .exhaustive();

/** The Open Stop Checks the results leave. */
const openOf = (results: Results): readonly OpenStopCheck[] =>
  OPENABLE_CHECKS.flatMap((check) => {
    const standing = standingOf(results[check]);
    return standing === null ? [] : [Object.freeze({ check, standing })];
  });

/** What a stop decided: its outcome, and the checks it leaves open. */
type Decided = Readonly<{ outcome: StopChecksOutcome; open: readonly OpenStopCheck[] }>;

/** The stop the results belong to: whose Task it is, and whose counters a block writes. */
type Stopper = Pick<StopChecksInput, "taskId" | "agentKey">;

/** Each blocking check's part of the message, rendered with the blocks its counter leaves: the same checks the block names. */
const blockParts = (blocking: BlockingChecks<EveryCheck<Failing>>): StopChecksBlockParts =>
  mapSomeChecks<EveryCheck<Blocking<Failing>>, string>(blocking, (name, { failure, blocks }) => failure.part(CAPS[name] - blocks));

/** Settle the results into one outcome, writing only the counters the decision names. */
function settledOutcome({ taskId, agentKey }: Stopper, results: Results, issued: Issued, ports: StopCheckShellPorts, extraNotes: readonly string[]): StopChecksOutcome {
  const decision = stopCheckBlockDecision<EveryCheck<Failing>>(issued, {
    acceptance: failingOf(results.acceptance),
    affected: failingOf(results.affected),
    mutation: failingOf(results.mutation),
    owner: failingOf(results.owner),
    lint: failingOf(results.lint),
  }, CAPS);
  const notes = [...notesOf(results), ...decision.notes.map((note) => `stop checks for ${taskId}: ${note}`), ...extraNotes];
  if (decision.outcome === "proceed") {
    if (notes.length > 0) return Object.freeze({ kind: "note", message: notes.join("\n"), unanswered: unansweredOf(results, decision.notes) });
    return STOP_CHECK_NAMES.some((name) => results[name].kind === "passed") ? Object.freeze({ kind: "passed" }) : Object.freeze({ kind: "skip" });
  }
  const { blocking } = decision;
  for (const name of STOP_CHECK_NAMES) {
    const check = blocking[name];
    if (check !== null) ports.blocks.record(name, agentKey, check.blocks);
  }
  const body = renderStopChecksBlock(blockParts(blocking));
  return Object.freeze({
    kind: "block",
    message: notes.length === 0 ? body : `${body}\n\nStop-check notes:\n${notes.map((note) => `- ${note}`).join("\n")}`,
  });
}

const settle = (stopper: Stopper, results: Results, issued: Issued, ports: StopCheckShellPorts, extraNotes: readonly string[]): Decided =>
  Object.freeze({ outcome: settledOutcome(stopper, results, issued, ports, extraNotes), open: openOf(results) });

/** What the planner asks of the attempt's tree at `root`, as every stop shell and the plan view answer it. */
export const attemptTreeAt = <Root extends string>(
  root: Root,
  manifest: FrozenVerificationManifest | undefined,
  changed: ChangedFiles,
  ports: Pick<StopChecksPorts<Root, unknown>, "pathExists" | "testSupportReach">,
): AttemptTree => Object.freeze({
  reach: ports.testSupportReach?.(root, manifest, changed) ?? NO_TEST_SUPPORT_REACH,
  exists: (path) => ports.pathExists(root, path),
});

/** The stop's plan over what the shell observed: the changed files and the attempt's tree. Without a root there is neither. */
function observedPlan(
  input: StopChecksInput,
  graph: TaskGraph,
  resolvedRoot: ResolvedRoot,
  ports: Pick<StopCheckShellPorts, "pathExists" | "testSupportReach">,
): Readonly<{ observation: AffectedObservation; plan: StopChecksPlan }> {
  const observation = resolvedRoot.ok ? input.changedFiles(resolvedRoot.root) : Object.freeze({ kind: "no-root" as const, reason: resolvedRoot.reason });
  const changed = observation.kind === "observed" ? observation.changed : NO_CHANGED_FILES;
  const tree = resolvedRoot.ok ? attemptTreeAt(resolvedRoot.root, graph.verification_manifest, changed, ports) : NO_ATTEMPT_TREE;
  return Object.freeze({ observation, plan: planStopChecks(graph, input.taskId, changed, tree) });
}

/** The arms that run no runner. They are settled before the lock is taken. */
const unlockedResults = (
  input: StopChecksInput,
  graph: TaskGraph,
  resolvedRoot: ResolvedRoot,
  observation: AffectedObservation,
): Pick<Results, "mutation" | "owner" | "lint"> => Object.freeze({
  mutation: mutationResult(input, graph, resolvedRoot),
  owner: ownerResult(input, graph, resolvedRoot),
  lint: lintResult(input, graph, resolvedRoot, observation),
});

async function decide(input: StopChecksInput, ports: StopCheckShellPorts): Promise<Decided> {
  const { taskId } = input;
  const graph = input.loadGraph();
  const resolvedRoot = ports.attemptRoot(input.stateFilePath, taskId);
  const { observation, plan } = observedPlan(input, graph, resolvedRoot, ports);
  if (plan.kind === "unknown-task") return Object.freeze({ outcome: Object.freeze({ kind: "skip" }), open: [] });

  const planned = Object.freeze({
    acceptance: acceptanceArm(taskId, plan.acceptance, resolvedRoot.ok ? null : resolvedRoot.reason),
    affected: affectedArm(taskId, plan.affected, observation),
  });
  const unlocked = unlockedResults(input, graph, resolvedRoot, observation);
  // Only a check that would run, or that would block, reads its counter.
  const issued: Issued = Object.freeze({
    acceptance: isRunnable(planned.acceptance) ? ports.blocks.issued("acceptance", input.agentKey) : NO_BLOCKS_ISSUED,
    affected: isRunnable(planned.affected) ? ports.blocks.issued("affected", input.agentKey) : NO_BLOCKS_ISSUED,
    mutation: unlocked.mutation.kind === "failing" ? ports.blocks.issued("mutation", input.agentKey) : NO_BLOCKS_ISSUED,
    owner: unlocked.owner.kind === "failing" ? ports.blocks.issued("owner", input.agentKey) : NO_BLOCKS_ISSUED,
    lint: unlocked.lint.kind === "failing" ? ports.blocks.issued("lint", input.agentKey) : NO_BLOCKS_ISSUED,
  });
  const acceptance = admitted(taskId, planned.acceptance, blockAdmission("acceptance", issued.acceptance, CAPS.acceptance));
  const affected = admitted(taskId, planned.affected, blockAdmission("affected", issued.affected, CAPS.affected));

  // Without a root every arm is already settled (a note, or idle when its check is off); the guard also narrows `root`.
  if (!resolvedRoot.ok || (!isRunnable(acceptance) && !isRunnable(affected))) {
    return settle(input, { acceptance: resultOf(acceptance), affected: resultOf(affected), ...unlocked }, issued, ports, []);
  }
  const root = resolvedRoot.root;
  const lock = ports.acquireRunner(root);
  if (lock.kind === "held") {
    return settle(input, {
      acceptance: isRunnable(acceptance) ? acceptanceNote(taskId, lock.reason) : acceptance,
      affected: isRunnable(affected) ? affectedNote(taskId, "lock-held", lock.reason) : affected,
      ...unlocked,
    }, issued, ports, []);
  }
  const ran = await runAdmitted(input, { acceptance, affected }, Object.freeze({ graph, task: plan.task }), root, ports);
  // Released on every path, and its fault named on every path: a crash under the lock still reports it.
  const releaseFault = lock.release();
  const notes = [
    ...(ran.crash === null ? [] : [crashNote(taskId, ran.crash)]),
    ...(releaseFault === null ? [] : [`stop checks for ${taskId}: ${releaseFault}`]),
  ];
  try {
    return settle(input, { ...ran.results, ...unlocked }, issued, ports, notes);
  } catch (cause) {
    return crashed(taskId, cause, notes);
  }
}

/** The runner checks' results under the held lock, and the fault that stopped a runner, if one did: a throw never skips the release. */
type Ran = Readonly<{ results: Pick<Results, "acceptance" | "affected">; crash: string | null }>;
type RanArm = Readonly<{ result: CheckResult; crash: string | null }>;

/** The TaskGraph a known Task's stop was planned from, and the Task. */
type PlannedTask = Readonly<{ graph: TaskGraph; task: Task }>;

/** Run one arm; an arm that is not runnable is already its result. */
async function ranArm<Plan>(arm: Arm<Plan>, run: (plan: Plan) => Promise<CheckResult>): Promise<RanArm> {
  if (!isRunnable(arm)) return { result: arm, crash: null };
  try {
    return { result: await run(arm.plan), crash: null };
  } catch (cause) {
    const crash = describeCause(cause);
    return { result: stoppedBy(crash, arm), crash };
  }
}

/** Run each admitted check in order, acceptance then affected. A crash runs nothing after it, and keeps what was decided before it. */
async function runAdmitted(
  input: StopChecksInput,
  arms: Readonly<{ acceptance: Arm<OnAcceptance>; affected: Arm<OnAffected> }>,
  planned: PlannedTask,
  root: AttemptRepositoryRoot,
  ports: StopCheckShellPorts,
): Promise<Ran> {
  const acceptance = await ranArm(arms.acceptance, (plan) => runAcceptance(input.taskId, plan, root, ports));
  const affected = acceptance.crash === null
    ? await ranArm(arms.affected, (plan) => runAffectedWithinBudget(input, plan, planned, root, ports))
    : { result: stoppedBy(acceptance.crash, arms.affected), crash: acceptance.crash };
  return Object.freeze({ results: Object.freeze({ acceptance: acceptance.result, affected: affected.result }), crash: affected.crash });
}

const crashNote = (taskId: string, crash: string): string => `stop checks for ${taskId} crashed and did not decide: ${crash}`;

/** A stop whose checks crashed as a whole: it proceeds, and none of them is answered. */
const crashed = (taskId: string, cause: unknown, notes: readonly string[]): Decided => {
  const crash = describeCause(cause);
  return Object.freeze({
    outcome: Object.freeze({ kind: "note", message: [crashNote(taskId, crash), ...notes].join("\n"), unanswered: [`the checks crashed: ${crash}`] }),
    open: [Object.freeze({ check: "all", standing: undecided(`they crashed: ${crash}`) })],
  });
};

/** An arm once a crash under the lock stopped the runner checks: a runnable one was not answered, and the one crash note says so. */
const stoppedBy = <Plan>(crash: string, arm: Arm<Plan>): CheckResult =>
  isRunnable(arm) ? Object.freeze({ kind: "undecided", reason: `the check crashed: ${crash}`, note: null }) : arm;

/** A non-runnable arm is already its result; a runnable one that never ran contributes nothing. */
const resultOf = <Plan>(arm: Arm<Plan>): CheckResult => isRunnable(arm) ? IDLE : arm;

/** Longest timeout allowed for the fast-fail direct-test pre-stage of the affected stop check (loom#620). */
const DIRECT_STOP_CHECK_TIMEOUT_MS = 60_000;
/** Shortest slack worth launching the direct-test pre-stage when the full affected runner still fits. */
const MIN_DIRECT_STOP_CHECK_TIMEOUT_MS = 5_000;

/**
 * Fast-fail pre-stage for the affected stop check (loom#620): runs changed,
 * declared, and direct-importing tests via `fileRunnerOf` before the full
 * `affectedRunner` so hub-module breakages block in seconds instead of timing
 * out the stop hook. When the full affected runner fits the remaining budget,
 * the pre-stage is capped to the slack above `plan.command.timeoutMs` so a
 * passing pre-stage never starves the full run. Returns a `Failing` result
 * immediately when a direct test fails, or null so the full affected check
 * proceeds (never falsely passing on a partial subset).
 */
async function tryDirectAffectedPreStage(
  taskId: string,
  plan: OnAffected,
  context: AffectedContext,
  root: AttemptRepositoryRoot,
  deadline: number,
  ports: StopCheckShellPorts,
): Promise<Failing | null> {
  const manifest = context.graph.verification_manifest;
  if (ports.directAffectedTests === undefined || manifest?.affectedRunner === undefined) return null;
  const left = deadline - ports.now();
  const fileRunner = fileRunnerOf(manifest.affectedRunner, manifest.acceptanceRunner);
  const directRunner: AffectedRunner = { ...fileRunner, cwd: manifest.affectedRunner.cwd };
  const baseDirectTimeoutMs = Math.min(DIRECT_STOP_CHECK_TIMEOUT_MS, directRunner.timeoutMs);
  const minDirectTimeoutMs = Math.min(MIN_DIRECT_STOP_CHECK_TIMEOUT_MS, baseDirectTimeoutMs);
  const directTimeoutMs = left >= plan.command.timeoutMs
    ? Math.min(baseDirectTimeoutMs, left - plan.command.timeoutMs)
    : baseDirectTimeoutMs;
  if (directTimeoutMs < minDirectTimeoutMs || left < directTimeoutMs) return null;
  const directFiles = nonEmpty(ports.directAffectedTests(root, manifest, plan));
  if (directFiles === null) return null;
  const command = runnerCommandWithin(directRunner, directFiles, directTimeoutMs);
  if (!command.ok) {
    process.stderr.write(`loom(stop-checks): skipping direct-test pre-stage for ${taskId}: ${command.error}\n`);
    return null;
  }
  const directResult = await runAffected(
    taskId,
    { ...plan, command: command.value, reportPath: directRunner.report.path },
    context,
    root,
    ports,
  );
  if (directResult.kind === "undecided") {
    process.stderr.write(`loom(stop-checks): direct-test pre-stage for ${taskId} did not decide: ${directResult.reason}\n`);
  }
  return failingOf(directResult);
}

/** Run the direct-test pre-stage when configured, then the full affected runner while budget holds its whole timeout. */
async function runAffectedWithinBudget(
  input: StopChecksInput,
  plan: OnAffected,
  { graph, task }: PlannedTask,
  root: AttemptRepositoryRoot,
  ports: StopCheckShellPorts,
): Promise<CheckResult> {
  const deadline = input.hookStartedAtMs + STOP_HOOK_BUDGET_MS - SETTLEMENT_RESERVE_MS;
  const context: AffectedContext = Object.freeze({
    graph,
    task,
    expectation: graphAcceptanceExpectation(graph, task.wave),
    stubbed: engineStubbedContracts(graph),
  });
  const directFailure = await tryDirectAffectedPreStage(input.taskId, plan, context, root, deadline, ports);
  if (directFailure !== null) return directFailure;
  const left = deadline - ports.now();
  if (left < plan.command.timeoutMs) {
    return affectedNote(input.taskId, "budget-exhausted", `${Math.max(left, 0)} ms left, the runner needs ${plan.command.timeoutMs} ms`);
  }
  return countingOtherToolchain(input.taskId, plan, await runAffected(input.taskId, plan, context, root, ports));
}

/** What was decided, once the harness was asked whether its block reaches the agent: one that does not is a note, over the same open checks. */
async function delivered({ undelivered }: StopChecksInput, decided: Decided): Promise<Decided> {
  if (decided.outcome.kind !== "block") return decided;
  const message = await undelivered(decided.outcome.message);
  return message === null
    ? decided
    : Object.freeze({ ...decided, outcome: Object.freeze({ kind: "note", message, unanswered: ["a check failed, and the agent could not be held"] }) });
}

/**
 * Decide the stop, deliver it, then keep what it left. Total: every fault
 * becomes a note, and a stop that proceeds clears every one of the agent's
 * block counters. A `block` outcome is one that holds the agent: it is counted
 * as a hold, and its open checks are kept until the agent's next stop.
 */
export async function runStopChecks(input: StopChecksInput, ports: StopCheckShellPorts): Promise<StopChecksOutcome> {
  const { outcome, open } = await decide(input, ports)
    .then((decided) => delivered(input, decided))
    .catch((cause: unknown) => crashed(input.taskId, cause, []));
  const keepFault = input.attempt === null ? null : ports.keepOpen(input.attempt, open, outcome.kind === "block" ? "held" : "went-ahead");
  const unkept = keepFault === null ? [] : [`what stays open could not be kept for status: ${keepFault}`];
  if (outcome.kind === "block") return unkept.length === 0 ? outcome : { kind: "block", message: [outcome.message, "", ...unkept].join("\n") };
  const faults: string[] = [];
  for (const name of STOP_CHECK_NAMES) {
    try {
      ports.blocks.clear(name, input.agentKey);
    } catch (error) {
      faults.push(describeCause(error));
    }
  }
  const notes = [...(faults.length === 0 ? [] : [`a block counter could not be cleared: ${faults.join("; ")}`]), ...unkept];
  if (notes.length === 0) return outcome;
  const said = notes.join("\n");
  return outcome.kind === "note"
    ? { ...outcome, message: `${outcome.message}\n${said}` }
    : { kind: "note", message: `stop checks for ${input.taskId}: ${said}`, unanswered: [] };
}

/** The note a block becomes in the Pi parent, which runs the checks only after the agent has ended. */
export const reportOnlyBlockNote = (taskId: string, blockMessage: string): string =>
  `stop checks (report-only on Pi; the agent has already ended): ${taskId}\n${blockMessage}`;

/** The operator line a report-only run prints, or null when there is nothing to say. */
export const stopChecksReportLine = (taskId: string, outcome: StopChecksOutcome): string | null =>
  match(outcome)
    .with({ kind: "skip" }, () => null)
    .with({ kind: "passed" }, () => `stop checks: every acceptance, affected-test, Task mutation, Task owner and lint check that ran for ${taskId} passes`)
    .with({ kind: "note" }, { kind: "block" }, ({ message }) => message)
    .exhaustive();
