import { randomUUID } from "node:crypto";
import { isAbsolute, join, resolve } from "node:path";
import type { HookResult, Task, TaskGraph } from "../types";
import {
  locateDeclaredTaskGraph,
  locateRuntimeTaskGraph,
  pathExistsFailClosed,
  type TaskGraphLocationRefusal,
} from "../config";
import { StateManager } from "../state-manager";
import {
  parseIsoInstant,
  parseReservationId,
  type ImplementationAttemptAuthority,
} from "../core/implementation-completion";
import {
  createTaskExecutionAuthorityBatch,
  parseImplementationTaskBindings,
  proveStaleReservations,
  registerTaskExecutionAuthorityBatch,
  rollbackTaskExecutionAuthorityBatch,
  taskExecutionDecision,
  taskExecutionOwnershipError,
  taskExecutionRegistrationError,
  type ExecutionBatchMode,
  type TaskExecutionAuthorityPlan,
  type TaskExecutionRegistration,
  type TaskExecutionSpawn,
} from "../core/validate-task-execution";
import { parseTaskBaselineField, type ArtifactBaseline } from "../core/artifact-baseline";
import { describeEscalation } from "../core/implementation-window";
import { captureContinuedArtifactBaseline, captureDeclaredArtifactBaseline } from "../utils/declared-artifact-snapshot";
import { captureRepositoryChangeBaseline } from "../utils/repository-change-baseline";
import { repositoryContext } from "../utils/git";
import {
  reclaimableFrom,
  reservationLivenessByTask,
  type GraphAgentsObservation,
  type ReservationLiveness,
} from "../core/reservation-liveness";
import { observeGraphAgents } from "../graph-agent-observation";
import { materializeTaskSkeletons } from "../orchestration/skeleton-materialization";
import { reshapeStartRefusal } from "../orchestration/reshape-start";
import { renderLeftPreparedName } from "../core/skeleton/problems";
import {
  describeDistillSnapshotFailure,
  distillSnapshotScope,
  settledDistillSnapshotDigests,
  type DistillSnapshotPort,
} from "../core/distill-snapshot";
import { distillSnapshotRef, isDistillTask } from "../core/distill-task";
import { canonicalTaskGraphPath, projectRootOfCanonicalStatePath } from "../core/engine-owned-paths";
import { STATE_PATH_VARIABLE } from "../core/state-file-location";
import { isolatesAttempts } from "../core/verification-manifest";
import { nonEmpty, success, type DomainResult, type NonEmpty } from "../core/orchestration-contract/identity";
import { attemptGraphOf } from "../orchestration/attempt-code-root";
import { sweepFinishedAttempts } from "../orchestration/attempt-settlement";
import { treeToContinue } from "../orchestration/attempt-worktree-readiness";
import { discardDistillSnapshots, gitDistillSnapshots } from "../orchestration/distill-snapshot";
import type { ResolvedBaseDirectory } from "../utils/no-follow-fs";
import { LockContentionError } from "../utils/lock-contention";

type RepositoryChangeBaseline = ArtifactBaseline<"repository-change">;

export type TaskExecutionRegistrationOutcome =
  /** `runsIn` is where the harness must run the registered agents (ADR-0167): the tree they share, or a worktree each. */
  | Readonly<{ kind: "registered"; runsIn: "main"; authorities: readonly ImplementationAttemptAuthority[] }>
  | Readonly<{ kind: "registered"; runsIn: "worktree"; authorities: NonEmpty<ImplementationAttemptAuthority> }>
  | Readonly<{ kind: "block"; message: string }>;

/** A batch with no implementation Task in it, or one no TaskGraph governs. */
export const NOTHING_REGISTERED: TaskExecutionRegistrationOutcome = Object.freeze({ kind: "registered", authorities: Object.freeze([]), runsIn: "main" });

/** A refusal the locked registration itself decided; its message is the whole block. Exported for its test. */
export class LockedRegistrationRefusal extends Error {}

