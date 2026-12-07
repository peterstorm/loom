/** Pure task-execution lifecycle classification and gate decisions. */

import type { Task, TaskGraph } from "../types";
import { extractTaskId } from "../utils/extract-task-id";
import { isImplementationAgent, isStandaloneReviewAgent } from "./agent-catalog-projections";
import { stripNamespace } from "../utils/strip-namespace";
import { hasStandaloneReviewContext, invalidateTaskReview } from "./review-output";
import { newWaveGate, reconcileWaveBlock, waveBlockCauses } from "./wave-gate-model";
import type { DeclaredArtifactBaseline } from "./artifact-baseline";
import { artifactCovers } from "./path-coverage";
import { withCapturedReopenBaseline } from "./reopen-scope";
import { dispatchHoldMessage, dispatchHoldOf } from "./dispatch-holds";
import {
  canonicalArtifactBaselineDigest,
  createImplementationAttemptAuthority,
  type ArtifactBaselineDigest,
  createReclaimedImplementationAttemptReceipt,
  type ImplementationAttemptAuthority,
  type IsoInstant,
  type ImplementationSettlementReceiptId,
  type ReservationId,
} from "./implementation-completion";
import {
  authorizeImplementationSpawn,
  createImplementationAttemptContext,
  deriveImplementationRetryDisposition,
  implementationAttemptContextMatchesAuthority,
  type ImplementationAttemptContext,
} from "./implementation-retry";
import type { EscalatedImplementation } from "./implementation-window";
import { nonEmpty, type NonEmpty } from "./orchestration-contract";
import { installSkeletonRecords } from "./skeleton/records";
import { describeReservationLiveness, reclaimableFrom, type ReservationLiveness } from "./reservation-liveness";
import type { ReclaimReason } from "./reclaim-reason";
import type { PathSkeletonOutcome, SkeletonRecord } from "./skeleton/types";

export interface ValidateTaskExecutionInput {
  readonly agentType: string;
  readonly prompt: string;
  readonly description: string;
}

/** Transport-neutral spawn policy decision. Harness adapters decide how an
 * ineligible reason becomes a hook response. */
export type TaskExecutionDecision =
  | Readonly<{ kind: "eligible" }>
  | Readonly<{ kind: "ineligible"; reason: string }>;

/**
 * Parsed lifecycle for one spawn. Only the implementation arm carries text
 * from which a task id may be extracted; review/refutation/phase work cannot
 * accidentally enter implementation execution state.
 */
export type TaskExecutionSpawn =
  | Readonly<{ kind: "standalone" }>
  | Readonly<{ kind: "implementation"; prompt: string; description: string }>
  | Readonly<{ kind: "non-implementation" }>;

/** Pure boundary parser from harness fields to the closed lifecycle union. */
export function classifyTaskExecutionSpawn(input: ValidateTaskExecutionInput): TaskExecutionSpawn {
  const agent = stripNamespace(input.agentType);
  if (hasStandaloneReviewContext(input.prompt) && isStandaloneReviewAgent(agent)) {
    return { kind: "standalone" };
  }
  return isImplementationAgent(agent)
    ? { kind: "implementation", prompt: input.prompt, description: input.description }
    : { kind: "non-implementation" };
}

/**
 * An unknown, later-Wave or uncompleted earlier-Wave dependency refuses the
 * Task. A same-Wave dependency is the `dependency` Dispatch Hold's to judge
 * (`dispatchHoldExecutionBlock`), so status and registration share its rule.
 */
function dependencyExecutionBlock(state: TaskGraph, task: Task): TaskExecutionDecision | null {
  for (const dependencyId of task.depends_on) {
    const dependency = state.tasks.find((candidate) => candidate.id === dependencyId);
    if (dependency === undefined) {
      return {
        kind: "ineligible",
        reason: `Cannot execute ${task.id} - dependency ${dependencyId} not found in task graph`,
      };
    }
    if (dependency.wave === task.wave) continue;
    if (dependency.wave > task.wave) {
      return {
        kind: "ineligible",
        reason: `Cannot execute ${task.id} - dependency ${dependencyId} is in later Wave ${dependency.wave}`,
      };
    }
    if (dependency.status !== "completed") {
      return {
        kind: "ineligible",
        reason: `Cannot execute ${task.id} - dependency ${dependencyId} not complete (status: ${dependency.status})`,
      };
    }
  }
  return null;
}

