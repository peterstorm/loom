/**
 * The implementation window's policy: an execute Wave without a live Wave
 * Gate, classified into exactly one closed outcome.
 *
 * Completion retires the outgoing registration in the same commit that
 * advances `current_wave`, and the next registration only appears when the
 * gate is started, so every Wave spends its whole implementation span with
 * `active_wave_gate === undefined`. A terminal-abandoned Run also leaves the
 * Wave in this window: its protected tombstone is retained, but cannot
 * authorize review or block a Task retry. When the tombstone names a
 * successor, registration admits only that run, so the start recovery names it.
 *
 * Every policy decision of the window lives here: which outstanding Tasks hold
 * active implementation authority, which reservations are reclaimable, which
 * Tasks escalated or are dispatchable, and which one recovery follows. A Task
 * under a dispatch hold (`dispatch-holds.ts`) is outstanding like any other
 * but not dispatchable: a Distill Task until the rest of its Wave is
 * implemented and unreserved (ADR-0068), a Task until the same-Wave Tasks it
 * depends on settle (ADR-0081). A held Task's escalation waits for them too,
 * so what it waits for is dispatched before the escalation is put to the
 * operator. A
 * spawn owed while stage two leaves an export binding unresolved (the
 * skeleton report's problems, AS-051) is replaced by its repair, because
 * registration would refuse that spawn with the same problems. A spawn
 * offers at most the headroom the Wave's active Tasks leave under the
 * parent harness's Spawn Width (ADR-0156); the Tasks past it wait for one
 * of them to settle. An escalated Task carries what its escalation did to a
 * scope its reopening granted (`endedScopeHint`, ADR-0159), decided here
 * where the Task is in hand. The status projection (`loom-status.ts`) only
 * renders the outcome. Pure: the shell supplies the reservation-liveness
 * observation and the Spawn Width.
 */
import type { StatusReason, TaskGraph, WaveImplementationDispatch, WaveImplementationRecovery } from "../types";
import { dispatchHoldOf, escalatedBlockers, stuckDispatchHoldMessage, type DispatchHold } from "./dispatch-holds";
import { canonicalRecord, mapNonEmpty, nonEmpty, type NonEmpty } from "./orchestration-contract";
import { quoteShellArgument } from "./shell-quoting";
import { deriveTaskImplementationDispatch } from "./task-implementation-dispatch";
import {
  describeReservationLiveness,
  reclaimableFrom,
  reservationLivenessByTask,
  type GraphAgentsObservation,
  type ReservationLiveness,
} from "./reservation-liveness";
import { spawnHeadroom, type SpawnWidth } from "./spawn-width";
import { deriveWaveStartReadiness } from "./wave-gate-checks";
import { describeEnvironmentFixes, type ReceiptFault } from "./attempt-fault";
import { describeEscalationCause, type ImplementationEscalationCause } from "./implementation-retry";
import { endedScopeHint, reopenScopeStanding, type EndedScopeHint } from "./reopen-scope-standing";
import { statusReason } from "./wave-status-facts";

/** `: T1 is held because ...; T2 ...`, for each awaited Task whose reservation was judged. */
function heldReasons(taskIds: readonly string[], reservations: ReadonlyMap<string, ReservationLiveness>): string {
  const reasons = taskIds.flatMap((taskId) => {
    const held = reservations.get(taskId);
    return held === undefined ? [] : [`${taskId} is held because ${describeReservationLiveness(held)}`];
  });
  return reasons.length === 0 ? "" : `: ${reasons.join("; ")}`;
}

/** One Task that reached a terminal implementation failure, and why it escalated. */
export type EscalatedImplementation = Readonly<{
  taskId: string;
  cause: ImplementationEscalationCause;
  receiptId: string;
  failureKinds: NonEmpty<string>;
  /** The fault its terminal receipt records (ADR-0130): what the remedy names the fix for. */
  fault: ReceiptFault;
}>;