/**
 * Snapshot every registering Distill Task's attempt scope under its freshly
 * minted authority (ADR-0068 §5), before the reservation is committed and so
 * before its agent can write. The scope is the attempt baseline's own paths
 * (`distillSnapshotScope`), captured moments earlier from the same bytes.
 * Returns the authority digests snapshotted, for the caller to discard should
 * the locked registration then refuse. A snapshot that cannot be taken
 * refuses the batch, and the snapshots already taken for it are discarded: no
 * Distill Task attempt exists without one.
 *
 * It first discards the snapshots of the Task's earlier, semantically settled
 * attempts (`settledDistillSnapshotDigests`): settlement discards each once
 * its state is persisted (`settleAndPersistExactImplementation`), and this
 * catches one whose discard was lost.
 */
function captureDistillSnapshots(
  root: ResolvedBaseDirectory,
  state: TaskGraph,
  plans: readonly TaskExecutionAuthorityPlan[],
  snapshots: DistillSnapshotPort<ResolvedBaseDirectory>,
): DomainResult<readonly string[], string> {
  const captured: string[] = [];
  for (const { authority, baselines } of plans) {
    const task = state.tasks.find((candidate) => candidate.id === authority.taskId);
    if (task === undefined || !isDistillTask(task)) continue;
    discardDistillSnapshots(root, settledDistillSnapshotDigests(task), snapshots);
    const snapshot = snapshots.capture(root, authority.authorityDigest, distillSnapshotScope(baselines.attempt));
    if (!snapshot.ok) {
      discardDistillSnapshots(root, captured, snapshots);
      return {
        ok: false,
        error: `Cannot snapshot the distill scope of ${authority.taskId}: ${describeDistillSnapshotFailure(snapshot.error)}; ` +
          "a Distill Task attempt is not registered without the snapshot its restore needs",
      };
    }
    captured.push(authority.authorityDigest);
  }
  return { ok: true, value: Object.freeze(captured) };
}

/**
 * Clear away the worktrees of settled attempts (ADR-0167). It is done here and
 * not at settlement because an agent's other stop hooks may still run in its
 * worktree then. One that cannot be cleared stops no registration.
 */
function sweepBeforeRegistering(statePath: string, { tasks }: TaskGraph): void {
  for (const problem of sweepFinishedAttempts(statePath, attemptGraphOf(statePath), tasks)) {
    process.stderr.write(`[loom] attempt worktree note: ${problem}\n`);
  }
}

/**
 * The attempt baseline: the attempt's scope as its agent will find it. A retry
 * with a worktree of its own finds the declared files its unfinished
 * predecessor left (ADR-0167), so they are read there. A Distill Task's stay
 * the main tree's: its baseline is what a failed attempt is restored to, and an
 * unfinished distill's edits were never proven. Throws when an artifact cannot
 * be read.
 */
function captureAttemptBaseline(root: ResolvedBaseDirectory, statePath: string, { verification_manifest }: TaskGraph, task: Task): ArtifactBaseline<"declared-artifact"> {
  const declared = task.file_list ?? [];
  const scope = [...new Set([...declared, ...(task.files_modified ?? [])])];
  if (!isolatesAttempts(verification_manifest) || isDistillTask(task)) return captureDeclaredArtifactBaseline(root, scope);
  const continued = treeToContinue(statePath, task);
  if (!continued.ok) throw new Error(continued.error);
  return continued.value === null
    ? captureDeclaredArtifactBaseline(root, scope)
    : captureContinuedArtifactBaseline(root, { root: continued.value, declared }, scope);
}

type SpawnTaskGraph = Readonly<{ statePath: string; base: ResolvedBaseDirectory | undefined }>;

/**
 * The State File one registration, or its rollback, targets, with the base it
 * was located from: the runtime graph (`locateRuntimeTaskGraph`, which
 * honours `LOOM_STATE_PATH`) when the spawn declares no cwd, else the graph
 * governing the declared cwd (`locateDeclaredTaskGraph`, ADR-0116). Both
 * answer on one typed channel: a cwd that cannot be resolved and a Git
 * observation failure are refusals, never a throw, and never the cwd's
 * logical spelling. Registration and rollback share this one function, so one
 * declared cwd names one graph for both.
 */