/**
 * A Task under a dispatch hold is withheld (`dispatchHoldOf`): a Distill Task
 * until every other Task of its Wave is implemented and unreserved
 * (ADR-0068), a Task until the same-Wave Tasks it depends on settle. The rule is
 * the one status asks, so registration refuses exactly what status does not
 * offer. A stale reservation still blocks here: its owner is re-dispatched
 * first. The Tasks registering in the same batch count as reserved, so a held
 * Task never starts beside what it waits for.
 */
function dispatchHoldExecutionBlock(state: TaskGraph, task: Task, batchTaskIds: readonly string[]): TaskExecutionDecision | null {
  const reserved = new Set([...(state.executing_tasks ?? []), ...batchTaskIds]);
  const hold = dispatchHoldOf(state, reserved, task);
  return hold === null ? null : { kind: "ineligible", reason: dispatchHoldMessage(task.id, hold) };
}

/**
 * Pure task gate used by both single and batch shell entry points.
 * `batchTaskIds` names every Task registering in the same batch, `taskId`
 * included; a caller deciding one Task alone omits it.
 */
export function taskExecutionDecision(
  state: TaskGraph,
  taskId: string,
  batchTaskIds: readonly string[] = [],
): TaskExecutionDecision {
  const task = state.tasks.find((candidate) => candidate.id === taskId);
  if (!task) return { kind: "eligible" };
  if (task.status === "completed") {
    return {
      kind: "ineligible",
      reason: `Cannot execute ${taskId} because it is already completed.`,
    };
  }

  const currentWave = state.current_wave ?? 1;
  if (task.wave > currentWave) {
    return {
      kind: "ineligible",
      reason: `Cannot execute ${taskId} (wave ${task.wave}) - current wave is ${currentWave}\nComplete all wave ${currentWave} tasks first.`,
    };
  }

  const dependencyBlock = dependencyExecutionBlock(state, task);
  if (dependencyBlock !== null) return dependencyBlock;

  const holdBlock = dispatchHoldExecutionBlock(state, task, batchTaskIds);
  if (holdBlock !== null) return holdBlock;

  if (task.wave === currentWave && currentWave > 1) {
    const prevWave = String(currentWave - 1);
    const gate = state.wave_gates[prevWave];
    if (gate && !gate.reviews_complete) {
      const lines = [`Wave ${prevWave} review gate not passed.`, ""];
      if (gate.blocked) {
        lines.push(`Wave ${prevWave} is BLOCKED due to:`);
        // `tests_passed` is typed `true | null` and no writer ever produces
        // `false` (failing runs are judged by test_result evidence), so there
        // is no "Integration tests failed" branch here to mint. The gate's
        // blocked flag has exactly two causes, and they are read from the ONE
        // function that also decides the flag — `waveBlockCauses`. Enumerating
        // them here instead is what left a spec-check-only block printing this
        // header with nothing under it.
        const causes = waveBlockCauses(state.tasks, state.spec_check, currentWave - 1);
        if (causes.criticalReviewFindings > 0) {
          lines.push(`  - ${causes.criticalReviewFindings} critical review findings`);
        }
        if (causes.criticalSpecCheckFindings > 0) {
          lines.push(`  - ${causes.criticalSpecCheckFindings} critical spec-check findings`);
        }
      } else {
        lines.push(`Wave ${prevWave} gates not yet run.`);
      }
      lines.push("", "Run: /wave-gate");
      return { kind: "ineligible", reason: lines.join("\n") };
    }
  }

  return { kind: "eligible" };
}

export type ImplementationTaskBindings =
  | Readonly<{ ok: true; taskIds: readonly string[] }>
  | Readonly<{ ok: false; error: string }>;

export type ExecutionBatchMode = "parallel" | "sequential";

/** A directory artifact overlaps every artifact it covers, in either direction. */
function declaredPathOverlap(left: Task, right: Task): string | undefined {
  return (left.file_list ?? []).find((path) => (right.file_list ?? []).some((other) =>
    artifactCovers(path, other) || artifactCovers(other, path)));
}

