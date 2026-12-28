/**
 * A Pi child judges its own stop and is held open by it (ADR-0216): the Pi
 * twin of what Claude Code's SubagentStop does with an agent that still runs.
 *
 * Pi asks `agent_before_settle` whenever the child's run would end. The child
 * its parent-issued write grant names is judged there, by the rules of the
 * other harness: an implementation Task by the contract stubs and the shared
 * stop shell (`runStopChecks`), a phase agent by the judgement its settlement
 * applies (`observePiPhaseEnd`) and `decideRefusedPhaseEnd`. A failure becomes
 * a message and one more turn, after which Pi asks again.
 *
 * Nothing here is evidence: the parent judges everything again once the child
 * has ended. So every doubt lets the child go: a fault, a count that cannot be
 * trusted, a run that was aborted, a signal to end. `beforeSettle` never
 * throws, because Pi reports a throw as an extension error and a launcher
 * reads that as a failed child.
 *
 * A child without an active grant that names the parent's ledger is never
 * held: the parent session, reviewers, a panel's agents, decompose.
 */

import type { AgentBeforeSettleEvent, AgentBeforeSettleEventResult } from "@earendil-works/pi-coding-agent";
import { observeTaskGraphProjectBoundary } from "../engine/src/config";
import type { ImplementationAuthorityDigest } from "../engine/src/core/implementation-completion";
import { decideRefusedPhaseEnd } from "../engine/src/core/phase-end-refusal";
import { observeChangedFileLint } from "../engine/src/handlers/helpers/changed-file-lint-observation";
import { decidePhaseResult, notReadyDiagnostic } from "../engine/src/handlers/helpers/phase-end-judgement";
import { PRODUCTION_STOP_CHECK_PORTS, type StopCheckShellPorts } from "../engine/src/handlers/subagent-stop/acceptance-stop-check";
import { selfHeldBlockCounters, type PhaseEndBlockCounter } from "../engine/src/handlers/subagent-stop/stop-block-counters";
import { epochChangedFiles, runStopChecks, type StopChecksInput } from "../engine/src/handlers/subagent-stop/stop-checks";
import { runCompletionCheck } from "../engine/src/orchestration/completion-check-runner";
import { contractStubStopNote } from "../engine/src/orchestration/contract-stub-materialization";
import { observeTaskMutation } from "../engine/src/orchestration/task-mutation-record";
import { observeTaskOwnerCheck } from "../engine/src/orchestration/task-owner-check-record";
import { StateManager } from "../engine/src/state-manager";
import { describeCause } from "../engine/src/utils/describe-cause";
import { LOOM_COMMANDS } from "../engine/src/utils/loom-package-root";
import { CHILD_HOLD_MESSAGE, childStopKey, keepChildStop } from "./child-stop-record";
import type { ActiveChildWriteGrant, PiChildWriteGrants } from "./child-write-grant";
import { piEpochEvidence } from "./evidence-recorder";
import { observePiPhaseEnd } from "./subagent-result";
import { parsePiMessages, piTranscriptToolCalls, piWriteTargets } from "./transcript-adapter";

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
  // Pi waits for a running handler before it tells an extension that the session ends, so the signal itself is heard.
  onTermination: (end: () => void) => {
    for (const signal of TERMINATION_SIGNALS) process.on(signal, end);
    return () => { for (const signal of TERMINATION_SIGNALS) process.off(signal, end); };
  },
  note: (line: string): void => { process.stderr.write(`loom(pi): ${line}\n`); },
});

type ActiveGrant = Extract<ActiveChildWriteGrant, { kind: "active" }>;
type GrantedTask = NonNullable<ActiveGrant["implementationTask"]>;
type GrantedPhase = NonNullable<ActiveGrant["phaseAgent"]>;

/** A child that is judged before it ends: the key of its counts, what it was granted for, and where a Task's epoch is. */
type JudgedChild = Readonly<{ key: string }> & (
  | Readonly<{ kind: "task"; task: GrantedTask; agentId: ActiveGrant["agentId"]; ledger: NonNullable<ActiveGrant["evidenceLedger"]> }>
  | Readonly<{ kind: "phase"; ending: GrantedPhase }>
);

