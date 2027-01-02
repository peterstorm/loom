/**
 * A Pi child judges its own stop and is held open by it (ADR-0216): the Pi
 * twin of what Claude Code's SubagentStop does with an agent that still runs.
 *
 * Pi asks `agent_before_settle` whenever the child's run would end. The child
 * its parent-issued write grant names is judged there, by the rules of the
 * other harness: an implementation Task by the contract stubs and the shared
 * stop shell (`runStopChecks`), a phase agent by the judgement its settlement
 * applies (`observePiPhaseEnd`) and `holdPhaseEnd`. A failure becomes
 * a message and one more turn, after which Pi asks again. For a child on
 * `claude` the process that judges its calls asks instead (`cli-child-session.ts`).
 *
 * Nothing here is completion evidence (the Wave Gate still judges every Task):
 * for an implementation child whose checks decided cleanly on an unchanged
 * workspace, manifest, and ledger, this module attaches an HMAC-signed receipt
 * so the parent can verify and skip re-running the stop checks (loom#624);
 * otherwise the parent re-runs every check from scratch. So every doubt lets
 * the child go: a fault, a count that cannot be trusted, a signal to end.
 * `beforeSettle` never throws, because Pi reports a throw as an extension error
 * and a launcher reads that as a failed child. How each judgement ended is
 * left for the parent (`child-stop-record.ts`).
 *
 * A child is held only when its active grant names the parent's ledger and
 * either an implementation Task or a phase its agent ends. The parent session,
 * reviewers and decompose have no grant; a panel agent's grant names neither.
 */

import type { AgentBeforeSettleEvent, AgentBeforeSettleEventResult } from "@earendil-works/pi-coding-agent";
import { match } from "ts-pattern";
import type { AttemptRepositoryRoot } from "../engine/src/attempt-workspace";
import { observeTaskGraphProjectBoundary } from "../engine/src/config";
import type { ImplementationAuthorityDigest } from "../engine/src/core/implementation-completion";
import { NO_HOLDS, oneMoreHold, type HoldCount } from "../engine/src/core/open-stop-checks";
import type { LedgerObservation } from "../engine/src/core/red-then-green-types";
import { observeChangedFileLint } from "../engine/src/handlers/helpers/changed-file-lint-observation";
import { decidePhaseResult, notReadyDiagnostic } from "../engine/src/handlers/helpers/phase-end-judgement";
import { PRODUCTION_STOP_CHECK_PORTS, type StopCheckShellPorts } from "../engine/src/handlers/subagent-stop/acceptance-stop-check";
import { holdPhaseEnd } from "../engine/src/handlers/subagent-stop/phase-end-hold";
import { selfHeldBlockCounters, type PhaseEndBlockCounter } from "../engine/src/handlers/subagent-stop/stop-block-counters";
import { epochChangedFiles, runStopChecks, stopChecksReportLine, type StopChecksInput } from "../engine/src/handlers/subagent-stop/stop-checks";
import { runCompletionCheck } from "../engine/src/orchestration/completion-check-runner";
import { contractStubStopNote } from "../engine/src/orchestration/contract-stub-materialization";
import { observeTaskMutation } from "../engine/src/orchestration/task-mutation-record";
import { observeTaskOwnerCheck } from "../engine/src/orchestration/task-owner-check-record";
import { StateManager } from "../engine/src/state-manager";
import { describeCause } from "../engine/src/utils/describe-cause";
import { LOOM_COMMANDS } from "../engine/src/utils/loom-package-root";
import {
  observeWorkspaceDigest,
  type WorkspaceDigestObservation,
  type WorkspaceDigestOptions,
  type WorkspaceDigestResult,
} from "../engine/src/utils/workspace-digest";
import {
  CHILD_HOLD_MESSAGE,
  childStopKey,
  keepChildStop,
  observeChildStopReceiptExpectation,
  signChildStopReceipt,
  type ChildStopCheckReceipt,
  type ChildStopKey,
  type ChildStopReceiptExpectation,
  type KeptChildStop,
} from "./child-stop-record";
import { childSessionKey, type ActiveChildWriteGrant, type GrantedWork, type PiChildWriteGrants } from "./child-write-grant";
import { piEpochEvidence } from "./evidence-recorder";
import { observePiPhaseEnd } from "./subagent-result";
import { parsePiMessages, piTranscriptToolCalls, piWriteTargets } from "./transcript-adapter";
import type { StopReceiptKey } from "./write-grant";