/**
 * Pure ownership invariant for one execution reservation. A reservation owns
 * its declared paths until exact cleanup or reclamation. One reservation
 * captures all task baselines before dispatch, so even sequential siblings must
 * be disjoint; path handoff requires separate calls so each task gets a fresh
 * baseline.
 *
 * `reservations` is the Reservation Liveness of each held reservation
 * (`reservation-liveness.ts`, ADR-0123); only one proven gone, of a Task not
 * completed, is reclaimable and owns nothing. A reservation is committed
 * during PreToolUse, so a spawn the harness refuses after it, or an agent that
 * dies without a settled SubagentStop, leaves an entry in `executing_tasks`
 * that nothing else will ever clear. A held reservation's refusal names why it
 * is held, so the operator knows whether to wait or what will release it.
 */
export function taskExecutionOwnershipError(
  state: TaskGraph,
  taskIds: readonly string[],
  mode: ExecutionBatchMode,
  reservations: ReadonlyMap<string, ReservationLiveness> = new Map(),
): string | null {
  const requested = new Set(taskIds);
  const reclaimable = reclaimableFrom(state, reservations);
  const active = new Set(
    (state.executing_tasks ?? []).filter((taskId) => !reclaimable.has(taskId)),
  );
  for (const taskId of taskIds) {
    if (!active.has(taskId)) continue;
    const held = reservations.get(taskId);
    return held === undefined
      ? `Task ${taskId} is already executing.`
      : `Task ${taskId} is already executing: its reservation is held because ${describeReservationLiveness(held)}.`;
  }

  const requestedTasks = taskIds.flatMap((taskId) => {
    const task = state.tasks.find((candidate) => candidate.id === taskId);
    return task === undefined ? [] : [task];
  });
  const activeTasks = state.tasks.filter((task) => active.has(task.id) && !requested.has(task.id));
  for (const incoming of requestedTasks) {
    for (const owner of activeTasks) {
      if (incoming.wave !== owner.wave) continue;
      const overlap = declaredPathOverlap(incoming, owner);
      if (overlap !== undefined) {
        return `Task ${incoming.id} cannot execute while ${owner.id} owns declared path ${overlap}.`;
      }
    }
  }

  for (let leftIndex = 0; leftIndex < requestedTasks.length; leftIndex++) {
    const left = requestedTasks[leftIndex];
    for (let rightIndex = leftIndex + 1; rightIndex < requestedTasks.length; rightIndex++) {
      const right = requestedTasks[rightIndex];
      if (left.wave !== right.wave) continue;
      const overlap = declaredPathOverlap(left, right);
      if (overlap === undefined) continue;
      return mode === "parallel"
        ? `Parallel implementation tasks ${left.id} and ${right.id} both declare ${overlap}; use disjoint scopes.`
        : `Sequential implementation tasks ${left.id} and ${right.id} both declare ${overlap}; overlapping handoff requires separate subagent calls so each task receives a fresh baseline.`;
    }
  }
  return null;
}

/** Pure smart constructor for the task identities carried by one spawn batch. */
export function parseImplementationTaskBindings(
  state: TaskGraph,
  inputs: readonly Extract<TaskExecutionSpawn, { kind: "implementation" }>[],
): ImplementationTaskBindings {
  const taskIds: string[] = [];
  for (const [index, input] of inputs.entries()) {
    const taskId = extractTaskId(input.prompt) ?? extractTaskId(input.description);
    if (taskId === null) {
      return { ok: false, error: `Implementation spawn ${index + 1} has no extractable Task ID while a task graph is active.` };
    }
    if (!state.tasks.some((task) => task.id === taskId)) {
      return { ok: false, error: `Implementation spawn ${index + 1} names unknown task ${taskId}.` };
    }
    if (taskIds.includes(taskId)) {
      return { ok: false, error: `Implementation batch binds task ${taskId} more than once.` };
    }
    taskIds.push(taskId);
  }
  return { ok: true, taskIds };
}

type TaskExecutionBaselineBundle = Readonly<{
  proof: readonly DeclaredArtifactBaseline[];
  attempt: readonly DeclaredArtifactBaseline[];
  repositoryAttempt: readonly DeclaredArtifactBaseline[];
  repositoryObservation: readonly DeclaredArtifactBaseline[];
}>;