/** The child a grant binds this session to, or null when it is never held. */
function judgedChildOf(grant: ActiveChildWriteGrant | undefined): JudgedChild | null {
  if (grant?.kind !== "active" || grant.evidenceLedger === undefined) return null;
  const { agentId, implementationTask, phaseAgent, evidenceLedger: ledger } = grant;
  const key = childStopKey(ledger.sessionId, agentId);
  if (implementationTask !== undefined) return { kind: "task", key, task: implementationTask, agentId, ledger };
  return phaseAgent === undefined ? null : { kind: "phase", key, ending: phaseAgent };
}

/** What one judgement does with the child. `note` is for the operator. */
type Verdict = Readonly<{ kind: "hold"; message: string }> | Readonly<{ kind: "let-go"; note: string | null }>;

const letGo = (note: string | null): Verdict => Object.freeze({ kind: "let-go", note });
const hold = (message: string): Verdict => Object.freeze({ kind: "hold", message });

function taskGraphAt(path: string): StateManager {
  const graph = StateManager.fromPath(path);
  if (graph === null) throw new Error(`the TaskGraph ${path} is gone`);
  return graph;
}

/** The stop of an implementation child, in the order of Claude Code's: contract stubs first, so the checks see them. */
async function judgeTask(
  { key, task: { taskId, taskGraphPath }, agentId, ledger }: Extract<JudgedChild, { kind: "task" }>,
  attempt: ImplementationAuthorityDigest | null,
  shell: StopCheckShellPorts,
  ports: PiChildHoldPorts,
): Promise<Verdict> {
  const hookStartedAtMs = shell.now();
  const graph = taskGraphAt(taskGraphPath);
  const stubNote = await contractStubStopNote(graph, taskId);
  if (stubNote !== null) ports.note(stubNote);
  const outcome = await runStopChecks({
    loadGraph: () => graph.load(),
    stateFilePath: graph.getPath(),
    taskId,
    attempt,
    agentKey: key,
    changedFiles: epochChangedFiles(piEpochEvidence(ledger.sessionId, agentId, ledger.agentType), shell),
    taskMutation: ports.taskMutation,
    taskOwnerCheck: ports.taskOwnerCheck,
    lint: ports.lint,
    hookStartedAtMs,
  }, shell);
  return outcome.kind === "block" ? hold(outcome.message) : letGo(outcome.kind === "note" ? outcome.message : null);
}

/** The end of a phase child's phase, over the artifacts its own session wrote. */
function judgePhase(
  { key, ending: { phase, agent, taskGraphPath } }: Extract<JudgedChild, { kind: "phase" }>,
  messages: readonly unknown[],
  blocks: PhaseEndBlockCounter,
): Verdict {
  const graph = taskGraphAt(taskGraphPath);
  const { root } = observeTaskGraphProjectBoundary(graph.getPath());
  const parsed = parsePiMessages(messages);
  if (!parsed.ok) return letGo(`the end of ${phase} was not judged: ${parsed.errors.join("; ")}`);
  const written = piWriteTargets(piTranscriptToolCalls(parsed.value, root));
  const end = observePiPhaseEnd(graph.load(), { completedPhase: phase, phaseArtifactBaseDir: root }, written);
  const result = end === null ? null : decidePhaseResult(end.transition.resolution);
  if (result?.kind !== "refuse-artifact") return letGo(null);
  const decision = decideRefusedPhaseEnd(notReadyDiagnostic(agent, result.reason), blocks.issued(key));
  if (decision.kind === "settle") return letGo(`${agent} is not held open over its artifact: ${decision.why}`);
  blocks.record(key, decision.blocks);
  return hold(decision.message);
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
    return ended.signal.aborted ? letGo("this child was told to end while it was checked") : verdict;
  } finally {
    stopListening();
  }
}