function spawnTaskGraph(spawnCwd: string | undefined): DomainResult<SpawnTaskGraph, TaskGraphLocationRefusal> {
  if (spawnCwd === undefined) {
    const runtime = locateRuntimeTaskGraph();
    return runtime.ok ? success({ statePath: runtime.value, base: undefined }) : runtime;
  }
  const declared = locateDeclaredTaskGraph(spawnCwd);
  return declared.ok ? success({ statePath: declared.value.graphPath, base: declared.value.base }) : declared;
}

/**
 * Whether an agent's hooks, started inside a worktree of `root`, will find this
 * State File. A relative `LOOM_STATE_PATH` names another file there.
 */
function governsAgentWorktrees(statePath: string, root: string): boolean {
  const override = process.env[STATE_PATH_VARIABLE];
  return override ? isAbsolute(override) : projectRootOfCanonicalStatePath(resolve(statePath)) === root;
}

/**
 * Imperative shell: preflight one snapshot, capture baselines, then register
 * the accepted batch in one locked update. A sibling-hook veto that occurs
 * after registration becomes policy-eligible for exact reclamation only after
 * the grace period and a qualifying graph-scoped roster observation; the
 * policy does not prove process death. Pi consumes the returned authorities,
 * while the Claude wrapper correlates them through SubagentStart sidecars.
 *
 * An optional `spawnCwd` re-roots the whole registration at the spawn's
 * declared repository: the graph that governs a repository lives IN that
 * repository, so a batch whose items declare a linked worktree registers in
 * the worktree's graph and snapshots the worktree's baselines, while the
 * orchestrator runtime itself stays rooted wherever it is. The no-argument
 * call preserves the historical runtime-cwd resolution exactly.
 *
 * A Distill Task's attempt scope is snapshotted (`captureDistillSnapshots`)
 * once its authority is minted and before the locked update commits the
 * reservation; `distillSnapshots` is the store, Git's in production.
 */
