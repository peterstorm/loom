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
 * - verdicts come from `judgeStopCheck` and `judgeAffectedRun`, and the one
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
 * evidence.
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
  judgeAffectedRun,
  mapSomeChecks,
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
import { TASK_RECORD_CHECK_OFF, type TaskRecordStopVerdict, type TaskRecordUnavailable } from "../../core/task-record";
import { changedFilesAtStop, NO_CHANGED_FILES } from "../../core/changed-files";
import { NO_ATTEMPT_TREE, type AttemptTree } from "../../core/attempt-tree";
import { NO_TEST_SUPPORT_REACH } from "../../core/test-support-reach";
import { sha256Bytes } from "../../core/digest";
import type { LedgerObservation } from "../../core/red-then-green-types";
import { parseJunitTestcasesUnder } from "../../core/report-run-root";
import { renderChangedFileLintBlock, type ChangedFileLint } from "../../core/changed-file-lint";
import type { FrozenVerificationManifest } from "../../core/verification-manifest";
import type { Task, TaskGraph } from "../../types";
import type { CompletionCheckRunnerResult } from "../../orchestration/completion-check-runner";
import type { AttemptRepositoryRoot } from "../../attempt-workspace";
import type { Evidence } from "../../machine/types";
import { failure, success, type DomainResult } from "../../core/orchestration-contract/identity";
import { describeCause } from "../../utils/describe-cause";
import { ACCEPTANCE_STOP_CHECK_MAX_BLOCKS, NO_BLOCKS_ISSUED, type StopCheckShellPorts } from "./acceptance-stop-check";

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
  | Readonly<{ kind: "failing"; part: (blocksRemaining: number) => string }>
  | Readonly<{ kind: "note"; note: string }>;

/** A check the plan turned on, with its runner. Everything else has already settled into a result. */
type Arm<Plan> = Readonly<{ kind: "runnable"; plan: Plan }> | CheckResult;

type OnAcceptance = Extract<AcceptancePlan, { kind: "on" }>;
type OnAffected = Extract<AffectedPlan, { kind: "on" }>;

const IDLE: CheckResult = Object.freeze({ kind: "idle" });
const tail = (text: string): string => text.length <= OUTPUT_TAIL_CHARS ? text : `…${text.slice(-OUTPUT_TAIL_CHARS)}`;
const runnerOutput = (run: Extract<CompletionCheckRunnerResult, { ok: true }>): string =>
  tail([run.value.diagnostics.stdoutTail, run.value.diagnostics.stderrTail].filter((part) => part.trim() !== "").join("\n"));

const acceptanceNote = (taskId: string, why: string): CheckResult => Object.freeze({
  kind: "note",
  note: `acceptance stop check for ${taskId} did not decide (${why}); the stop proceeds and the Wave Gate judges`,
});

const affectedNoteText = (taskId: string, kind: AffectedStopCheckNoteKind, detail: string | null = null): string =>
  `affected stop check for ${taskId}: ${AFFECTED_NOTE_TEXT[kind]}${detail === null ? "" : ` (${detail})`}; the stop proceeds`;

const affectedNote = (taskId: string, kind: AffectedStopCheckNoteKind, detail: string | null = null): CheckResult =>
  Object.freeze({ kind: "note", note: affectedNoteText(taskId, kind, detail) });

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
const recordArmResult = <Cause>(
  verdict: TaskRecordStopVerdict<Cause>,
  render: (cause: Cause, command: string, blocksRemaining: number) => string,
): CheckResult =>
  match(verdict)
    .returnType<CheckResult>()
    .with({ kind: "idle" }, () => IDLE)
    .with({ kind: "passed" }, () => Object.freeze({ kind: "passed", note: null }))
    .with({ kind: "note" }, ({ note }) => Object.freeze({ kind: "note", note }))
    .with({ kind: "failing" }, ({ cause, command }) =>
      Object.freeze({ kind: "failing", part: (remaining: number) => render(cause, command, remaining) }))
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
  Object.freeze({ kind: "note", note: `lint stop check for ${taskId} did not decide (${why}); the stop proceeds and the settlement judges` });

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
      : Object.freeze({ kind: "failing", part: (remaining: number) => renderChangedFileLintBlock(value, remaining) });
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

