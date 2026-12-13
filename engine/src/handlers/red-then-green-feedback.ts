/**
 * Shell: in-flight order feedback for one live implementation attempt
 * (ADR-0124), the one sequence both harnesses run. The order is the one the
 * attempt's Task owes: I6's red before the first implementation write, or a
 * refactor reopening's green before it (ADR-0151).
 *
 * - `guardRedThenGreenCall` (before a call): the call's pending FileWrite
 *   facts, then its attempt, then the shared decision of the order it owes;
 *   `admit`, `refuse(message)` or `stand-down(reason)`.
 * - `watchRedThenGreenCall` (before a recorded call's facts are appended):
 *   `watching`, whose `noticeAfter` names the notice the appended facts owe,
 *   `none`, or `stand-down(reason)`.
 *
 * Each harness hands in a `RedThenGreenSource`: how it names the attempt a
 * call belongs to (Claude Code from the caller's machine binding and
 * implementation sidecar, `claudeCallerRedThenGreenAttempt`; Pi from the
 * child's write grant) and the ports that read what settlement reads for it
 * (the Task in its TaskGraph, the order it owes and its files, the project
 * root, the test-evidence policy and the attempt's ledger epoch). The harness
 * file only translates the result into its own block, passthrough or note.
 *
 * Stop stays the authority, and this module is where that is enforced once:
 * every input that cannot be read, and every fault, is a `stand-down` with its
 * reason (`failingOpen`), never a throw and never a silent admit. Nothing here
 * writes the ledger, the TaskGraph or a sidecar, except that the Claude Code
 * attempt resolution may publish the caller's own sidecar through the
 * idempotent `ensureRosteredImplementationBinding`, as `block-direct-edits`
 * does before every write decision.
 */

import { match } from "ts-pattern";
import { isImplementationAgent } from "../core/agent-catalog-projections";
import {
  decideRefactorWrite,
  greenBaselineNoticeAfter,
  type GreenBaselineFeedbackContext,
} from "../core/green-baseline-feedback";
import { renderGreenBaselineNotice, renderRefactorWriteRefusal } from "../core/green-baseline-wording";
import type { PendingToolCall } from "../core/harness-tool-call";
import { redThenGreenDuty } from "../core/implementation-application";
import type { ImplementationBinding } from "../core/implementation-binding";
import type { LoomCommands } from "../core/loom-cli-command";
import { refactorScopeOfProof, type RefactorProofScope } from "../core/proof-obligations";
import type { FrozenTestFiles } from "../core/test-file-classification";
import {
  decideImplementationWrite,
  redThenGreenNoticeAfter,
  trustedRunOf,
  type RedThenGreenFeedbackContext,
} from "../core/red-then-green-feedback";
import { renderImplementationWriteRefusal, renderRedThenGreenNotice } from "../core/red-then-green-wording";
import type { PendingWrites } from "../machine/types";
import { observeTaskFiles } from "../utils/declared-deletion-observation";
import { observeResolvedTaskGraphProjectBoundary } from "../config";
import {
  snapshotImplementationAttemptSidecar,
  type ImplementationAuthorityObservation,
} from "../implementation-attempt-sidecar";
import {
  attributeEvidence,
  eventsForEpoch,
  fsSessionRegistry,
  mintsOrderFacts,
  parseCallerIdentity,
  parseSessionId,
  pendingWriteFacts,
  readActiveAgentRoles,
  unattributedReason,
  type AgentId,
  type Epoch,
  type SessionId,
  type SessionRegistry,
} from "../machine";
import type { MachineBinding } from "../machine/evidence";
import type { HarnessTool } from "../machine/harness-tool-call-types";
import type { Evidence } from "../machine/types";
import { StateManager } from "../state-manager";
import type { Task, TaskGraph } from "../types";
import { describeCause } from "../utils/describe-cause";
import { testEvidencePolicyAt } from "../utils/test-evidence-policy-at";
import { ensureRosteredImplementationBinding } from "./implementation-binding";

/** One live implementation attempt: its Task, the TaskGraph naming it, and the ledger epoch its facts are recorded under. */
export type RedThenGreenAttempt = Readonly<{
  taskGraphPath: string;
  taskId: string;
  ledger: SessionId;
  epoch: Epoch;
}>;