export async function registerTaskExecutionBatch(
  spawns: readonly TaskExecutionSpawn[],
  mode: ExecutionBatchMode = "parallel",
  graphAgents?: GraphAgentsObservation,
  spawnCwd?: string,
  distillSnapshots: DistillSnapshotPort<ResolvedBaseDirectory> = gitDistillSnapshots,
): Promise<TaskExecutionRegistrationOutcome> {
  const inputs = spawns.filter(
    (spawn): spawn is Extract<TaskExecutionSpawn, { kind: "implementation" }> =>
      spawn.kind === "implementation",
  );
  if (inputs.length === 0) return NOTHING_REGISTERED;
  let statePath = "<unresolved>";
  let base: ResolvedBaseDirectory | undefined;
  let manager: StateManager;
  let state: TaskGraph;
  try {
    const located = spawnTaskGraph(spawnCwd);
    if (!located.ok) return { kind: "block", message: `BLOCKED: ${located.error.reason}; refusing unchecked implementation spawn` };
    ({ statePath, base } = located.value);
    // Fail CLOSED on an unreadable graph: `existsSync` collapses EACCES/ELOOP/
    // ENOTDIR/EIO into `false`, which would wave the whole implementation batch
    // through with no ownership, staleness, or baseline check and no trace.
    if (!pathExistsFailClosed(statePath)) return NOTHING_REGISTERED;
    const candidate = StateManager.fromPath(statePath);
    if (candidate === null) {
      return { kind: "block", message: `BLOCKED: task graph at ${statePath} disappeared during registration; refusing to spawn implementation tasks unchecked` };
    }
    manager = candidate;
    state = manager.load();
  } catch (error) {
    return {
      kind: "block",
      message: `BLOCKED: cannot establish task graph authority at ${statePath}: ${error instanceof Error ? error.message : String(error)}; refusing unchecked implementation spawn`,
    };
  }
  const bindings = parseImplementationTaskBindings(state, inputs);
  if (!bindings.ok) return { kind: "block", message: `BLOCKED: ${bindings.error}` };
  const taskIds = bindings.taskIds;
  // The graph's agents are observed ONCE in the shell (ADR-0123); the pure
  // Reservation Liveness is re-derived under the lock against the graph the
  // lock actually holds. Pi supplies the observation it sampled before adding
  // its own prospective roster rows; other callers observe here. A racing
  // successful registration commits a fresh, unclaimed reservation, which the
  // same observation judges held (awaiting its agent's start) under the lock.
  // Every judgment uses the observation's own instant, one clock. An
  // unavailable observation holds every reservation, and the refusal names why.
  const observed = graphAgents ?? observeGraphAgents(statePath);
  if (observed.kind === "unavailable") {
    process.stderr.write(`[loom] reservation liveness unavailable, reclaiming nothing: ${observed.reason}\n`);
  }
  const livenessFor = (snapshot: TaskGraph): ReadonlyMap<string, ReservationLiveness> =>
    reservationLivenessByTask(snapshot, observed);
  const liveness = livenessFor(state);
  const ownershipError = taskExecutionOwnershipError(state, taskIds, mode, liveness);
  if (ownershipError !== null) return { kind: "block", message: `BLOCKED: ${ownershipError}` };

  for (const taskId of taskIds) {
    const decision = taskExecutionDecision(state, taskId, taskIds);
    if (decision.kind === "ineligible") return { kind: "block", message: `BLOCKED: ${decision.reason}` };
  }

  const repository = repositoryContext(base);
  if (!repository.ok) {
    return {
      kind: "block",
      message: `BLOCKED: Cannot capture implementation baseline: ${repository.error}`,
    };
  }

  if (isolatesAttempts(state.verification_manifest) && !governsAgentWorktrees(statePath, repository.root)) {
    return {
      kind: "block",
      message: `BLOCKED: this project gives each attempt a worktree of its own (attemptWorktrees), and the hooks of an agent in one look for the TaskGraph at ${join(repository.root, canonicalTaskGraphPath(".claude"))}; this one is at ${resolve(statePath)}`,
    };
  }

  // The files that depend on a type these Tasks reshape, as earlier Waves left them (ADR-0168).
  const reshaping = reshapeStartRefusal(repository.root, state, { taskIds, reclaims: reclaimableFrom(state, liveness) });
  if (reshaping !== null) return { kind: "block", message: `BLOCKED: ${reshaping}` };

  // Skeletons materialize before any baseline is captured (AD-1): the
  // engine's bytes are part of every baseline this attempt starts from, so
  // they are never attributed to the implementer. A stage-two problem, or a
  // write the no-clobber writer refused, blocks the whole batch. A prepared
  // name a write left behind blocks nothing: it is an operator note.
  const skeletons = materializeTaskSkeletons(repository.root, state, taskIds);
  if (!skeletons.ok) {
    return {
      kind: "block",
      message: `BLOCKED: Cannot materialize the skeletons of ${taskIds.join(", ")}: ${skeletons.error.join("; ")}`,
    };
  }
  for (const leftover of skeletons.value.leftovers) {
    process.stderr.write(`[loom] skeleton note: ${renderLeftPreparedName(leftover)}\n`);
  }

  const baselines = new Map<string, Readonly<{
    proof: ReturnType<typeof captureDeclaredArtifactBaseline>;
    attempt: ReturnType<typeof captureDeclaredArtifactBaseline>;
    repositoryAttempt: RepositoryChangeBaseline;
    repositoryObservation: RepositoryChangeBaseline;
  }>>();
  let repositoryAttempt: RepositoryChangeBaseline;
  try {
    repositoryAttempt = captureRepositoryChangeBaseline(repository.root);
  } catch (error) {
    return {
      kind: "block",
      message: `BLOCKED: Cannot snapshot repository changes: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  for (const taskId of taskIds) {
    const task = state.tasks.find((candidate) => candidate.id === taskId);
    if (!task) continue;
    // A retained repository baseline is the stored wire record; re-prove it
    // under the digest scheme its field owns so the in-memory bundle keeps the brand.
    const retained = parseTaskBaselineField(task, "repository_baseline", `${taskId} repository_baseline`);
    if (retained !== undefined && !retained.ok) {
      return { kind: "block", message: `BLOCKED: Invalid retained repository baseline: ${retained.errors.join("; ")}` };
    }
    try {
      baselines.set(taskId, {
        proof: captureDeclaredArtifactBaseline(repository.root, task.file_list ?? []),
        attempt: captureAttemptBaseline(repository.root, statePath, state, task),
        repositoryAttempt: retained?.value ?? repositoryAttempt,
        repositoryObservation: repositoryAttempt,
      });
    } catch (error) {
      return {
        kind: "block",
        message: `BLOCKED: Cannot snapshot declared artifacts for ${taskId}: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }
  if (baselines.size !== taskIds.length) {
    return {
      kind: "block",
      message: "BLOCKED: Cannot capture implementation baselines for every bound task.",
    };
  }

  const parsedReservedAt = parseIsoInstant(new Date().toISOString(), "reservation instant");
  if (!parsedReservedAt.ok) {
    return { kind: "block", message: `BLOCKED: ${parsedReservedAt.error.errors.join("; ")}` };
  }
  const reservedAt = parsedReservedAt.value;
  const reservationIds = inputs.map(() => parseReservationId(randomUUID(), "generated reservation id"));
  const invalidReservation = reservationIds.find((result) => !result.ok);
  if (invalidReservation !== undefined && !invalidReservation.ok) {
    return { kind: "block", message: `BLOCKED: ${invalidReservation.error.errors.join("; ")}` };
  }
  const authorityBatch = createTaskExecutionAuthorityBatch(
    state,
    inputs,
    taskIds,
    reservationIds.flatMap((result) => result.ok ? [result.value] : []),
    repository.headSha,
    reservedAt,
    baselines,
    skeletons.value,
  );
  if (!authorityBatch.ok) return { kind: "block", message: `BLOCKED: ${authorityBatch.error}` };
  const snapshotted = captureDistillSnapshots(repository.root, state, authorityBatch.plans, distillSnapshots);
  if (!snapshotted.ok) return { kind: "block", message: `BLOCKED: ${snapshotted.error}` };

  try {
    const registration = await manager.updateAndReturn((current): Readonly<{ state: TaskGraph; value: TaskExecutionRegistration }> => {
      // Every graph-derived preflight fact is recomputed under the State File
      // lock. The stale proofs are minted from THIS snapshot, and application
      // still compares their exact authority digests before releasing anything.
      if (isolatesAttempts(current.verification_manifest)) sweepBeforeRegistering(statePath, current);
      const lockedLiveness = livenessFor(current);
      const lockedPlansError = taskExecutionRegistrationError(
        current,
        inputs,
        taskIds,
        mode,
        baselines,
        lockedLiveness,
        authorityBatch.plans,
      );
      if (lockedPlansError !== null) throw new LockedRegistrationRefusal(lockedPlansError);
      const staleProofs = proveStaleReservations(current, reclaimableFrom(current, lockedLiveness));
      // A reclaim that reaches the Environment Block Cap escalates its Task
      // (ADR-0130): the reclaims stand, and no replacement attempt is installed.
      const registered = registerTaskExecutionAuthorityBatch(
        current,
        authorityBatch.plans,
        staleProofs,
        reservedAt,
        authorityBatch.skeletonRecords,
      );
      return { state: registered.state, value: registered };
    });
    if (registration.kind === "escalated-by-reclaim") {
      discardDistillSnapshots(repository.root, snapshotted.value, distillSnapshots);
      return {
        kind: "block",
        message: "BLOCKED: " + registration.escalated.map((escalation) => describeEscalation(escalation, "reclaim")).join("; "),
      };
    }
    const isolated = isolatesAttempts(registration.state.verification_manifest) ? nonEmpty(registration.authorities) : null;
    return isolated === null
      ? { kind: "registered", runsIn: "main", authorities: registration.authorities }
      : { kind: "registered", runsIn: "worktree", authorities: isolated };
  } catch (error) {
    // The spawn is refused, so no agent runs over any attempt here and no
    // restore will read these snapshots. A contended lock and a locked refusal
    // both throw before the update writes: they reserved nothing. Any other
    // failure may follow the commit (a lock release that throws), leaving a
    // reservation no agent claims, which Reservation Liveness reclaims.
    discardDistillSnapshots(repository.root, snapshotted.value, distillSnapshots);
    return { kind: "block", message: registrationFailureMessage(error) };
  }
}

/**
 * Why the locked registration failed, as the spawn's block says it. Exported
 * for its test. A contention reserved nothing, but only a ceiling (the lock
 * kept changing hands) makes a resend worth trying at once: a stall names one
 * holder that kept the lock, and the spawn succeeds only once that holder
 * finishes or, if it never will, is cleared.
 */
export function registrationFailureMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof LockedRegistrationRefusal) return `BLOCKED: ${message}`;
  if (error instanceof LockContentionError) {
    return error.contention.kind === "ceiling"
      ? `BLOCKED: The TaskGraph lock kept changing hands but stayed contended, so nothing was reserved; send this spawn again: ${message}`
      : `BLOCKED: One holder kept the TaskGraph lock without progress, so nothing was reserved. Send this spawn again once that holder ` +
        `finishes; a holder that never does (a process stuck under the lock, or an empty lock file a crash left) must be stopped or ` +
        `removed first: ${message}`;
  }
  return `BLOCKED: Cannot atomically register implementation attempts: ${message}`;
}