async function runAcceptance(taskId: string, plan: OnAcceptance, root: AttemptRepositoryRoot, ports: StopCheckShellPorts): Promise<CheckResult> {
  const note = (why: string): CheckResult => acceptanceNote(taskId, why);
  const run = await ports.runCheck(plan.command, root);
  if (!run.ok) return note(`the runner did not complete: ${run.error.message}`);
  const outcome = run.value.checkResult.outcome;
  if (outcome.kind === "spawn-failed") return note(`the runner could not start: ${outcome.message}`);
  // A report a killed runner left behind is partial: its absent testcases say nothing about the agent.
  if (outcome.timedOut) return note("the runner timed out");
  if (outcome.signal !== null) return note(`the runner was killed by ${outcome.signal}`);
  if (outcome.report.kind !== "produced") return note(`the runner produced no report (${outcome.report.kind})`);
  const read = readBack(ports, root, outcome.report);
  if (!read.ok) return note(read.reason);
  const verdict = judgeStopCheck(plan.check, outcome.report.digest, parseJunitTestcasesUnder(read.bytes, root));
  if (verdict.kind === "passed") return Object.freeze({ kind: "passed", note: null });
  if (verdict.kind === "unobservable") return note(verdict.reason);
  const output = runnerOutput(run);
  return Object.freeze({ kind: "failing", part: (remaining) => renderStopCheckBlock(verdict.testcases, output, remaining) });
}

/** What the affected judge and renderer read from the TaskGraph for one Task. */
type AffectedContext = Readonly<{ declared: readonly string[]; expectation: AcceptanceExpectation }>;