/** What the shell reads, as ports so tests run it over fixtures. */
export type RedThenGreenFeedbackPorts = Readonly<{
  /** The TaskGraph at a path; null when none is there. */
  loadGraph: (path: string) => TaskGraph | null;
  /** The TaskGraph's resolved project root, or why it cannot be resolved. */
  repositoryRoot: (path: string) => Readonly<{ ok: true; root: string }> | Readonly<{ ok: false; reason: string }>;
  readEpoch: (ledger: SessionId, epoch: Epoch) => readonly Evidence[];
  commands: Pick<LoomCommands, "runTests">;
}>;

/** Production ports over the real TaskGraph, project boundary and session ledger. */
export function productionRedThenGreenFeedbackPorts(
  commands: Pick<LoomCommands, "runTests">,
  ledgers: Pick<SessionRegistry, "readEvidence"> = fsSessionRegistry,
): RedThenGreenFeedbackPorts {
  return Object.freeze({
    loadGraph: (path) => StateManager.fromPath(path)?.load() ?? null,
    repositoryRoot: (path) => {
      const boundary = observeResolvedTaskGraphProjectBoundary(path);
      return boundary.ok ? { ok: true, root: boundary.value.root } : { ok: false, reason: boundary.error };
    },
    readEpoch: (ledger, epoch) => eventsForEpoch(ledgers.readEvidence(ledger), epoch),
    commands,
  });
}

// ─── The one contract ─────────────────────────────────────────────────────

/** Why the in-flight feedback could not judge a call: the call proceeds, the harness says why, and stop still judges the order the Task owes. */
export type RedThenGreenStandDown = Readonly<{ kind: "stand-down"; reason: string }>;

export const redThenGreenStandDown = (reason: string): RedThenGreenStandDown => Object.freeze({ kind: "stand-down", reason });

/** The attempt a call belongs to, none (its caller owes no I6 feedback), or why it cannot be named. */
export type RedThenGreenAttemptResolution =
  | Readonly<{ kind: "attempt"; attempt: RedThenGreenAttempt }>
  | Readonly<{ kind: "none" }>
  | RedThenGreenStandDown;

/** Nothing to judge: no attempt, no watch, no notice. One value for every `none` the shell returns. */
const NONE = Object.freeze({ kind: "none" as const });

export const NO_RED_THEN_GREEN_ATTEMPT: RedThenGreenAttemptResolution = NONE;

/** Where a harness's feedback reads a call's attempt and inputs; each is read only when the call needs it. */
export type RedThenGreenSource = Readonly<{
  attempt: () => RedThenGreenAttemptResolution;
  ports: () => RedThenGreenFeedbackPorts;
}>;

/** Before a call: admit it, refuse it with the text the Agent reads, or stand down. */
export type RedThenGreenGuardVerdict =
  | Readonly<{ kind: "admit" }>
  | Readonly<{ kind: "refuse"; message: string }>
  | RedThenGreenStandDown;

/** After a recorded call: the notice its appended facts owe the Agent, none, or a stand-down. */
export type RedThenGreenNoticeOutcome =
  | Readonly<{ kind: "notice"; text: string }>
  | Readonly<{ kind: "none" }>
  | RedThenGreenStandDown;

/** Handed the facts the recorder appended, the outcome they owe. Never throws. */
export type RedThenGreenNoticeWatch = (minted: readonly Evidence[]) => RedThenGreenNoticeOutcome;

/** Before a recorded call's facts are appended: watching it, nothing to watch, or a stand-down. */
export type RedThenGreenWatch =
  | Readonly<{ kind: "watching"; noticeAfter: RedThenGreenNoticeWatch }>
  | Readonly<{ kind: "none" }>
  | RedThenGreenStandDown;

const ADMIT = Object.freeze({ kind: "admit" as const });

/** The one fail-open rule (ADR-0124): a feedback step that throws stands down with its cause. */
function failingOpen<T>(step: () => T | RedThenGreenStandDown): T | RedThenGreenStandDown {
  try {
    return step();
  } catch (error) {
    return redThenGreenStandDown(describeCause(error));
  }
}

// ─── Reading the attempt ──────────────────────────────────────────────────

/**
 * The order an attempt's Task owes, with the frozen facts its judge reads:
 * I6 (`red-then-green-owed`) or a refactor reopening's green baseline
 * (`green-baseline-owed`, ADR-0151). A Proof owes at most one of them.
 */
export type OwedOrder =
  | Readonly<{ kind: "red-then-green-owed"; context: RedThenGreenFeedbackContext }>
  | Readonly<{ kind: "green-baseline-owed"; context: GreenBaselineFeedbackContext }>;