/** What a held child is told after the check's own text: a launcher hands on its last message alone. */
export const FINAL_REPORT_REQUEST =
  "Loom checked your work because you were about to end; no user wrote this. When it is fixed, end with your complete final " +
  "report again, over the whole of your work and not only this repair: whoever started you reads only your last message.";

/** What the judgement of a child reaches outside this process. */
export type PiChildHoldPorts = Readonly<{
  /** The stop shell's ports; a check they started ends when `signal` aborts. The counters are this module's own. */
  stopChecks: (signal: AbortSignal) => Omit<StopCheckShellPorts, "blocks">;
  taskMutation: StopChecksInput["taskMutation"];
  taskOwnerCheck: StopChecksInput["taskOwnerCheck"];
  lint: StopChecksInput["lint"];
  /** Observe the workspace digest before and after an implementation stop check to mint a verifiable receipt (loom#624). */
  observeWorkspaceDigest?: (startPath: string, options?: WorkspaceDigestOptions) => WorkspaceDigestResult<WorkspaceDigestObservation>;
  /** Read the child's parent-ledger epoch; defaults to `piEpochEvidence` when omitted. */
  readEpoch?: typeof piEpochEvidence;
  /** Call `end` when this process is told to end; the answer stops listening. */
  onTermination: (end: () => void) => () => void;
  note: (line: string) => void;
}>;

const TERMINATION_SIGNALS = ["SIGTERM", "SIGHUP"] as const;

export const PRODUCTION_CHILD_HOLD_PORTS: PiChildHoldPorts = Object.freeze({
  stopChecks: (signal: AbortSignal): Omit<StopCheckShellPorts, "blocks"> => ({
    ...PRODUCTION_STOP_CHECK_PORTS,
    runCheck: (check, root) => runCompletionCheck(check, root, { signal }),
  }),
  taskMutation: observeTaskMutation(LOOM_COMMANDS),
  taskOwnerCheck: observeTaskOwnerCheck(LOOM_COMMANDS),
  lint: observeChangedFileLint,
  observeWorkspaceDigest,
  readEpoch: piEpochEvidence,
  // Pi waits for a running handler before it tells an extension that the session ends, so the signal itself is heard.
  onTermination: (end: () => void) => {
    for (const signal of TERMINATION_SIGNALS) process.on(signal, end);
    return () => { for (const signal of TERMINATION_SIGNALS) process.off(signal, end); };
  },
  note: (line: string): void => { process.stderr.write(`loom(pi): ${line}\n`); },
});

type ActiveGrant = Extract<ActiveChildWriteGrant, { kind: "active" }>;

/** A child that is judged before it ends: the key of its counts, what it was granted for, and where a Task's epoch is. */
type JudgedChild = Readonly<{
  key: ChildStopKey;
  agentId: ActiveGrant["agentId"];
  ledger: NonNullable<ActiveGrant["evidenceLedger"]>;
  work: Exclude<GrantedWork, { kind: "none" }>;
  stopReceiptKey?: StopReceiptKey;
}>;

/** The child a grant binds this session to, or null when it is never held. */
function judgedChildOf(grant: ActiveChildWriteGrant | undefined): JudgedChild | null {
  if (grant?.kind !== "active" || grant.evidenceLedger === undefined || grant.work.kind === "none") return null;
  const { agentId, work, evidenceLedger: ledger, stopReceiptKey } = grant;
  return { key: childStopKey(ledger.sessionId, agentId), agentId, ledger, work, stopReceiptKey };
}

/** How one judgement ended. Only `hold` keeps the child; each other says why it lets go, and `note` is for the operator. */
type Verdict =
  | Readonly<{ kind: "hold"; message: string }>
  | Readonly<{ kind: "judged"; note: string | null; receipt?: ChildStopCheckReceipt }>
  | Readonly<{ kind: "undecided"; reason: string; note: string | null }>
  | Readonly<{ kind: "faulted"; reason: string }>;

const hold = (message: string): Verdict => ({ kind: "hold", message });
const judged = (note: string | null, receipt?: ChildStopCheckReceipt): Verdict =>
  receipt === undefined ? { kind: "judged", note } : { kind: "judged", note, receipt };
/** Undecided for a reason the operator is told as `note` puts it. */
const undecided = (reason: string, note: string | null = reason): Verdict => ({ kind: "undecided", reason, note });

const TOLD_TO_END = "this child was told to end while it was checked";