async function runAffected(
  taskId: string,
  plan: OnAffected,
  { declared, expectation }: AffectedContext,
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
  if (outcome.report.kind !== "produced") return note("no-readable-report", outcome.report.kind);
  const read = readBack(ports, root, outcome.report);
  if (!read.ok) return note("no-readable-report", read.reason);
  const verdict = judgeAffectedRun(parseJunitTestcasesUnder(read.bytes, root), expectation);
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
    case "failing": {
      const output = runnerOutput(run);
      const attribution = Object.freeze({ declared: [...declared, ...affectedRunnerFiles(plan.command.cwd, plan.selections)], repositoryRoot: root });
      return Object.freeze({ kind: "failing", part: (remaining) => renderAffectedBlock(verdict.testcases, verdict.excused, attribution, output, remaining) });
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
  return Object.freeze({ kind: "note", note: `stop checks for ${taskId}: ${admission.note}` });
}

const notesOf = (results: Results): readonly string[] =>
  STOP_CHECK_NAMES.flatMap((name) => {
    const result = results[name];
    return result.kind === "note" ? [result.note] : result.kind === "passed" && result.note !== null ? [result.note] : [];
  });

/** The stop the results belong to: whose Task it is, and whose counters a block writes. */
type Stopper = Pick<StopChecksInput, "taskId" | "agentKey">;

/** Each blocking check's part of the message, rendered with the blocks its counter leaves: the same checks the block names. */
const blockParts = (blocking: BlockingChecks<EveryCheck<Failing>>): StopChecksBlockParts =>
  mapSomeChecks<EveryCheck<Blocking<Failing>>, string>(blocking, (name, { failure, blocks }) => failure.part(CAPS[name] - blocks));

/** Settle the results into one outcome, writing only the counters the decision names. */
function settle({ taskId, agentKey }: Stopper, results: Results, issued: Issued, ports: StopCheckShellPorts, extraNotes: readonly string[]): StopChecksOutcome {
  const decision = stopCheckBlockDecision<EveryCheck<Failing>>(issued, {
    acceptance: failingOf(results.acceptance),
    affected: failingOf(results.affected),
    mutation: failingOf(results.mutation),
    owner: failingOf(results.owner),
    lint: failingOf(results.lint),
  }, CAPS);
  const notes = [...notesOf(results), ...decision.notes.map((note) => `stop checks for ${taskId}: ${note}`), ...extraNotes];
  if (decision.outcome === "proceed") {
    if (notes.length > 0) return Object.freeze({ kind: "note", message: notes.join("\n") });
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

async function decide(input: StopChecksInput, ports: StopCheckShellPorts): Promise<StopChecksOutcome> {
  const { taskId } = input;
  const graph = input.loadGraph();
  const resolvedRoot = ports.attemptRoot(input.stateFilePath, taskId);
  const { observation, plan } = observedPlan(input, graph, resolvedRoot, ports);
  if (plan.kind === "unknown-task") return Object.freeze({ kind: "skip" });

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
  const ran = await runAdmitted(input, { acceptance, affected }, Object.freeze({ graph, wave: plan.wave }), root, ports);
  // Released on every path, and its fault named on every path: a crash under the lock still reports it.
  const releaseFault = lock.release();
  const lockNotes = releaseFault === null ? [] : [`stop checks for ${taskId}: ${releaseFault}`];
  const crashed = (cause: unknown): StopChecksOutcome =>
    Object.freeze({ kind: "note", message: [crashNote(taskId, cause), ...lockNotes].join("\n") });
  try {
    if (ran.ok) return settle(input, { ...ran.results, ...unlocked }, issued, ports, lockNotes);
    // The checks that need no lock already decided; a runner's crash does not discard them.
    return settle(input, { acceptance: IDLE, affected: IDLE, ...unlocked }, issued, ports, [crashNote(taskId, ran.cause), ...lockNotes]);
  } catch (cause) {
    return crashed(cause);
  }
}

/** The runner checks' results under the held lock, or the fault that stopped them: a throw never skips the release. */
type Ran = Readonly<{ ok: true; results: Pick<Results, "acceptance" | "affected"> }> | Readonly<{ ok: false; cause: unknown }>;

/** The TaskGraph a known Task's stop was planned from, and that Task's Wave. */
type PlannedTask = Readonly<{ graph: TaskGraph; wave: number }>;

/** Run each admitted check in order, acceptance then affected; an arm that is not runnable is already its result. */
async function runAdmitted(
  input: StopChecksInput,
  arms: Readonly<{ acceptance: Arm<OnAcceptance>; affected: Arm<OnAffected> }>,
  planned: PlannedTask,
  root: AttemptRepositoryRoot,
  ports: StopCheckShellPorts,
): Promise<Ran> {
  const { acceptance, affected } = arms;
  try {
    const acceptanceResult = isRunnable(acceptance) ? await runAcceptance(input.taskId, acceptance.plan, root, ports) : acceptance;
    const affectedResult = isRunnable(affected) ? await runAffectedWithinBudget(input, affected.plan, planned, root, ports) : affected;
    return Object.freeze({ ok: true, results: Object.freeze({ acceptance: acceptanceResult, affected: affectedResult }) });
  } catch (cause) {
    return Object.freeze({ ok: false, cause });
  }
}

const crashNote = (taskId: string, cause: unknown): string => `stop checks for ${taskId} crashed and did not decide: ${describeCause(cause)}`;

/** A non-runnable arm is already its result; a runnable one that never ran contributes nothing. */
const resultOf = <Plan>(arm: Arm<Plan>): CheckResult => isRunnable(arm) ? IDLE : arm;

/** The affected runner launches only when the time left before the deadline holds its whole timeout. */
async function runAffectedWithinBudget(
  input: StopChecksInput,
  plan: OnAffected,
  { graph, wave }: PlannedTask,
  root: AttemptRepositoryRoot,
  ports: StopCheckShellPorts,
): Promise<CheckResult> {
  const deadline = input.hookStartedAtMs + STOP_HOOK_BUDGET_MS - SETTLEMENT_RESERVE_MS;
  const left = deadline - ports.now();
  if (left < plan.command.timeoutMs) {
    return affectedNote(input.taskId, "budget-exhausted", `${Math.max(left, 0)} ms left, the runner needs ${plan.command.timeoutMs} ms`);
  }
  const context: AffectedContext = Object.freeze({
    declared: graph.tasks.find(({ id }) => id === input.taskId)?.file_list ?? [],
    expectation: graphAcceptanceExpectation(graph, wave),
  });
  return runAffected(input.taskId, plan, context, root, ports);
}

/**
 * Decide the stop. Total: every fault becomes a note, and a stop that
 * proceeds clears every one of the agent's block counters.
 */
export async function runStopChecks(input: StopChecksInput, ports: StopCheckShellPorts): Promise<StopChecksOutcome> {
  let outcome: StopChecksOutcome;
  try {
    outcome = await decide(input, ports);
  } catch (error) {
    outcome = { kind: "note", message: crashNote(input.taskId, error) };
  }
  if (outcome.kind === "block") return outcome;
  const faults: string[] = [];
  for (const name of STOP_CHECK_NAMES) {
    try {
      ports.blocks.clear(name, input.agentKey);
    } catch (error) {
      faults.push(describeCause(error));
    }
  }
  if (faults.length === 0) return outcome;
  const cleared = `a block counter could not be cleared: ${faults.join("; ")}`;
  return { kind: "note", message: outcome.kind === "note" ? `${outcome.message}\n${cleared}` : `stop checks for ${input.taskId}: ${cleared}` };
}

/** The operator line a report-only run prints, or null when there is nothing to say. */
export function stopChecksReportLine(taskId: string, outcome: StopChecksOutcome): string | null {
  switch (outcome.kind) {
    case "skip":
      return null;
    case "passed":
      return `stop checks: every acceptance, affected-test, Task mutation, Task owner and lint check that ran for ${taskId} passes`;
    case "note":
      return outcome.message;
    case "block":
      return `stop checks (report-only on Pi; the agent has already ended): ${taskId}\n${outcome.message}`;
  }
}