export type TaskExecutionBaselines = ReadonlyMap<string, TaskExecutionBaselineBundle>;

/**
 * What skeleton materialization (AD-1) hands registration: the skeleton
 * records it wrote, adopted or refreshed, and each registering Task's
 * outcomes (FR-030). Both commit in the same locked update as the
 * reservation. A Task with no entry records no outcomes (a graph populated
 * before G2).
 */
export type TaskSkeletonRegistration = Readonly<{
  records: readonly SkeletonRecord[];
  outcomes: ReadonlyMap<string, readonly PathSkeletonOutcome[]>;
}>;

const NO_SKELETON_REGISTRATION: TaskSkeletonRegistration = Object.freeze({ records: Object.freeze([]), outcomes: new Map() });

export type TaskExecutionAuthorityPlan = Readonly<{
  authority: ImplementationAttemptAuthority;
  context: ImplementationAttemptContext;
  retryHistoryStart: number;
  retryLineagePredecessorReceiptId: ImplementationSettlementReceiptId | null;
  baselines: TaskExecutionBaselineBundle;
  /** The Task's skeleton outcomes to record, or null to leave them as they are. */
  skeletonOutcomes: readonly PathSkeletonOutcome[] | null;
}>;

export type TaskExecutionAuthorityBatch =
  | Readonly<{ ok: true; plans: readonly TaskExecutionAuthorityPlan[]; skeletonRecords: readonly SkeletonRecord[] }>
  | Readonly<{ ok: false; error: string }>;

/** Mint one exact authority per bound Task while preserving binding order. */
export function createTaskExecutionAuthorityBatch(
  state: TaskGraph,
  inputs: readonly Extract<TaskExecutionSpawn, { kind: "implementation" }>[],
  taskIds: readonly string[],
  reservationIds: readonly ReservationId[],
  headSha: string,
  reservedAt: IsoInstant,
  baselines: TaskExecutionBaselines,
  skeletons: TaskSkeletonRegistration = NO_SKELETON_REGISTRATION,
): TaskExecutionAuthorityBatch {
  if (taskIds.length !== reservationIds.length || taskIds.length !== inputs.length) {
    return { ok: false, error: "Implementation reservation identity count does not match bound Task count." };
  }
  const plans: TaskExecutionAuthorityPlan[] = [];
  for (const [index, taskId] of taskIds.entries()) {
    const task = state.tasks.find((candidate) => candidate.id === taskId);
    const input = inputs[index];
    const taskBaselines = baselines.get(taskId);
    const reservationId = reservationIds[index];
    if (task === undefined || input === undefined || taskBaselines === undefined || reservationId === undefined) {
      return { ok: false, error: `Cannot mint exact implementation authority for ${taskId}.` };
    }
    const admission = authorizeImplementationSpawn(task, input.prompt, state.export_bindings);
    if (!admission.ok) return { ok: false, error: admission.error };
    const authority = createImplementationAttemptAuthority({
      taskId,
      wave: task.wave,
      semanticAttempt: admission.semanticAttempt,
      reservationId,
      headSha,
      reservedAt,
      taskScopeBaseline: taskBaselines.attempt,
      dirtySetBaseline: taskBaselines.repositoryAttempt,
    });
    if (!authority.ok) {
      return { ok: false, error: authority.error.errors.join("; ") };
    }
    const context = createImplementationAttemptContext({
      authority: authority.value,
      prompt: input.prompt,
      admission,
    });
    plans.push(Object.freeze({
      authority: authority.value,
      context,
      retryHistoryStart: admission.historyStart,
      retryLineagePredecessorReceiptId: admission.lineagePredecessorReceiptId,
      baselines: taskBaselines,
      skeletonOutcomes: skeletons.outcomes.get(taskId) ?? null,
    }));
  }
  return { ok: true, plans: Object.freeze(plans), skeletonRecords: skeletons.records };
}

/** A reclaimable reservation proven by the exact attempt authority it holds
 *  now, with why it is released: every executing Task carries one authority
 *  (the State File refuses any other). The authority names its Task, so a
 *  proof cannot name two. */
export type ProvenStaleReservation = Readonly<{ authority: ImplementationAttemptAuthority; reason: ReclaimReason }>;