/**
 * The attempt's Task as settlement judges it: the order it owes, with its
 * frozen files, root and the trusted run its policy counts, or not owed. I6's
 * files are read through `observeTaskFiles`, as settlement reads them; a
 * green baseline's are its refactor scope's. A Task whose TaskGraph freezes
 * no classification, or whose Declared Deletions cannot be observed, stands
 * down here, as it is unavailable at settlement.
 */
export function observeRedThenGreenContext(
  attempt: RedThenGreenAttempt,
  ports: RedThenGreenFeedbackPorts,
): OwedOrder | Readonly<{ kind: "not-owed" }> | RedThenGreenStandDown {
  const graph = ports.loadGraph(attempt.taskGraphPath);
  if (graph === null) return redThenGreenStandDown(`no TaskGraph at ${attempt.taskGraphPath}`);
  const task = graph.tasks.find((candidate) => candidate.id === attempt.taskId);
  if (task === undefined) return redThenGreenStandDown(`${attempt.taskGraphPath} names no Task ${attempt.taskId}`);
  const duty = redThenGreenDuty(task, graph.verification_manifest);
  if (duty.kind === "classification-unfrozen") return redThenGreenStandDown(duty.reason);
  if (duty.kind === "owed") return redThenGreenOwed(attempt, ports, graph, task, duty.testFiles);
  const refactor = refactorScopeOfProof(task.proof.obligations);
  return refactor === null ? Object.freeze({ kind: "not-owed" }) : greenBaselineOwed(attempt, ports, graph, task, refactor);
}

/** The project root of the attempt's TaskGraph, or a stand-down naming why it cannot be resolved. */
function rootOf(attempt: RedThenGreenAttempt, ports: RedThenGreenFeedbackPorts): string | RedThenGreenStandDown {
  const root = ports.repositoryRoot(attempt.taskGraphPath);
  return root.ok ? root.root : redThenGreenStandDown(`the project root of ${attempt.taskGraphPath} is unavailable: ${root.reason}`);
}

/** I6's context: the Task's files classified as settlement classifies them, Declared Deletions observed (ADR-0134). */
function redThenGreenOwed(
  attempt: RedThenGreenAttempt,
  ports: RedThenGreenFeedbackPorts,
  graph: TaskGraph,
  task: Task,
  testFiles: FrozenTestFiles,
): OwedOrder | RedThenGreenStandDown {
  const root = rootOf(attempt, ports);
  if (typeof root !== "string") return root;
  const files = observeTaskFiles(root, task, testFiles);
  if (!files.ok) return redThenGreenStandDown(files.error);
  const { classification } = files;
  return Object.freeze({
    kind: "red-then-green-owed",
    context: Object.freeze({
      classification,
      repositoryRoot: root,
      trustedRun: trustedRunOf(testEvidencePolicyAt(graph.test_evidence, root, task), ports.commands.runTests, classification.testFiles),
    }),
  });
}

/** The green baseline's context: the refactor scope's own files, as settlement judges them (ADR-0151). */
function greenBaselineOwed(
  attempt: RedThenGreenAttempt,
  ports: RedThenGreenFeedbackPorts,
  graph: TaskGraph,
  task: Task,
  scope: RefactorProofScope,
): OwedOrder | RedThenGreenStandDown {
  const root = rootOf(attempt, ports);
  if (typeof root !== "string") return root;
  const files = Object.freeze({ testFiles: scope.testFiles, implementationFiles: scope.implementationFiles });
  return Object.freeze({
    kind: "green-baseline-owed",
    context: Object.freeze({
      files,
      repositoryRoot: root,
      trustedRun: trustedRunOf(testEvidencePolicyAt(graph.test_evidence, root, task), ports.commands.runTests, files.testFiles),
    }),
  });
}

type OwedAttempt = Readonly<{ kind: "owed"; order: OwedOrder; events: readonly Evidence[] }>;

/** The call's attempt, the order it owes and its epoch's facts as they stand now; none when nothing is owed. */
function observeOwed(source: RedThenGreenSource): OwedAttempt | Readonly<{ kind: "none" }> | RedThenGreenStandDown {
  const resolved = source.attempt();
  if (resolved.kind !== "attempt") return resolved;
  const ports = source.ports();
  const observed = observeRedThenGreenContext(resolved.attempt, ports);
  if (observed.kind === "not-owed") return NONE;
  if (observed.kind === "stand-down") return observed;
  return Object.freeze({ kind: "owed", order: observed, events: ports.readEpoch(resolved.attempt.ledger, resolved.attempt.epoch) });
}

