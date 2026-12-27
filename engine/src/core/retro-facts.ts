/**
 * Retro facts (ADR-0083, loom#200): the friction a TaskGraph recorded, per
 * Wave and per Task, derived only from protected state. A retrospective reads
 * these first and the session transcript only for the why, so no friction the
 * engine recorded can be missed.
 *
 * A Wave's slice of these facts is its friction digest: what status shows
 * beside a Wave, and what the per-Wave retro trigger judges
 * (`retro-triggers.ts`).
 *
 * Pure: it reads a parsed graph, live or archived, and never the disk.
 */

import { standingDispositions } from "./advisory-disposition";
import type { AdvisoryDecision } from "./advisory-disposition-shape";
import { isDistillTask } from "./distill-task";
import { reopeningNeedsOf, type RecordedReopenNeeds, type RescopeNeeds } from "./reopen-scope";
import { recordedReclaimOf, type RecordedReclaim } from "./reclaim-reason";
import { receiptFaultOf } from "./attempt-fault";
import { environmentEscalationCount } from "./environment-block-cap";
import type { CompletionTimeLimitRaise } from "./completion-time-limits";
import type { OrchestrationRunId } from "./orchestration-contract";
import type { Task, TaskAddedEdit, TaskGraph, TaskWithdrawnEdit } from "../types";

/**
 * One reservation released without its agent's settled SubagentStop, as its
 * receipt recorded it (ADR-0123): when, and why. A receipt from before reasons
 * were recorded reads `unrecorded`.
 */
export type ReservationReclaim = Readonly<{ observedAt: string; reason: RecordedReclaim }>;

/** Finding counts as review left them on the Task. */
export type FindingTally = Readonly<{ critical: number; advisory: number; refuted: number }>;

/** One Task's recorded friction. */
export type TaskFriction = Readonly<{
  taskId: string;
  wave: number;
  /** Settlement receipts, by transition. */
  implemented: number;
  retries: number;
  escalations: number;
  remediations: number;
  infrastructureBlocks: number;
  /** Receipts whose attempt the agent's own fault ended (ADR-0130). */
  agentFaults: number;
  /** Times its environment blocks reached the Environment Block Cap and escalated it (ADR-0130). */
  environmentEscalations: number;
  /** Every failure kind its receipts named, sorted and distinct. */
  failureKinds: readonly string[];
  /** Each reclaim of its reservation, in receipt order, with its reason. */
  reclaims: readonly ReservationReclaim[];
  /** Times an operator reopened it after it was implemented. */
  reopenings: number;
  /** Of those, the reopenings for tests only (ADR-0093). */
  testsOnlyReopenings: number;
  /** Of those, the reopenings for comments only, named so or re-scoped to it (ADR-0149). */
  commentsOnlyReopenings: number;
  /** Of those, the reopenings for a refactor, named so or re-scoped to it (ADR-0151). */
  refactorReopenings: number;
  /** Times a scoped reopening was widened to a full re-implementation (ADR-0189). */
  widenedReopenings: number;
  /** Audited plan edits of it: re-scopes and added dependencies. */
  planEdits: number;
  /** The Forward Fix Tasks that held it, in audit order (a retired operation an older run may carry, ADR-0086). */
  heldByForwardFixes: readonly string[];
  /** Whether an operator appended the Task after population (`add-task`, or a legacy Forward Fix). */
  addedMidRun: boolean;
  findings: FindingTally;
}>;

/** Where a Wave stands. */
export type WaveProgress = "completed" | "active" | "pending";

/** One Wave's friction digest. */
export type WaveFriction = Readonly<{
  wave: number;
  progress: WaveProgress;
  /**
   * Wave Gate runs that completed; runs retired without completing (orphaned
   * or spec-trace retirements); and distinct runs abandoned
   * (`abandonedRuns`). No run counts as two of them.
   */
  gateRuns: Readonly<{ completed: number; retired: number; abandoned: number }>;
  /** Completed-Wave reopenings for review integrity. */
  waveReopenings: number;
  taskReopenings: number;
  /** Of those, the reopenings for tests only (ADR-0093). */
  testsOnlyReopenings: number;
  /** Of those, the reopenings for comments only, named so or re-scoped to it (ADR-0149). */
  commentsOnlyReopenings: number;
  /** Of those, the reopenings for a refactor, named so or re-scoped to it (ADR-0151). */
  refactorReopenings: number;
  /** Times a scoped reopening was widened to a full re-implementation (ADR-0189). */
  widenedReopenings: number;
  forwardFixes: number;
  forwardFixWithdrawals: number;
  planEdits: number;
  specTraceAmendments: number;
  /** Sums over the Wave's Tasks. */
  retries: number;
  escalations: number;
  remediations: number;
  infrastructureBlocks: number;
  agentFaults: number;
  environmentEscalations: number;
  /** The Wave's reservation reclaims, counted by reason; a reason no reclaim had is absent. */
  reclaimReasons: Readonly<Partial<Record<RecordedReclaim, number>>>;
  findings: FindingTally;
  /** The standing decision on each of the Wave's advisories (ADR-0090), counted by kind. */
  advisoryDispositions: Readonly<Record<AdvisoryDecision, number>>;
  /** The Wave's Tasks with any friction, in graph order. */
  tasks: readonly TaskFriction[];
}>;