/** Lift Task-id reclaimability into the exact reservation identities held now. */
export function proveStaleReservations(
  state: TaskGraph,
  reclaimable: ReadonlyMap<string, ReclaimReason>,
): readonly ProvenStaleReservation[] {
  return Object.freeze([...reclaimable].flatMap(([taskId, reason]): readonly ProvenStaleReservation[] => {
    const authority = state.tasks.find((candidate) => candidate.id === taskId)?.active_implementation_attempt;
    return authority === undefined ? [] : [Object.freeze({ authority, reason })];
  }));
}

function exactStaleTaskIds(
  state: TaskGraph,
  stale: readonly ProvenStaleReservation[],
): ReadonlySet<string> {
  return new Set(stale.flatMap(({ authority }) => {
    const task = state.tasks.find((candidate) => candidate.id === authority.taskId);
    return task?.active_implementation_attempt?.authorityDigest === authority.authorityDigest
      ? [authority.taskId]
      : [];
  }));
}

function baselineMatchesAuthority(
  baseline: readonly DeclaredArtifactBaseline[] | undefined,
  expectedDigest: ArtifactBaselineDigest,
): boolean {
  if (baseline === undefined) return false;
  const digest = canonicalArtifactBaselineDigest(baseline);
  return digest.ok && digest.value === expectedDigest;
}

function canPreserveReclaimedEvidence(
  task: Task,
  proof: ProvenStaleReservation,
  replacement: TaskExecutionAuthorityPlan | undefined,
): boolean {
  return replacement !== undefined &&
    replacement.authority.headSha === proof.authority.headSha &&
    baselineMatchesAuthority(task.attempt_artifact_baseline, proof.authority.taskScopeBaselineDigest) &&
    baselineMatchesAuthority(replacement.baselines.attempt, proof.authority.taskScopeBaselineDigest) &&
    baselineMatchesAuthority(task.attempt_repository_baseline, proof.authority.dirtySetBaselineDigest) &&
    baselineMatchesAuthority(replacement.baselines.repositoryObservation, proof.authority.dirtySetBaselineDigest);
}

function invalidateReclaimedEvidence(task: Task, reason: ReclaimReason): Task {
  const invalidated = {
    ...invalidateTaskReview(task),
    test_result: undefined,
    test_evidence: undefined,
    new_test_observation: undefined,
    failure_reason: `infrastructure-blocked: reservation-reclaimed (${reason})`,
  };
  return { ...invalidated, status: "pending", proof: task.proof, revalidation_required: true };
}

/** One Task's stale attempt, reclaimed: the Task with its reclaim receipt archived, and the proof that retired it. */
type ReclaimedAttempt = Readonly<{ task: Task; proof: ProvenStaleReservation }>;

/** The reclaim of `task`'s attempt, or null when no proof retires its current attempt. */
function reclaimTaskAttempt(
  task: Task,
  stale: readonly ProvenStaleReservation[],
  reclaimedAt: IsoInstant,
): ReclaimedAttempt | null {
  const proof = stale.find((candidate) => candidate.authority.taskId === task.id);
  if (proof === undefined) return null;
  if (task.active_implementation_attempt?.authorityDigest !== proof.authority.authorityDigest) return null;
  const receipt = createReclaimedImplementationAttemptReceipt(proof.authority, reclaimedAt, proof.reason);
  // The authority came from loaded State, so it re-parses unless that State is
  // corrupt. Returning the Task unchanged would then write it still reserved
  // yet dropped from executing_tasks, so the whole update is refused instead.
  if (!receipt.ok) {
    throw new Error(
      `Cannot reclaim the implementation attempt of ${task.id}: its held authority does not parse ` +
      `(${receipt.error.errors.join("; ")})`,
    );
  }
  const history = task.implementation_attempt_history ?? [];
  const archived = history.some((candidate) => candidate.authorityDigest === proof.authority.authorityDigest)
    ? history
    : [...history, receipt.value];
  const reclaimed: Task = {
    ...task,
    active_implementation_attempt: undefined,
    active_implementation_context: undefined,
    attempt_artifact_baseline: undefined,
    attempt_repository_baseline: undefined,
    reserved_at: undefined,
    implementation_attempt_history: archived,
  };
  return Object.freeze({ task: reclaimed, proof });
}