/** The refusal text the order's decision gives a call's pending writes, or null when it admits them. */
function refusalOf(order: OwedOrder, events: readonly Evidence[], pending: PendingWrites): string | null {
  return match(order)
    .returnType<string | null>()
    .with({ kind: "red-then-green-owed" }, ({ context }) => {
      const decision = decideImplementationWrite(events, pending, context);
      return decision.kind === "admit" ? null : renderImplementationWriteRefusal(decision, context);
    })
    .with({ kind: "green-baseline-owed" }, ({ context }) => {
      const decision = decideRefactorWrite(events, pending, context);
      return decision.kind === "admit" ? null : renderRefactorWriteRefusal(decision, context);
    })
    .exhaustive();
}

/** The notice text the order owes a recorded call's `minted` facts, or null. */
function noticeOf(order: OwedOrder, events: readonly Evidence[], minted: readonly Evidence[]): string | null {
  return match(order)
    .returnType<string | null>()
    .with({ kind: "red-then-green-owed" }, ({ context }) => {
      const notice = redThenGreenNoticeAfter(events, minted, context);
      return notice === null ? null : renderRedThenGreenNotice(notice, context);
    })
    .with({ kind: "green-baseline-owed" }, ({ context }) => {
      const notice = greenBaselineNoticeAfter(events, minted, context);
      return notice === null ? null : renderGreenBaselineNotice(notice);
    })
    .exhaustive();
}

// ─── The two entries ──────────────────────────────────────────────────────

/**
 * Judge one call before it runs. Its pending FileWrite facts are the ones
 * the minting rule would append (`pendingWriteFacts`); a call with none is
 * admitted without reading anything else.
 */
export function guardRedThenGreenCall(call: PendingToolCall, source: RedThenGreenSource): RedThenGreenGuardVerdict {
  return failingOpen<RedThenGreenGuardVerdict>(() => {
    const pending = pendingWriteFacts(call);
    if (pending.length === 0) return ADMIT;
    const owed = observeOwed(source);
    if (owed.kind === "none") return ADMIT;
    if (owed.kind === "stand-down") return owed;
    const message = refusalOf(owed.order, owed.events, pending);
    return message === null ? ADMIT : Object.freeze({ kind: "refuse", message });
  });
}

/**
 * Read a recorded call's attempt before its facts are appended. Only a call
 * whose tool can mint a FileWrite or a TestRun (`mintsOrderFacts`, the
 * minting rule's own vocabulary) is watched. The watch it returns is pure:
 * handed the facts the recorder appended, it names the notice they owe.
 */
export function watchRedThenGreenCall(tool: HarnessTool, source: RedThenGreenSource): RedThenGreenWatch {
  return failingOpen<RedThenGreenWatch>(() => {
    if (!mintsOrderFacts(tool)) return NONE;
    const owed = observeOwed(source);
    if (owed.kind !== "owed") return owed;
    const { order, events } = owed;
    return Object.freeze({
      kind: "watching",
      noticeAfter: (minted: readonly Evidence[]) => failingOpen<RedThenGreenNoticeOutcome>(() => {
        const text = noticeOf(order, events, minted);
        return text === null ? NONE : Object.freeze({ kind: "notice", text });
      }),
    });
  });
}

// ─── Claude Code ──────────────────────────────────────────────────────────

/** What resolving a Claude Code caller's attempt reads: its sidecar, and the lazy binding that publishes one. */
export type ClaudeAttemptPorts = Readonly<{
  observeSidecar: (sessionId: SessionId, agentId: AgentId) => ImplementationAuthorityObservation;
  /** Bind a rostered implementation Agent as `block-direct-edits` does; null when the roster lists it in no implementation role. */
  ensureBinding: (sessionId: SessionId, agentId: AgentId) => ImplementationBinding | null;
}>;

export const PRODUCTION_CLAUDE_ATTEMPT_PORTS: ClaudeAttemptPorts = Object.freeze({
  observeSidecar: snapshotImplementationAttemptSidecar,
  ensureBinding: (sessionId, agentId) =>
    ensureRosteredImplementationBinding({ sessionId, agentId, roster: readActiveAgentRoles(sessionId) }),
});