/** The whole run's facts. */
export type RetroFacts = Readonly<{
  waves: readonly WaveFriction[];
  /** Times the operator moved the run to another engine revision mid-run. */
  engineRevisionAdoptions: number;
  /** Each raise of a Wave check's time limit (ADR-0200), oldest first: what the manifest declared was too short. */
  timeLimitRaises: readonly CompletionTimeLimitRaise[];
}>;

const freeze = Object.freeze;
const count = <T>(items: readonly T[] | undefined, keep: (item: T) => boolean): number =>
  (items ?? []).filter(keep).length;

function taskFriction(graph: TaskGraph, task: Task): TaskFriction {
  const receipts = task.implementation_attempt_history ?? [];
  const transitions = (transition: string): number => count(receipts, (receipt) => receipt.transition === transition);
  const failureKinds = [...new Set(receipts.flatMap((receipt) => receipt.failureKinds))].sort();
  const reopenings = (needs?: RecordedReopenNeeds): number => count(graph.task_reopening_history, (audit) =>
    audit.reopenedTaskIds.some((id) => id === task.id) && (needs === undefined || reopeningNeedsOf(audit) === needs));
  const rescopes = (needs: RescopeNeeds): number => count(graph.reopening_rescope_history, (rescope) =>
    rescope.taskId === task.id && rescope.needs === needs);
  return freeze({
    taskId: task.id,
    wave: task.wave,
    implemented: transitions("implemented"),
    retries: transitions("retry-required"),
    escalations: transitions("escalation-required"),
    remediations: transitions("escalation-remediated"),
    infrastructureBlocks: transitions("infrastructure-blocked"),
    // `receiptFaultOf` reads a remediation, which restates its escalation's failure kinds, as no fault.
    agentFaults: count(receipts, (receipt) => receiptFaultOf(receipt).party === "agent"),
    environmentEscalations: environmentEscalationCount(receipts),
    failureKinds: freeze(failureKinds),
    reclaims: freeze(receipts.flatMap((receipt): ReservationReclaim[] => {
      const reason = recordedReclaimOf(receipt.failureKinds);
      return reason === null ? [] : [freeze({ observedAt: receipt.observedAt, reason })];
    })),
    reopenings: reopenings(),
    testsOnlyReopenings: reopenings("tests"),
    commentsOnlyReopenings: reopenings("comments") + rescopes("comments"),
    refactorReopenings: reopenings("refactor") + rescopes("refactor"),
    widenedReopenings: rescopes("implementation"),
    planEdits: count(graph.wave_plan_edits, (edit) => edit.taskId === task.id),
    heldByForwardFixes: freeze((graph.forward_fix_history ?? [])
      .filter((audit) => audit.heldTaskIds.some((id) => id === task.id))
      .map(({ fixTaskId }) => fixTaskId)),
    addedMidRun: (graph.forward_fix_history ?? []).some(({ fixTaskId }) => fixTaskId === task.id) ||
      (graph.wave_plan_edits ?? []).some((edit) => edit.kind === "task-added" && edit.taskId === task.id),
    findings: freeze({
      critical: (task.critical_findings ?? []).length,
      advisory: (task.advisory_findings ?? []).length,
      refuted: (task.refuted_findings ?? []).length,
    }),
  });
}

/** The reclaims of `tasks`, counted by reason. */
function reclaimTally(tasks: readonly TaskFriction[]): Readonly<Partial<Record<RecordedReclaim, number>>> {
  const tally: Partial<Record<RecordedReclaim, number>> = {};
  for (const { reason } of tasks.flatMap((task) => task.reclaims)) tally[reason] = (tally[reason] ?? 0) + 1;
  return freeze(tally);
}

/** Whether a Task recorded anything beyond one clean implementation. */
function hasFriction(task: TaskFriction): boolean {
  return task.retries + task.escalations + task.remediations + task.infrastructureBlocks + task.reopenings +
    task.planEdits + task.heldByForwardFixes.length + task.findings.critical + task.findings.refuted > 0 ||
    task.addedMidRun;
}

const sum = (tasks: readonly TaskFriction[], pick: (task: TaskFriction) => number): number =>
  tasks.reduce((total, task) => total + pick(task), 0);

function progressOf(graph: TaskGraph, wave: number): WaveProgress {
  if ((graph.wave_gate_history ?? []).some((entry) => entry.wave === wave)) return "completed";
  return wave === graph.current_wave ? "active" : "pending";
}

/** The plan edits that changed the roster (`add-task`, `withdraw-task`); each names the run it retired. */
const rosterEdits = (graph: TaskGraph): readonly (TaskAddedEdit | TaskWithdrawnEdit)[] =>
  (graph.wave_plan_edits ?? []).flatMap((edit) => (edit.kind === "task-added" || edit.kind === "task-withdrawn" ? [edit] : []));