function taskGraphAt(path: string): StateManager {
  const graph = StateManager.fromPath(path);
  if (graph === null) throw new Error(`the TaskGraph ${path} is gone`);
  return graph;
}

/** Pre-check receipt snapshot carrying all proven preconditions so post-check minting needs no re-checks. */
type ReceiptSnapshot = Readonly<{
  key: StopReceiptKey;
  root: AttemptRepositoryRoot;
  expectation: ChildStopReceiptExpectation;
  observeDigest: NonNullable<PiChildHoldPorts["observeWorkspaceDigest"]>;
}>;

/**
 * Capture the pre-check workspace, manifest, and ledger digests when the child
 * is eligible to mint a signed stop-check receipt. Any fault notes why the
 * receipt will be omitted so `runStopChecks` proceeds normally and the parent
 * re-runs fail-closed.
 */
function observeReceiptSnapshot(
  key: StopReceiptKey,
  graph: StateManager,
  taskId: string,
  attempt: ImplementationAuthorityDigest,
  ledger: LedgerObservation,
  shell: Pick<StopCheckShellPorts, "attemptRoot">,
  observeDigest: NonNullable<PiChildHoldPorts["observeWorkspaceDigest"]>,
  note: PiChildHoldPorts["note"],
): ReceiptSnapshot | null {
  const resolvedRoot = shell.attemptRoot(graph.getPath(), taskId);
  if (!resolvedRoot.ok) {
    note(`child stop receipt for ${taskId} omitted before checks: ${resolvedRoot.reason}`);
    return null;
  }
  const observed = observeChildStopReceiptExpectation({
    taskId,
    attempt,
    loadGraph: () => graph.load(),
    codeRoot: resolvedRoot.root,
    ledger,
    observeDigest,
  });
  if (!observed.ok) {
    note(`child stop receipt for ${taskId} omitted before checks: ${observed.error}`);
    return null;
  }
  return Object.freeze({ key, root: resolvedRoot.root, expectation: observed.value, observeDigest });
}

/**
 * Mint a signed stop-check receipt only when the workspace, frozen manifest,
 * and child ledger epoch stayed bit-for-bit identical across `runStopChecks`.
 */
function mintVerifiedReceipt(
  child: JudgedChild,
  graph: StateManager,
  before: ReceiptSnapshot,
  reportLine: string | null,
  readEpoch: typeof piEpochEvidence,
  note: PiChildHoldPorts["note"],
): ChildStopCheckReceipt | undefined {
  const { taskId, attempt } = before.expectation;
  const after = observeChildStopReceiptExpectation({
    taskId,
    attempt,
    loadGraph: () => graph.load(),
    codeRoot: before.root,
    ledger: readEpoch(child.ledger.sessionId, child.agentId, child.ledger.agentType),
    observeDigest: before.observeDigest,
  });
  if (!after.ok) {
    note(`child stop receipt for ${taskId} omitted after checks: ${after.error}`);
    return undefined;
  }
  const drift =
    after.value.manifestDigest !== before.expectation.manifestDigest ? "verification manifest changed during stop check"
    : after.value.ledgerDigest !== before.expectation.ledgerDigest ? "child ledger changed during stop check"
    : after.value.workspaceDigest !== before.expectation.workspaceDigest ? "workspace digest drifted during stop check"
    : null;
  if (drift !== null) {
    note(`child stop receipt for ${taskId} omitted: ${drift}`);
    return undefined;
  }
  return signChildStopReceipt(before.key, { ...before.expectation, reportLine });
}