/**
 * An escalated Task of the implementation window, with what remediating it
 * does to a scope its reopening granted: the escalation ended that scope, so
 * the remediated attempt is a full re-implementation (`endedScopeHint`);
 * null when the Task carries no ended scope.
 */
export type StandingEscalation = EscalatedImplementation & Readonly<{ endedScope: EndedScopeHint | null }>;

/** The `--reason` operand the operator replaces, already a single shell word. */
const REMEDIATE_REASON_PLACEHOLDER = "'<why a fresh attempt is now sanctioned>'";

/**
 * The one command that consumes an escalation once its cause is fixed, with the
 * exact terminal receipt filled in. Operands are shell-quoted, so pasting it
 * passes them unchanged; only the reason is the operator's to write.
 */
export function remediateEscalationCommand(task: Pick<EscalatedImplementation, "taskId" | "receiptId">): string {
  return `helper orchestration remediate --task ${quoteShellArgument(task.taskId)} ` +
    `--receipt ${quoteShellArgument(task.receiptId)} --reason ${REMEDIATE_REASON_PLACEHOLDER}`;
}

/**
 * What the operator does about one escalation: fix each environment fault its
 * terminal receipt records (ADR-0130), or the cause its failure kinds name,
 * then run the remediation command. Both harnesses and status render it.
 */
export function escalationRemedy(task: Pick<EscalatedImplementation, "taskId" | "receiptId" | "fault">): string {
  const fixes = describeEnvironmentFixes(task.fault);
  const fix = fixes === "" ? "after fixing the cause" : `after fixing each environment fault (${fixes})`;
  return `${fix}, remediate it: ${remediateEscalationCommand(task)}`;
}

/**
 * When an escalation is reported: found standing on a Task's history (status),
 * or reached by the reclaim of the Task's stale reservation at registration.
 */
export type EscalationOccasion = "standing" | "reclaim";

/**
 * One escalation as the operator reads it, everywhere it is reported: the
 * Task, why it escalated (and, at registration, that the reclaim did it), the
 * failure kinds of its terminal receipt, then the remedy.
 */
export function describeEscalation(task: EscalatedImplementation, occasion: EscalationOccasion): string {
  const reached = occasion === "reclaim" ? " when its stale reservation was reclaimed" : "";
  return `Task ${task.taskId} ${describeEscalationCause(task.cause)}${reached}, a terminal implementation failure ` +
    `(${task.failureKinds.join(", ")}); ${escalationRemedy(task)}`;
}

/** The wire shape of an escalated Task in the `escalate-wave-implementation` recovery: the cause stays in the reason. */
const recoveryTask = ({ taskId, receiptId, failureKinds }: EscalatedImplementation) =>
  canonicalRecord({ taskId, receiptId, failureKinds });

export type ImplementationWindow =
  /** The graph is not in the implementation window; status takes another branch. */
  | Readonly<{ kind: "not-in-window" }>
  /** Protected authority contradicts itself, so status is unavailable for this reason. */
  | Readonly<{ kind: "contradiction"; reason: StatusReason }>
  /** An observation the window depends on is unavailable. */
  | Readonly<{ kind: "unavailable"; message: string }>
  /** The window and its one legal recovery, with the Tasks the recovery is about. */
  | Readonly<{
      kind: "window";
      wave: number;
      recovery: WaveImplementationRecovery;
      message: string;
      /** Outstanding Tasks that have not reached `implemented`, in graph order. */
      pendingTaskIds: readonly string[];
      /** Outstanding Tasks still holding unreclaimable implementation authority. */
      activeTaskIds: readonly string[];
      escalated: readonly StandingEscalation[];
    }>;

const notInWindow: ImplementationWindow = Object.freeze({ kind: "not-in-window" });

const contradiction = (message: string, taskId: string | null = null): ImplementationWindow =>
  canonicalRecord({ kind: "contradiction", reason: statusReason("authority-contradiction", message, taskId) });

