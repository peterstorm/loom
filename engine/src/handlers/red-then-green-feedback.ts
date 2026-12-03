/**
 * Shell: in-flight I6 feedback for one live implementation attempt
 * (ADR-0124), shared by both harnesses.
 *
 * Each harness names the attempt a tool call belongs to (`RedThenGreenAttempt`):
 * Claude Code from the caller's machine binding and implementation sidecar
 * (`claudeRedThenGreenAttempt`), Pi from the child's write grant. This module
 * reads what settlement reads for that attempt (the Task in its TaskGraph,
 * the I6 duty and classification, the project root, the test-evidence policy
 * and the attempt's ledger epoch) and hands it to the pure decisions in
 * `core/red-then-green-feedback.ts`.
 *
 * Stop stays the authority: an input that cannot be read is `unavailable`
 * with its reason, and every caller admits the call on it. Nothing here
 * writes the ledger, the TaskGraph or a sidecar, except that
 * `claudeRedThenGreenAttempt` may publish the caller's own sidecar through
 * the idempotent `ensureRosteredImplementationBinding`, as `block-direct-edits`
 * does before every write decision.
 */

import { match } from "ts-pattern";
import { isImplementationAgent } from "../core/agent-catalog-projections";
import { redThenGreenDuty } from "../core/implementation-application";
import type { LoomCommands } from "../core/loom-cli-command";
import {
  decideImplementationWrite,
  redThenGreenNoticeAfter,
  renderImplementationWriteRefusal,
  renderRedThenGreenNotice,
  type RedThenGreenFeedbackContext,
} from "../core/red-then-green-feedback";
import { classifyTaskFiles } from "../core/test-file-classification";
import { observeResolvedTaskGraphProjectBoundary } from "../config";
import { snapshotImplementationAttemptSidecar } from "../implementation-attempt-sidecar";
import {
  eventsForEpoch,
  fsSessionRegistry,
  readActiveAgentRoles,
  type Epoch,
  type SessionId,
  type SessionRegistry,
} from "../machine";
import type { MachineBinding } from "../machine/evidence";
import type { Evidence } from "../machine/types";
import { StateManager } from "../state-manager";
import type { TaskGraph } from "../types";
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

/** Whether a call's feedback could be read: the context and the epoch, nothing owed, or why not. */
type Observed<T> =
  | Readonly<{ kind: "owed" } & T>
  | Readonly<{ kind: "not-owed" }>
  | Readonly<{ kind: "unavailable"; reason: string }>;

const NOT_OWED = Object.freeze({ kind: "not-owed" as const });
const unavailable = (reason: string) => Object.freeze({ kind: "unavailable" as const, reason });

/**
 * The attempt's Task as settlement judges it: owed I6 with its frozen
 * classification, root, policy and the trusted run to name, or not owed.
 * A Task whose TaskGraph freezes no classification is unavailable here, as it
 * is at settlement.
 */
export function observeRedThenGreenContext(
  attempt: RedThenGreenAttempt,
  ports: RedThenGreenFeedbackPorts,
): Observed<{ context: RedThenGreenFeedbackContext }> {
  const graph = ports.loadGraph(attempt.taskGraphPath);
  if (graph === null) return unavailable(`no TaskGraph at ${attempt.taskGraphPath}`);
  const task = graph.tasks.find((candidate) => candidate.id === attempt.taskId);
  if (task === undefined) return unavailable(`${attempt.taskGraphPath} names no Task ${attempt.taskId}`);
  const duty = redThenGreenDuty(task, graph.verification_manifest);
  if (duty.kind === "not-owed") return NOT_OWED;
  if (duty.kind === "classification-unfrozen") return unavailable(duty.reason);
  const root = ports.repositoryRoot(attempt.taskGraphPath);
  if (!root.ok) return unavailable(`the project root of ${attempt.taskGraphPath} is unavailable: ${root.reason}`);
  const classification = classifyTaskFiles(task.file_list ?? [], duty.testFiles, task.artifact_baseline);
  const policy = testEvidencePolicyAt(graph.test_evidence, root.root);
  return Object.freeze({
    kind: "owed",
    context: Object.freeze({
      classification,
      repositoryRoot: root.root,
      policy,
      run: policy.kind === "engine-run"
        ? Object.freeze({ kind: "engine-run", command: ports.commands.runTests(classification.testFiles) })
        : Object.freeze({ kind: "agent-command" }),
    }),
  });
}

/** The context and the epoch's facts as they stand now. */
function observeAttempt(
  attempt: RedThenGreenAttempt,
  ports: RedThenGreenFeedbackPorts,
): Observed<{ context: RedThenGreenFeedbackContext; events: readonly Evidence[] }> {
  try {
    const observed = observeRedThenGreenContext(attempt, ports);
    if (observed.kind !== "owed") return observed;
    return Object.freeze({ kind: "owed", context: observed.context, events: ports.readEpoch(attempt.ledger, attempt.epoch) });
  } catch (error) {
    return unavailable(describeCause(error));
  }
}

/** Before a call: admit it, refuse it with the text the Agent reads, or say why it could not be judged (admitted). */
export type RedThenGreenWriteGuard =
  | Readonly<{ kind: "admit" }>
  | Readonly<{ kind: "refuse"; message: string }>
  | Readonly<{ kind: "unavailable"; reason: string }>;

const ADMIT: RedThenGreenWriteGuard = Object.freeze({ kind: "admit" });

/**
 * Judge one call's pending FileWrite facts (`pendingWriteFacts`) against the
 * attempt's epoch. A call with none is admitted without reading anything.
 */