type SessionIdentity =Readonly<{ sessionManager: Readonly<{ getSessionId: () => string | undefined }> }>;
type SessionContext = SessionIdentity & Readonly<{ sessionManager: Readonly<{ getEntries: () => readonly Readonly<{ type: string }>[] }> }>;

/** The messages of the child's own session, as its parent reads them from the event stream. */
const sessionMessages = (ctx: SessionContext): readonly unknown[] =>
  ctx.sessionManager.getEntries().flatMap((entry) => entry.type === "message" && "message" in entry ? [entry.message] : []);

/** The boundary result that gives the child one more turn, `message` in front of it. */
const oneMoreTurn = (event: AgentBeforeSettleEvent, message: string): AgentBeforeSettleEventResult => ({
  entries: [...event.entries, { type: "custom_message", customType: CHILD_HOLD_MESSAGE, content: `${message}\n\n${FINAL_REPORT_REQUEST}`, display: true }],
  continue: true,
});

export type PiChildHold = Readonly<{
  /** Remember the attempt the child was started for (`before_agent_start`, once its grant is activated). */
  observeAgentStart: (ctx: SessionIdentity) => void;
  /** Judge the child and hold it (`agent_before_settle`), or undefined to let it end. Never throws. */
  beforeSettle: (event: AgentBeforeSettleEvent, ctx: SessionContext) => Promise<AgentBeforeSettleEventResult | undefined>;
}>;

/** The holds of this process over the children its grants name. */
export function createPiChildHold(grants: PiChildWriteGrants, ports: PiChildHoldPorts = PRODUCTION_CHILD_HOLD_PORTS): PiChildHold {
  const counters = selfHeldBlockCounters();
  const attempts = new Map<string, ImplementationAuthorityDigest | null>();
  const holds = new Map<string, number>();
  const childOf = (ctx: SessionIdentity): JudgedChild | null => judgedChildOf(grants.active.get(ctx.sessionManager.getSessionId() ?? ""));

  const judge = (child: JudgedChild, ctx: SessionContext): Promise<Verdict> => unlessToldToEnd(ports, async (signal) =>
    child.kind === "task"
      ? judgeTask(child, attempts.get(child.key) ?? null, { ...ports.stopChecks(signal), blocks: counters.checks }, ports)
      : judgePhase(child, sessionMessages(ctx), counters.phaseEnd));

  /** Leave the parent word that the child checked itself, and how often it was held. */
  const leaveWord = ({ key }: JudgedChild, verdict: Verdict): void => {
    const held = (holds.get(key) ?? 0) + (verdict.kind === "hold" ? 1 : 0);
    holds.set(key, held);
    const unkept = keepChildStop(key, held);
    if (unkept !== null) ports.note(`the parent will not learn that this child checked itself: ${unkept}`);
  };

  return Object.freeze({
    observeAgentStart: (ctx) => {
      const child = childOf(ctx);
      if (child?.kind !== "task" || attempts.has(child.key)) return;
      const { taskId, taskGraphPath } = child.task;
      try {
        const task = taskGraphAt(taskGraphPath).load().tasks.find(({ id }) => id === taskId);
        attempts.set(child.key, task?.active_implementation_attempt?.authorityDigest ?? null);
      } catch (cause) {
        ports.note(`what the stops of ${taskId} leave open will not be kept, its attempt cannot be read: ${describeCause(cause)}`);
      }
    },
    beforeSettle: async (event, ctx) => {
      // An aborted or failed run is not a finished one, and a run another extension continues is not at its end.
      if (event.outcome !== "completed" || event.continue) return undefined;
      try {
        const child = childOf(ctx);
        if (child === null) return undefined;
        const verdict = await judge(child, ctx);
        leaveWord(child, verdict);
        if (verdict.kind === "hold") return oneMoreTurn(event, verdict.message);
        if (verdict.note !== null) ports.note(verdict.note);
      } catch (cause) {
        ports.note(`this child could not be checked before it ended, so its parent alone judges it: ${describeCause(cause)}`);
      }
      return undefined;
    },
  });
}