/** Every Task whose stale attempt `stale` retires, reclaimed once, by Task id. */
function reclaimStaleAttempts(
  state: TaskGraph,
  stale: readonly ProvenStaleReservation[],
  reclaimedAt: IsoInstant,
): ReadonlyMap<string, ReclaimedAttempt> {
  return new Map(state.tasks.flatMap((task) => {
    const reclaimed = reclaimTaskAttempt(task, stale, reclaimedAt);
    return reclaimed === null ? [] : [[task.id, reclaimed] as const];
  }));
}

/**
 * What one registration under the State File lock commits: the batch's
 * authorities, or, when the reclaim of a planned Task's stale reservation
 * escalates its lineage (ADR-0130), only the reclaims. A reclaim receipt is an
 * environment block, and the block that reaches the Environment Block Cap is a
 * terminal escalation, so no replacement attempt is installed beside it and
 * the spawn is refused with the escalation's remedy.
 */
export type TaskExecutionRegistration =
  | Readonly<{ kind: "registered"; state: TaskGraph; authorities: readonly ImplementationAttemptAuthority[] }>
  | Readonly<{ kind: "escalated-by-reclaim"; state: TaskGraph; escalated: NonEmpty<EscalatedImplementation> }>;

/**
 * Register a prevalidated batch, retiring only exact stale identities: one
 * reclaim pass, whose reclaimed histories decide the outcome (admission judged
 * the history before the reclaim, so the escalation is judged after it) and
 * are the ones committed. The batch's skeleton records and outcomes land in
 * the same update.
 */
export function registerTaskExecutionAuthorityBatch(
  state: TaskGraph,
  plans: readonly TaskExecutionAuthorityPlan[],
  stale: readonly ProvenStaleReservation[],
  reclaimedAt: IsoInstant,
  skeletonRecords: readonly SkeletonRecord[] = [],
): TaskExecutionRegistration {
  const reclaimed = reclaimStaleAttempts(state, stale, reclaimedAt);
  const escalated = nonEmpty(plans.flatMap(({ authority }): readonly EscalatedImplementation[] => {
    const reclaim = reclaimed.get(authority.taskId);
    if (reclaim === undefined) return [];
    const disposition = deriveImplementationRetryDisposition(reclaim.task, state.export_bindings);
    return disposition.kind === "escalated"
      ? [Object.freeze({
          taskId: authority.taskId,
          cause: disposition.cause,
          receiptId: disposition.receiptId,
          failureKinds: disposition.failureKinds,
          fault: disposition.fault,
        })]
      : [];
  }));
  return escalated === null
    ? Object.freeze({
        kind: "registered",
        state: installTaskExecutionAuthorities(state, reclaimed, plans, stale, skeletonRecords),
        authorities: Object.freeze(plans.map(({ authority }) => authority)),
      })
    : Object.freeze({
        kind: "escalated-by-reclaim",
        state: installTaskExecutionAuthorities(state, reclaimed, [], stale, []),
        escalated,
      });
}