export function guardRedThenGreenWrite(
  attempt: RedThenGreenAttempt,
  pendingWrites: readonly Evidence[],
  ports: RedThenGreenFeedbackPorts,
): RedThenGreenWriteGuard {
  if (pendingWrites.length === 0) return ADMIT;
  const observed = observeAttempt(attempt, ports);
  if (observed.kind === "not-owed") return ADMIT;
  if (observed.kind === "unavailable") return observed;
  const decision = decideImplementationWrite(observed.events, pendingWrites, observed.context);
  return decision.kind === "admit"
    ? ADMIT
    : Object.freeze({ kind: "refuse", message: renderImplementationWriteRefusal(decision, observed.context) });
}

/** After a call, the notice text its recorded facts owe, or null. */
export type RedThenGreenNoticeWatch = (minted: readonly Evidence[]) => string | null;

/**
 * Read the attempt before a call's facts are recorded. The watch it returns
 * is pure: handed the facts the recorder appended, it names the notice they
 * owe the Agent.
 */
export function watchRedThenGreen(
  attempt: RedThenGreenAttempt,
  ports: RedThenGreenFeedbackPorts,
): Observed<{ noticeAfter: RedThenGreenNoticeWatch }> {
  const observed = observeAttempt(attempt, ports);
  if (observed.kind !== "owed") return observed;
  const { context, events } = observed;
  return Object.freeze({
    kind: "owed",
    noticeAfter: (minted: readonly Evidence[]) => {
      const notice = redThenGreenNoticeAfter(events, minted, context);
      return notice === null ? null : renderRedThenGreenNotice(notice, context);
    },
  });
}

// ─── Claude Code ──────────────────────────────────────────────────────────

/** The caller's live attempt on Claude Code, none (not an implementation Agent, or not bound), or why it cannot be named. */
export type ClaudeAttemptResolution =
  | Readonly<{ kind: "attempt"; attempt: RedThenGreenAttempt }>
  | Readonly<{ kind: "none" }>
  | Readonly<{ kind: "unavailable"; reason: string }>;

const NONE: ClaudeAttemptResolution = Object.freeze({ kind: "none" });

/**
 * The attempt a Claude Code caller's machine binding is recording into: its
 * implementation sidecar's Task and TaskGraph, under the binding's epoch (the
 * epoch the recorder appends to and settlement judges).
 *
 * - `bind: "ensure"` (PreToolUse): with no sidecar yet, bind the caller as
 *   `block-direct-edits` does, since sibling hooks run in parallel and the
 *   first write may precede every other binding.
 * - `bind: "observe"` (PostToolUse): read the sidecar only; no sidecar is no
 *   attempt.
 */
export function claudeRedThenGreenAttempt(
  sessionId: SessionId,
  binding: MachineBinding,
  bind: "ensure" | "observe",
): ClaudeAttemptResolution {
  if (!isImplementationAgent(binding.agentType)) return NONE;
  try {
    const observed = observeClaudeAttempt(sessionId, binding);
    if (observed.kind !== "none" || bind === "observe") return observed;
    const outcome = ensureRosteredImplementationBinding({ sessionId, agentId: binding.agentId, roster: readActiveAgentRoles(sessionId) });
    if (outcome === null) return NONE;
    if (outcome.kind !== "bound") return unavailable(`the implementation attempt of ${binding.agentId} is not bound yet: ${outcome.reason}`);
    return observeClaudeAttempt(sessionId, binding);
  } catch (error) {
    return unavailable(describeCause(error));
  }
}

/** The attempt the caller's published sidecar names; none when no sidecar is published. */
function observeClaudeAttempt(sessionId: SessionId, binding: MachineBinding): ClaudeAttemptResolution {
  return match(snapshotImplementationAttemptSidecar(sessionId, binding.agentId))
    .returnType<ClaudeAttemptResolution>()
    .with({ kind: "authority-observed" }, ({ sidecar }) => Object.freeze({
      kind: "attempt",
      attempt: Object.freeze({
        taskGraphPath: sidecar.canonicalTaskGraphPath,
        taskId: sidecar.authority.taskId,
        ledger: sessionId,
        epoch: binding.epoch,
      }),
    }))
    .otherwise(({ failure }) => (failure.kind === "missing-sidecar" ? NONE : unavailable(failure.message)));
}

/** Where a feedback shell says why it stood down: stderr, which the recorder's other stand-downs use. */
export type StandDownNote = (line: string) => void;

/** The production note: one line on stderr. */
export const stderrNote: StandDownNote = (line) => {
  process.stderr.write(line.endsWith("\n") ? line : `${line}\n`);
};

/**
 * Claude Code's PostToolUse watch for one recorded call: the caller's bound
 * attempt, read before the recorder appends (ADR-0124). Null when the caller
 * owes no feedback, or when it cannot be read, which is noted on stderr:
 * recording never waits on it, and stop still judges the epoch.
 */
export function claudeRedThenGreenNoticeWatch(
  sessionId: SessionId,
  binding: MachineBinding,
  ports: RedThenGreenFeedbackPorts,
  note: StandDownNote = stderrNote,
): RedThenGreenNoticeWatch | null {
  const resolved = claudeRedThenGreenAttempt(sessionId, binding, "observe");
  if (resolved.kind === "none") return null;
  const watched = resolved.kind === "attempt" ? watchRedThenGreen(resolved.attempt, ports) : resolved;
  if (watched.kind === "owed") return watched.noticeAfter;
  if (watched.kind === "unavailable") note(`record-evidence: red-then-green feedback unavailable for ${binding.agentId}: ${watched.reason}`);
  return null;
}