/**
 * The distinct runs of `wave` an operator abandoned: those whose review
 * authority was retired, by a fresh start among others (loom#529), those an
 * older graph names only in an audit, and a tombstone nothing has replaced. A
 * run that counts as retired is left out: the Spec trace migration records the
 * run it retires in both lists.
 */
function abandonedRuns(graph: TaskGraph, wave: number): ReadonlySet<OrchestrationRunId> {
  const retired = new Set([...(graph.orphaned_wave_gate_history ?? []), ...(graph.spec_trace_wave_gate_retirements ?? [])].map(({ runId }) => runId));
  const active = graph.active_wave_gate;
  const audits = [...(graph.task_reopening_history ?? []), ...(graph.forward_fix_history ?? []), ...rosterEdits(graph)];
  return new Set([
    ...(graph.retired_wave_review_runs ?? [])
      .flatMap((run) => (run.wave === wave && run.retirement === "abandoned" ? [run.runId] : [])),
    ...audits.flatMap((audit) => (audit.wave === wave && audit.abandonedRunId !== null ? [audit.abandonedRunId] : [])),
    ...(active !== undefined && active.wave === wave && active.terminalOutcome?.kind === "terminal-abandoned" ? [active.runId] : []),
  ].filter((runId) => !retired.has(runId)));
}

/** The standing advisory decisions recorded in `wave`, by kind: the latest per advisory counts once, and one a reopening ended not at all. */
function dispositionTally(graph: TaskGraph, wave: number): Readonly<Record<AdvisoryDecision, number>> {
  const standing = [...standingDispositions(graph).latest.values()].filter((disposition) => disposition.wave === wave);
  const of = (decision: AdvisoryDecision): number => count(standing, (disposition) => disposition.decision === decision);
  return freeze({ fixed: of("fixed"), deferred: of("deferred"), dismissed: of("dismissed") });
}

/** Every Wave Gate run a Wave's digest saw: completed, retired and abandoned. */
export const gateRunCount = ({ gateRuns }: WaveFriction): number => gateRuns.completed + gateRuns.retired + gateRuns.abandoned;

/** One Wave's friction digest; every count is the Wave's alone. */
export function waveFriction(graph: TaskGraph, wave: number): WaveFriction {
  const all = graph.tasks.filter((task) => task.wave === wave && !isDistillTask(task)).map((task) => taskFriction(graph, task));
  const ofWave = <T extends Readonly<{ wave: number }>>(items: readonly T[] | undefined): number =>
    count(items, (item) => item.wave === wave);
  const waveReopenings = (needs: RecordedReopenNeeds): number =>
    count(graph.task_reopening_history, (audit) => audit.wave === wave && reopeningNeedsOf(audit) === needs);
  const waveRescopes = (needs: RescopeNeeds): number =>
    count(graph.reopening_rescope_history, (rescope) => rescope.wave === wave && rescope.needs === needs);
  return freeze({
    wave,
    progress: progressOf(graph, wave),
    gateRuns: freeze({
      completed: ofWave(graph.wave_gate_history),
      retired: ofWave(graph.orphaned_wave_gate_history) + ofWave(graph.spec_trace_wave_gate_retirements),
      abandoned: abandonedRuns(graph, wave).size,
    }),
    waveReopenings: ofWave(graph.wave_reopening_history),
    taskReopenings: ofWave(graph.task_reopening_history),
    testsOnlyReopenings: waveReopenings("tests"),
    commentsOnlyReopenings: waveReopenings("comments") + waveRescopes("comments"),
    refactorReopenings: waveReopenings("refactor") + waveRescopes("refactor"),
    widenedReopenings: waveRescopes("implementation"),
    forwardFixes: ofWave(graph.forward_fix_history),
    forwardFixWithdrawals: count(graph.forward_fix_withdrawals, ({ audit }) => audit.wave === wave),
    planEdits: ofWave(graph.wave_plan_edits),
    specTraceAmendments: ofWave(graph.spec_trace_amendments),
    retries: sum(all, (task) => task.retries),
    escalations: sum(all, (task) => task.escalations),
    remediations: sum(all, (task) => task.remediations),
    infrastructureBlocks: sum(all, (task) => task.infrastructureBlocks),
    agentFaults: sum(all, (task) => task.agentFaults),
    environmentEscalations: sum(all, (task) => task.environmentEscalations),
    reclaimReasons: reclaimTally(all),
    findings: freeze({
      critical: sum(all, (task) => task.findings.critical),
      advisory: sum(all, (task) => task.findings.advisory),
      refuted: sum(all, (task) => task.findings.refuted),
    }),
    advisoryDispositions: dispositionTally(graph, wave),
    tasks: freeze(all.filter(hasFriction)),
  });
}

/** Every Wave the graph holds, in order, and the run-level facts. */
export function retroFacts(graph: TaskGraph): RetroFacts {
  const waves = [...new Set(graph.tasks.map((task) => task.wave))].sort((left, right) => left - right);
  const pin = graph.engine_revision;
  return freeze({
    waves: freeze(waves.map((wave) => waveFriction(graph, wave))),
    engineRevisionAdoptions: pin?.kind === "pinned" ? pin.adoptions.length : 0,
    timeLimitRaises: graph.completion_time_limits ?? [],
  });
}