/** Install `plans` over the reclaimed Tasks; a reclaimed Task no replacement preserves owes revalidation. */
function installTaskExecutionAuthorities(
  state: TaskGraph,
  reclaimed: ReadonlyMap<string, ReclaimedAttempt>,
  plans: readonly TaskExecutionAuthorityPlan[],
  stale: readonly ProvenStaleReservation[],
  skeletonRecords: readonly SkeletonRecord[],
): TaskGraph {
  const staleTaskIds = exactStaleTaskIds(state, stale);
  const planByTask = new Map<string, TaskExecutionAuthorityPlan>(
    plans.map((plan) => [plan.authority.taskId, plan]),
  );
  const invalidatedTaskIds = new Set<string>(stale.flatMap((proof) => {
    const { taskId } = proof.authority;
    if (!staleTaskIds.has(taskId)) return [];
    const task = state.tasks.find((candidate) => candidate.id === taskId);
    if (task === undefined || canPreserveReclaimedEvidence(task, proof, planByTask.get(taskId))) return [];
    return [taskId];
  }));
  const tasks = state.tasks.map((original): Task => {
    const reclaim = reclaimed.get(original.id);
    const task = reclaim === undefined
      ? original
      : invalidatedTaskIds.has(original.id) ? invalidateReclaimedEvidence(reclaim.task, reclaim.proof.reason) : reclaim.task;
    const plan = planByTask.get(task.id);
    if (plan === undefined) return task;
    return {
      ...registerTaskExecutionBaseline(
        task,
        plan.authority.headSha,
        plan.baselines.proof,
        plan.baselines.attempt,
        plan.baselines.repositoryAttempt,
      ),
      active_implementation_attempt: plan.authority,
      active_implementation_context: plan.context,
      implementation_retry_protocol: 2,
      implementation_retry_history_start: plan.retryHistoryStart,
      implementation_retry_predecessor_receipt_id: plan.retryLineagePredecessorReceiptId ?? undefined,
      reserved_at: plan.authority.reservedAt,
      ...(plan.skeletonOutcomes === null ? {} : { skeleton_outcomes: plan.skeletonOutcomes }),
    };
  });
  const invalidatedWaves = new Set(
    state.tasks.filter((task) => invalidatedTaskIds.has(task.id)).map((task) => task.wave),
  );
  const specCheck = state.spec_check !== undefined && invalidatedWaves.has(state.spec_check.wave)
    ? undefined
    : state.spec_check;
  const waveReviewEpoch = state.wave_review_epoch !== undefined &&
      invalidatedWaves.has(state.wave_review_epoch.wave)
    ? { ...state.wave_review_epoch, specCheckSlotAuthority: undefined }
    : state.wave_review_epoch;
  const waveGates = [...invalidatedWaves].reduce((gates, wave) => {
    const key = String(wave);
    const reopened = {
      ...(gates[key] ?? newWaveGate()),
      impl_complete: tasks.filter((task) => task.wave === wave)
        .every((task) => task.status === "implemented" || task.status === "completed"),
      tests_passed: null,
      reviews_complete: false,
    };
    return reconcileWaveBlock({ ...gates, [key]: reopened }, tasks, specCheck, wave);
  }, state.wave_gates);
  return {
    ...state,
    executing_tasks: [...new Set([
      ...(state.executing_tasks ?? []).filter((taskId) => !staleTaskIds.has(taskId)),
      ...plans.map(({ authority }): string => authority.taskId),
    ])],
    tasks,
    ...(specCheck === undefined && state.spec_check !== undefined ? { spec_check: undefined } : {}),
    ...(waveReviewEpoch === undefined ? {} : { wave_review_epoch: waveReviewEpoch }),
    wave_gates: waveGates,
    ...(skeletonRecords.length === 0 ? {} : { skeletons: installSkeletonRecords(state.skeletons ?? [], skeletonRecords) }),
  };
}

/** Roll back only authorities that are still current; late replacements stand. */
export function rollbackTaskExecutionAuthorityBatch(
  state: TaskGraph,
  authorities: readonly ImplementationAttemptAuthority[],
  rolledBackAt: IsoInstant,
): TaskGraph {
  const stale = authorities.map((authority): ProvenStaleReservation => Object.freeze({ authority, reason: "spawn-withdrawn" }));
  const exact = exactStaleTaskIds(state, stale);
  if (exact.size === 0) return state;
  return {
    ...state,
    executing_tasks: (state.executing_tasks ?? []).filter((taskId) => !exact.has(taskId)),
    tasks: state.tasks.map((task) => reclaimTaskAttempt(task, stale, rolledBackAt)?.task ?? task),
  };
}

function samePaths(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((path, index) => path === right[index]);
}

/** Revalidate every preflight assumption against the graph held under the
 * state lock. Returning one error keeps batch registration all-or-nothing. */