/**
 * The attempt a Claude Code caller's machine binding is recording into: its
 * implementation sidecar's Task and TaskGraph, under the binding's epoch (the
 * epoch the recorder appends to and settlement judges). A caller of another
 * agent type owes no I6 feedback.
 *
 * - `bind: "ensure"` (PreToolUse): with no sidecar yet, bind the caller as
 *   `block-direct-edits` does, since sibling hooks run in parallel and the
 *   first write may precede every other binding. A binding that does not
 *   land stands down with its reason.
 * - `bind: "observe"` (PostToolUse): read the sidecar only; no sidecar is no
 *   attempt.
 */
export function claudeRedThenGreenAttempt(
  sessionId: SessionId,
  binding: MachineBinding,
  bind: "ensure" | "observe",
  ports: ClaudeAttemptPorts = PRODUCTION_CLAUDE_ATTEMPT_PORTS,
): RedThenGreenAttemptResolution {
  if (!isImplementationAgent(binding.agentType)) return NO_RED_THEN_GREEN_ATTEMPT;
  const observed = observeClaudeAttempt(sessionId, binding, ports);
  if (observed.kind !== "none" || bind === "observe") return observed;
  const outcome = ports.ensureBinding(sessionId, binding.agentId);
  if (outcome === null) {
    return redThenGreenStandDown(
      `${binding.agentId} is bound as ${binding.agentType}, but the session roster lists it in no implementation role, so no attempt can be bound`,
    );
  }
  if (outcome.kind !== "bound") return redThenGreenStandDown(`the implementation attempt of ${binding.agentId} is not bound yet: ${outcome.reason}`);
  return observeClaudeAttempt(sessionId, binding, ports);
}

/** The attempt the caller's published sidecar names; none when no sidecar is published. */
function observeClaudeAttempt(sessionId: SessionId, binding: MachineBinding, ports: ClaudeAttemptPorts): RedThenGreenAttemptResolution {
  return match(ports.observeSidecar(sessionId, binding.agentId))
    .returnType<RedThenGreenAttemptResolution>()
    .with({ kind: "authority-observed" }, ({ sidecar }) => Object.freeze({
      kind: "attempt",
      attempt: Object.freeze({
        taskGraphPath: sidecar.canonicalTaskGraphPath,
        taskId: sidecar.authority.taskId,
        ledger: sessionId,
        epoch: binding.epoch,
      }),
    }))
    .with({ kind: "authority-unavailable" }, ({ failure }) =>
      failure.kind === "missing-sidecar" ? NO_RED_THEN_GREEN_ATTEMPT : redThenGreenStandDown(failure.message))
    .exhaustive();
}

/**
 * The attempt of a Claude Code PreToolUse caller, attributed exactly as the
 * recorder will credit its facts (`attributeEvidence`): only a call the
 * recorder would credit to a binding reaches an epoch. An unparseable session
 * id, and a call the recorder would credit to no binding, stand down saying
 * why; an ungated session (nothing ever bound) owes nothing.
 */
export function claudeCallerRedThenGreenAttempt(
  rawSessionId: unknown,
  rawAgentId: unknown,
  registry: Pick<SessionRegistry, "readBindingAuthority" | "readActiveRoster">,
  ports: ClaudeAttemptPorts = PRODUCTION_CLAUDE_ATTEMPT_PORTS,
): RedThenGreenAttemptResolution {
  const sessionId = typeof rawSessionId === "string" ? parseSessionId(rawSessionId) : null;
  if (sessionId === null) return redThenGreenStandDown(`invalid session id ${JSON.stringify(rawSessionId ?? null)}`);
  const attribution = attributeEvidence(
    parseCallerIdentity(rawAgentId),
    registry.readBindingAuthority(sessionId),
    registry.readActiveRoster(sessionId),
  );
  if (attribution.kind === "caller" || attribution.kind === "sole") {
    return claudeRedThenGreenAttempt(sessionId, attribution.binding, "ensure", ports);
  }
  const reason = unattributedReason(attribution);
  return reason === null ? NO_RED_THEN_GREEN_ATTEMPT : redThenGreenStandDown(`no epoch to judge the call against: ${reason}`);
}

/** Where a harness says why its feedback stood down. */
export type StandDownNote = (line: string) => void;

/** The production note: one line on stderr. */
export const stderrNote: StandDownNote = (line) => {
  process.stderr.write(line.endsWith("\n") ? line : `${line}\n`);
};