/** The stop of an implementation child, in the order of Claude Code's: contract stubs first, so the checks see them. */
async function judgeTask(
  child: JudgedChild,
  { taskId, taskGraphPath }: Extract<GrantedWork, { kind: "task" }>,
  attempt: ImplementationAuthorityDigest | null,
  shell: StopCheckShellPorts,
  ports: PiChildHoldPorts,
  signal: AbortSignal,
): Promise<Verdict> {
  const { key, agentId, ledger, stopReceiptKey } = child;
  const hookStartedAtMs = shell.now();
  const graph = taskGraphAt(taskGraphPath);
  const stubNote = await contractStubStopNote(graph, taskId);
  if (stubNote !== null) ports.note(stubNote);
  const readEpoch = ports.readEpoch ?? piEpochEvidence;
  const epoch = readEpoch(ledger.sessionId, agentId, ledger.agentType);
  const before = stopReceiptKey !== undefined && attempt !== null && ports.observeWorkspaceDigest !== undefined
    ? observeReceiptSnapshot(stopReceiptKey, graph, taskId, attempt, epoch, shell, ports.observeWorkspaceDigest, ports.note)
    : null;
  const outcome = await runStopChecks({
    loadGraph: () => graph.load(),
    stateFilePath: graph.getPath(),
    taskId,
    attempt,
    agentKey: key,
    changedFiles: epochChangedFiles(epoch, shell),
    taskMutation: ports.taskMutation,
    taskOwnerCheck: ports.taskOwnerCheck,
    lint: ports.lint,
    hookStartedAtMs,
    undelivered: async () => signal.aborted ? TOLD_TO_END : null,
  }, shell);
  const receiptFor = (): ChildStopCheckReceipt | undefined =>
    before !== null && !signal.aborted
      ? mintVerifiedReceipt(child, graph, before, stopChecksReportLine(taskId, outcome), readEpoch, ports.note)
      : undefined;
  return match(outcome)
    .with({ kind: "block" }, ({ message }) => hold(message))
    .with({ kind: "note" }, ({ message, unanswered }) =>
      unanswered.length === 0 ? judged(message, receiptFor()) : undecided(unanswered.join("; "), message))
    .with({ kind: "skip" }, { kind: "passed" }, () => judged(null, receiptFor()))
    .exhaustive();
}

/** The end of a phase child's phase, over the artifacts its own session wrote. */
function judgePhase(
  key: ChildStopKey,
  { phase, agent, taskGraphPath }: Extract<GrantedWork, { kind: "phase" }>,
  messages: readonly unknown[],
  blocks: PhaseEndBlockCounter,
): Verdict {
  const graph = taskGraphAt(taskGraphPath);
  const { root } = observeTaskGraphProjectBoundary(graph.getPath());
  const parsed = parsePiMessages(messages);
  if (!parsed.ok) return undecided(`the end of ${phase} was not judged: ${parsed.errors.join("; ")}`);
  const written = piWriteTargets(piTranscriptToolCalls(parsed.value, root));
  const end = observePiPhaseEnd(graph.load(), { completedPhase: phase, phaseArtifactBaseDir: root }, written);
  if (end === null) return undecided(`${phase} is not the current phase`, null);
  return match(decidePhaseResult(end.transition.resolution))
    .with({ kind: "advance" }, { kind: "note" }, () => judged(null))
    // Nothing the agent wrote can be repaired, so its parent refuses it.
    .with({ kind: "refuse" }, ({ reason }) => undecided(notReadyDiagnostic(agent, reason), null))
    .with({ kind: "refuse-artifact" }, ({ reason }) => {
      const held = holdPhaseEnd(key, notReadyDiagnostic(agent, reason), blocks);
      return held.kind === "hold" ? hold(held.message) : undecided(`${agent} is not held open over its artifact: ${held.why}`);
    })
    .exhaustive();
}

/** The verdict of `judge`; a child that was told to end meanwhile is let go, whatever the verdict. */
async function unlessToldToEnd(
  { onTermination }: Pick<PiChildHoldPorts, "onTermination">,
  judge: (signal: AbortSignal) => Promise<Verdict>,
): Promise<Verdict> {
  const ended = new AbortController();
  const stopListening = onTermination(() => ended.abort());
  try {
    const verdict = await judge(ended.signal);
    return ended.signal.aborted ? undecided(TOLD_TO_END) : verdict;
  } catch (cause) {
    return { kind: "faulted", reason: describeCause(cause) };
  } finally {
    stopListening();
  }
}

/** The word a verdict leaves for the parent. `holds` counts this one too. */
const wordOf = (verdict: Verdict, holds: HoldCount): KeptChildStop =>
  match(verdict)
    .returnType<KeptChildStop>()
    .with({ kind: "hold" }, () => ({ kind: "held", holds }))
    .with({ kind: "judged" }, ({ receipt }) => receipt === undefined ? { kind: "judged", holds } : { kind: "judged", holds, receipt })
    .with({ kind: "undecided" }, { kind: "faulted" }, ({ kind, reason }) => ({ kind, holds, reason }))
    .exhaustive();

/** What the operator is told of a child that is let go, or null. */
const noteOf = (verdict: Exclude<Verdict, { kind: "hold" }>): string | null =>
  verdict.kind === "faulted"
    ? `this child could not be checked before it ended, so its parent alone judges it: ${verdict.reason}`
    : verdict.note;