export function taskExecutionRegistrationError(
  current: TaskGraph,
  inputs: readonly Extract<TaskExecutionSpawn, { kind: "implementation" }>[],
  expectedTaskIds: readonly string[],
  mode: ExecutionBatchMode,
  baselines: TaskExecutionBaselines,
  reservations: ReadonlyMap<string, ReservationLiveness> = new Map(),
  authorityPlans?: readonly TaskExecutionAuthorityPlan[],
): string | null {
  const rebound = parseImplementationTaskBindings(current, inputs);
  if (!rebound.ok) return rebound.error;
  if (!samePaths(rebound.taskIds, expectedTaskIds)) {
    return "Implementation task bindings changed before execution registration.";
  }
  // Judged by the same observation as preflight: if the locked re-check held
  // a reservation preflight released, the spawn would block under lock after
  // passing preflight.
  const ownership = taskExecutionOwnershipError(current, expectedTaskIds, mode, reservations);
  if (ownership !== null) return ownership;
  for (const [taskIndex, taskId] of expectedTaskIds.entries()) {
    const decision = taskExecutionDecision(current, taskId, expectedTaskIds);
    if (decision.kind === "ineligible") return decision.reason;
    const task = current.tasks.find((candidate) => candidate.id === taskId);
    const baseline = baselines.get(taskId);
    if (task === undefined || baseline === undefined) {
      return `Cannot prove locked execution baseline for ${taskId}.`;
    }
    const declared = task.file_list ?? [];
    const attemptScope = [...new Set([...declared, ...(task.files_modified ?? [])])];
    if (!samePaths(declared, baseline.proof.map(({ artifact }) => artifact)) ||
        !samePaths(attemptScope, baseline.attempt.map(({ artifact }) => artifact))) {
      return `Task ${taskId} artifact scope changed before execution registration.`;
    }
    if (task.repository_baseline !== undefined) {
      const retained = canonicalArtifactBaselineDigest(task.repository_baseline);
      const planned = canonicalArtifactBaselineDigest(baseline.repositoryAttempt);
      if (!retained.ok || !planned.ok || retained.value !== planned.value) {
        return `Task ${taskId} retained repository baseline changed before execution registration.`;
      }
    }
    if (authorityPlans !== undefined) {
      const plan = authorityPlans.find((candidate) => candidate.authority.taskId === taskId);
      const input = inputs[taskIndex];
      if (plan === undefined || input === undefined || plan.authority.wave !== task.wave || plan.baselines !== baseline) {
        return `Task ${taskId} implementation authority changed before execution registration.`;
      }
      const admission = authorizeImplementationSpawn(task, input.prompt, current.export_bindings);
      if (!admission.ok || plan.authority.semanticAttempt !== admission.semanticAttempt ||
          plan.retryHistoryStart !== admission.historyStart ||
          plan.retryLineagePredecessorReceiptId !== admission.lineagePredecessorReceiptId ||
          !implementationAttemptContextMatchesAuthority(plan.context, plan.authority)) {
        return `Task ${taskId} implementation authority changed before execution registration.`;
      }
      const expectedContext = createImplementationAttemptContext({
        authority: plan.authority,
        prompt: input.prompt,
        admission,
      });
      if (plan.context.contextDigest !== expectedContext.contextDigest) {
        return `Task ${taskId} implementation authority changed before execution registration.`;
      }
    }
  }
  if (authorityPlans !== undefined && authorityPlans.length !== expectedTaskIds.length) {
    return "Implementation authority batch no longer matches the bound Task roster.";
  }
  return null;
}

/** Preserve the first proof boundary across retries while refreshing the
 * current-attempt boundary. Proof must keep seeing all bytes produced by the
 * task; evidence invalidation must see only bytes produced after this spawn.
 * A tests-only Task's first attempt after its reopening also captures its
 * reopen baseline from `proofBaseline`, the snapshot of `file_list` taken now
 * (ADR-0093); later attempts keep it. */
export function registerTaskExecutionBaseline(
  task: Task,
  sha: string,
  proofBaseline: readonly DeclaredArtifactBaseline[],
  attemptBaseline: readonly DeclaredArtifactBaseline[] = proofBaseline,
  repositoryAttemptBaseline: readonly DeclaredArtifactBaseline[] = [],
): Task {
  return {
    ...withCapturedReopenBaseline(task, proofBaseline),
    start_sha: task.start_sha ?? sha,
    artifact_baseline: task.artifact_baseline ?? proofBaseline,
    attempt_artifact_baseline: attemptBaseline,
    attempt_repository_baseline: task.repository_baseline ?? repositoryAttemptBaseline,
    repository_baseline: task.repository_baseline ?? repositoryAttemptBaseline,
  };
}