/** A Task the window does not offer yet, and the hold that withholds it. */
type WithheldTask = Readonly<{ taskId: string; hold: DispatchHold }>;

/**
 * The outstanding Tasks a dispatch hold withholds, in graph order.
 * Registration asks the same rule of the same reservations
 * (`taskExecutionDecision`), reclaimable ones included, so status never
 * offers a dispatch registration would refuse.
 */
function withheldTasks(
  graph: TaskGraph,
  executing: ReadonlySet<string>,
  outstanding: readonly TaskGraph["tasks"][number][],
): readonly WithheldTask[] {
  return outstanding.flatMap((task) => {
    const hold = dispatchHoldOf(graph, executing, task);
    return hold === null ? [] : [{ taskId: task.id, hold }];
  });
}

/**
 * The clause naming each withheld Task an escalated dependency blocks, so an
 * escalation says who waits behind it (ADR-0081); empty when none does.
 */
function blockedBehind(withheld: readonly WithheldTask[]): string {
  const blocked = withheld.flatMap(({ taskId, hold }) => {
    const escalated = hold.kind === "dependency" ? escalatedBlockers(hold.blockers) : [];
    return escalated.length > 0 ? [`${taskId} (by ${escalated.join(", ")})`] : [];
  });
  return blocked.length === 0 ? "" : `. Blocked behind an escalated dependency: ${blocked.join(", ")}`;
}

/**
 * Classify a parsed protected graph against the implementation window.
 *
 * `not-in-window` covers everything that is NOT this state, so genuinely
 * contradictory authority (absent `current_wave`, a Wave with no Tasks,
 * terminal history that disagrees with the graph) falls through and fails
 * closed elsewhere.
 *
 * `unresolvedSkeletonBindings` (the skeleton report's stage-two problems) is
 * required: a caller that observed none passes `[]`, so no caller can drop
 * the AS-051 repair by omission. `width` is required for the same reason:
 * the parent harness's Spawn Width bounds what a spawn recovery offers.
 */