type SessionIdentity = Readonly<{ sessionManager: Readonly<{ getSessionId: () => string | undefined }> }>;
type SessionContext = SessionIdentity & Readonly<{ sessionManager: Readonly<{ getEntries: () => readonly Readonly<{ type: string }>[] }> }>;

/** The messages of the child's own session, as its parent reads them from the event stream. */
const sessionMessages = (ctx: SessionContext): readonly unknown[] =>
  ctx.sessionManager.getEntries().flatMap((entry) => entry.type === "message" && "message" in entry ? [entry.message] : []);

/** The boundary result that gives the child one more turn, `message` in front of it. */
const oneMoreTurn = (event: AgentBeforeSettleEvent, message: string): AgentBeforeSettleEventResult => ({
  entries: [...event.entries, { type: "custom_message", customType: CHILD_HOLD_MESSAGE, content: `${message}\n\n${FINAL_REPORT_REQUEST}`, display: true }],
  continue: true,
});

/** The attempt a child was started for: the first reading stands, also one that failed. */
type StartingAttempt = Readonly<{ kind: "read"; attempt: ImplementationAuthorityDigest | null }> | Readonly<{ kind: "unreadable" }>;

export type PiChildHold = Readonly<{
  /** Remember the attempt the child was started for (`before_agent_start`, once its grant is activated). */
  observeAgentStart: (ctx: SessionIdentity) => void;
  /** Judge the child and hold it (`agent_before_settle`), or undefined to let it end. Never throws. */
  beforeSettle: (event: AgentBeforeSettleEvent, ctx: SessionContext) => Promise<AgentBeforeSettleEventResult | undefined>;
}>;

/** The holds of this process over the children its grants name. */
export function createPiChildHold(grants: PiChildWriteGrants, ports: PiChildHoldPorts = PRODUCTION_CHILD_HOLD_PORTS): PiChildHold {
  const counters = selfHeldBlockCounters();
  const attempts = new Map<ChildStopKey, StartingAttempt>();
  const holds = new Map<ChildStopKey, HoldCount>();
  const childOf = (ctx: SessionIdentity): JudgedChild | null => judgedChildOf(grants.active.get(childSessionKey(ctx)));

  const judge = (child: JudgedChild, ctx: SessionContext): Promise<Verdict> => unlessToldToEnd(ports, async (signal) => {
    const { key, work } = child;
    if (work.kind === "phase") return judgePhase(key, work, sessionMessages(ctx), counters.phaseEnd);
    const started = attempts.get(key);
    const attempt = started?.kind === "read" ? started.attempt : null;
    return judgeTask(child, work, attempt, { ...ports.stopChecks(signal), blocks: counters.checks }, ports, signal);
  });

  /** Leave the parent word of how this check ended, and how often the child was held. */
  const leaveWord = ({ key }: JudgedChild, verdict: Verdict): void => {
    const before = holds.get(key) ?? NO_HOLDS;
    const held = verdict.kind === "hold" ? oneMoreHold(before) : before;
    holds.set(key, held);
    const unkept = keepChildStop(key, wordOf(verdict, held));
    if (unkept !== null) ports.note(`the parent will not learn how this child's check ended: ${unkept}`);
  };

  return Object.freeze({
    observeAgentStart: (ctx) => {
      const child = childOf(ctx);
      if (child?.work.kind !== "task" || attempts.has(child.key)) return;
      const { taskId, taskGraphPath } = child.work;
      try {
        const task = taskGraphAt(taskGraphPath).load().tasks.find(({ id }) => id === taskId);
        attempts.set(child.key, { kind: "read", attempt: task?.active_implementation_attempt?.authorityDigest ?? null });
      } catch (cause) {
        attempts.set(child.key, { kind: "unreadable" });
        ports.note(`what the stops of ${taskId} leave open will not be kept, its attempt cannot be read: ${describeCause(cause)}`);
      }
    },
    beforeSettle: async (event, ctx) => {
      // An aborted or failed run is not a finished one, and a run another extension continues is not at its end.
      if (event.outcome !== "completed" || event.continue) return undefined;
      const child = childOf(ctx);
      if (child === null) return undefined;
      const verdict = await judge(child, ctx);
      leaveWord(child, verdict);
      if (verdict.kind === "hold") return oneMoreTurn(event, verdict.message);
      const note = noteOf(verdict);
      if (note !== null) ports.note(note);
      return undefined;
    },
  });
}