/**
 * Discard the snapshots of rolled-back Distill Task attempts. The rollback is
 * already committed, so a repository that cannot be resolved here fails
 * nothing: the refs it leaves are named on stderr, as a failed discard is.
 */
function discardRolledBackDistillSnapshots(
  rolledBack: readonly ImplementationAttemptAuthority[],
  base: ResolvedBaseDirectory | undefined,
  snapshots: DistillSnapshotPort<ResolvedBaseDirectory>,
): void {
  const digests = rolledBack.map(({ authorityDigest }) => authorityDigest);
  const repository = repositoryContext(base);
  if (repository.ok) {
    discardDistillSnapshots(repository.root, digests, snapshots);
    return;
  }
  process.stderr.write(
    `[loom] distill snapshot note: ${digests.map(distillSnapshotRef).join(", ")} left in place for rolled-back ` +
      `${rolledBack.map(({ taskId }) => taskId).join(", ")}: ${repository.error}\n`,
  );
}

/** Exact rollback used when a harness cannot carry a just-minted capability.
 *  The optional `spawnCwd` must be the SAME repository the registration
 *  resolved: a rollback that targets a different graph would reclaim
 *  reservations the wrong State File still holds. Both locate it through
 *  `spawnTaskGraph`. A rolled-back Distill Task attempt never ran, so its
 *  snapshot is discarded with it. */