export function classifyImplementationWindow(
  graph: TaskGraph,
  observation: GraphAgentsObservation | undefined,
  unresolvedSkeletonBindings: readonly string[],
  width: SpawnWidth,
): ImplementationWindow {
  if (graph.current_wave === undefined) return notInWindow;
  const registration = graph.active_wave_gate;
  if (registration !== undefined &&
      (registration.wave !== graph.current_wave || registration.terminalOutcome?.kind !== "terminal-abandoned")) {
    return notInWindow;
  }
  const successor = registration?.terminalOutcome?.kind === "terminal-abandoned" &&
      registration.terminalOutcome.supersededBy !== null
    ? { runId: registration.terminalOutcome.supersededBy, abandonedRunId: registration.runId }
    : null;
  const wave = graph.current_wave;
  // A terminal receipt for the current Wave means this is not an unstarted
  // Wave. The committed-terminal branch already accepted the exact terminal
  // graph; reaching here with one is a contradiction, not an implementation window.
  if ((graph.wave_gate_history ?? []).some((entry) => entry.wave === wave)) return notInWindow;
  const waveTasks = graph.tasks.filter((task) => task.wave === wave);
  if (waveTasks.length === 0) return notInWindow;

  const executing = new Set(graph.executing_tasks ?? []);
  const holdsReservation = (task: TaskGraph["tasks"][number]): boolean =>
    executing.has(task.id) || task.active_implementation_attempt !== undefined;
  const completedReservation = waveTasks.find((task) => task.status === "completed" && holdsReservation(task));
  if (completedReservation !== undefined) {
    return contradiction(
      `${completedReservation.id} is completed but retains implementation reservation authority; repair the Task Graph`,
      completedReservation.id,
    );
  }
  const outstanding = waveTasks.filter((task) =>
    (task.status !== "implemented" && task.status !== "completed") || holdsReservation(task));
  const reservationCandidates = outstanding.filter(holdsReservation);
  const nonCurrentReservation = reservationCandidates.find((task) =>
    task.reserved_at === undefined || Number.isNaN(Date.parse(task.reserved_at)));
  if (nonCurrentReservation !== undefined) {
    return contradiction(
      `${nonCurrentReservation.id} has timestamp-less legacy implementation authority that canonical status cannot reclaim; repair or migrate the Task Graph`,
      nonCurrentReservation.id,
    );
  }
  if (reservationCandidates.length > 0 && observation?.kind === "unavailable") {
    return canonicalRecord({
      kind: "unavailable",
      message: `cannot determine implementation reservation liveness: ${observation.reason}`,
    });
  }
  // Only a reservation whose agent is proven gone is dispatchable again
  // (ADR-0123); without an observation every reservation stays active.
  const reservations: ReadonlyMap<string, ReservationLiveness> = observation === undefined
    ? new Map()
    : reservationLivenessByTask(graph, observation);
  const reclaimable = reclaimableFrom(graph, reservations);
  const active = outstanding.filter((task) => !reclaimable.has(task.id) && holdsReservation(task));
  const activeIds = Object.freeze(active.map((task) => task.id));
  const activeTaskIds = new Set(activeIds);
  const derivations = outstanding.map((task) => ({ task, derivation: deriveTaskImplementationDispatch(task, graph.export_bindings) }));
  // `flatMap` narrows the derivation in the arm that keeps it, so each kind's
  // matches arrive already typed — graph order, the first one wins.
  const invalidRetry = derivations.flatMap(({ task, derivation }) =>
    derivation.kind === "invalid-retry" ? [{ task, derivation }] : []).at(0);
  if (invalidRetry !== undefined) {
    return contradiction(
      `${invalidRetry.task.id} has invalid implementation retry authority: ${invalidRetry.derivation.errors.join("; ")}`,
      invalidRetry.task.id,
    );
  }
  const withheld = withheldTasks(graph, executing, outstanding);
  const isWithheld = (taskId: string): boolean => withheld.some((entry) => entry.taskId === taskId);
  // A held Task's escalation is deferred while what it waits for is owed
  // (a fix it depends on answers it); once that settles the escalation returns.
  const escalated = derivations.flatMap(({ task, derivation }): readonly StandingEscalation[] =>
    derivation.kind === "escalated" && !isWithheld(task.id)
      ? [canonicalRecord({
          taskId: task.id,
          cause: derivation.cause,
          receiptId: derivation.receiptId,
          failureKinds: derivation.failureKinds,
          fault: derivation.fault,
          endedScope: endedScopeHint(reopenScopeStanding(graph, task), task),
        })]
      : []);
  const invalidAttestation = derivations.flatMap(({ task, derivation }) =>
    derivation.kind === "invalid-attestation" ? [{ task, derivation }] : []).at(0);
  if (invalidAttestation !== undefined) {
    return contradiction(
      `${invalidAttestation.task.id} attestation mode could not derive its attestation context: ${invalidAttestation.derivation.error}`,
      invalidAttestation.task.id,
    );
  }
  const dispatches = derivations.flatMap(({ task, derivation }): readonly WaveImplementationDispatch[] =>
    derivation.kind === "dispatch" && !activeTaskIds.has(task.id) && !isWithheld(task.id)
      ? [derivation.dispatch]
      : []);

  const window = (recovery: WaveImplementationRecovery, message: string): ImplementationWindow => canonicalRecord({
    kind: "window",
    wave,
    recovery,
    message,
    pendingTaskIds: Object.freeze(outstanding.filter((task) => task.status !== "implemented").map((task) => task.id)),
    activeTaskIds: activeIds,
    escalated: Object.freeze(escalated),
  });
  const startReadiness = outstanding.length === 0 ? deriveWaveStartReadiness(graph, waveTasks) : null;
  if (startReadiness?.kind === "not-ready") {
    return window(
      canonicalRecord({ kind: "repair-wave-start-readiness", wave, failures: startReadiness.failures }),
      `Wave ${wave} implementation stopped but the Wave Gate cannot start: ${startReadiness.failures.join("; ")}`,
    );
  }
  if (startReadiness?.kind === "ready") {
    return successor === null
      ? window(
          canonicalRecord({ kind: "start-wave-gate", wave }),
          `Wave ${wave} implementation is complete and no Wave Gate run is registered; start the Wave Gate`,
        )
      : window(
          canonicalRecord({ kind: "start-successor-wave-gate", wave, ...successor }),
          `Wave ${wave} implementation is complete and abandoned Wave Gate run ${successor.abandonedRunId} names ` +
            `successor ${successor.runId}; start the Wave Gate with run id ${successor.runId}`,
        );
  }
  const escalatedTasks = nonEmpty(escalated);
  if (escalatedTasks !== null) {
    return window(
      canonicalRecord({
        kind: "escalate-wave-implementation",
        wave,
        tasks: mapNonEmpty(escalatedTasks, recoveryTask),
      }),
      `Wave ${wave} requires implementation escalation; ${escalated.length} task(s) reached a terminal implementation failure. ` +
        "Fix the cause, then remediate each Task with the helper orchestration remediate command on its status reason" +
        blockedBehind(withheld),
    );
  }
  const [firstUnresolved, ...moreUnresolved] = unresolvedSkeletonBindings;
  if (dispatches.length > 0 && firstUnresolved !== undefined) {
    const unresolved: NonEmpty<string> = Object.freeze([firstUnresolved, ...moreUnresolved]);
    return window(
      canonicalRecord({ kind: "repair-skeleton-bindings", wave, unresolved }),
      `Wave ${wave} cannot spawn: registration refuses it while a frozen types file does not resolve an export binding ` +
        `(${unresolved.join("; ")}). Repair the types file with a Contract Revision ` +
        "(helper revise-contract), or re-plan the binding and re-populate the TaskGraph",
    );
  }
  // Graph order decides which ready Tasks fit the headroom; the rest are
  // offered once an active Task settles.
  const offered = nonEmpty(dispatches.slice(0, spawnHeadroom(width, active.length)));
  const beyondWidth = dispatches.length - (offered?.length ?? 0);
  const widthClause = beyondWidth === 0
    ? ""
    : `; ${beyondWidth} more ready task(s) wait for the spawn width of ${width} to free up`;
  if (offered !== null) {
    return window(
      canonicalRecord({
        kind: "spawn-wave-implementation",
        wave,
        dispatches: offered,
      }),
      `Wave ${wave} implementation is in progress; ${offered.length} task(s) are ready to dispatch` +
        (active.length === 0 ? "" : ` and ${active.length} task(s) remain active`) + widthClause,
    );
  }
  const awaitedTaskIds = nonEmpty(activeIds);
  if (awaitedTaskIds !== null) {
    return window(
      canonicalRecord({
        kind: "await-wave-implementation",
        wave,
        activeTaskIds: awaitedTaskIds,
      }),
      `Wave ${wave} implementation is in progress; wait for ${active.length} active task(s)` +
        heldReasons(active.map((task) => task.id), reservations) + widthClause,
    );
  }
  // Every blocker of a withheld Task is itself outstanding, so a legal graph
  // left through one of the recoveries above. Reaching here with one withheld
  // means its blockers can never settle.
  const stuck = withheld.at(0);
  return stuck === undefined
    ? contradiction(`Wave ${wave} has outstanding Tasks but no legal implementation recovery`)
    : contradiction(stuckDispatchHoldMessage(stuck.taskId, stuck.hold), stuck.taskId);
}