export async function rollbackTaskExecutionRegistration(
  authorities: readonly ImplementationAttemptAuthority[],
  spawnCwd?: string,
  distillSnapshots: DistillSnapshotPort<ResolvedBaseDirectory> = gitDistillSnapshots,
): Promise<HookResult> {
  if (authorities.length === 0) return { kind: "allow" };
  let statePath = "<unresolved>";
  try {
    const located = spawnTaskGraph(spawnCwd);
    if (!located.ok) return { kind: "block", message: `BLOCKED: Cannot roll back implementation registration: ${located.error.reason}` };
    statePath = located.value.statePath;
    const manager = StateManager.fromPath(statePath);
    if (manager === null) {
      return { kind: "block", message: `BLOCKED: Cannot roll back implementation registration; task graph ${statePath} is unavailable.` };
    }
    const rolledBackAt = parseIsoInstant(new Date().toISOString(), "rollback instant");
    if (!rolledBackAt.ok) return { kind: "block", message: `BLOCKED: ${rolledBackAt.error.errors.join("; ")}` };
    const distillTaskIds = await manager.updateAndReturn((state) => ({
      state: rollbackTaskExecutionAuthorityBatch(state, authorities, rolledBackAt.value),
      value: new Set(state.tasks.filter(isDistillTask).map(({ id }): string => id)),
    }));
    const rolledBackDistill = authorities.filter(({ taskId }) => distillTaskIds.has(taskId));
    if (rolledBackDistill.length > 0) discardRolledBackDistillSnapshots(rolledBackDistill, located.value.base, distillSnapshots);
    return { kind: "allow" };
  } catch (error) {
    return {
      kind: "block",
      message: `BLOCKED: Cannot roll back implementation registration at ${statePath}: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}
