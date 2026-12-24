/**
 * Spawn lifecycle reservation: everything one admitted Pi spawn batch claims
 * before Pi may dispatch it.
 *
 * After `prepareSpawnBatch` admits a batch, this orchestrator reserves its
 * roster identities, task-graph pointer lease, request correlators, review
 * and spec-check authorities and write grants, injects the grants into the
 * child prompts, stages the batch at the launcher port (its Admission
 * Revision, which every child's dispatch is judged against, and its emission
 * launches), registers task execution, and
 * records the reservation the `tool_result` side settles against. Every
 * capability it takes — the standalone review run it binds as current
 * included — is recorded in the batch's claims ledger (`pi/spawn-claims.ts`)
 * no later than the step that takes it; a refusal releases the ledger in its
 * one planned order, and whatever cannot be released stays on the parent
 * session as cleanup debt that shutdown retries. Role-bearing items are built
 * only by `reservationItemOf` and debt items only by `legacyReservationItem`
 * (`pi/spawn-reservation.ts`), so a contradictory slot refuses the spawn here
 * rather than reaching settlement.
 *
 * Pi dispatches the live argument object it handed the `tool_call` handler,
 * so the injected prompts are written into `event.input` in place. The
 * orchestrator names each lifecycle stage through `enterGuard` before its
 * I/O, so a crash that escapes it fails closed under that stage's name.
 */

import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import type { SpawnAdmission } from "../engine/src/core/spawn-admission";
import type { ExecutionBatchMode, TaskExecutionSpawn } from "../engine/src/core/validate-task-execution";
import type { GraphAgentsObservation } from "../engine/src/core/reservation-liveness";
import { observeGraphAgents } from "../engine/src/graph-agent-observation";
import {
  NOTHING_REGISTERED,
  registerTaskExecutionBatch,
  rollbackTaskExecutionRegistration,
} from "../engine/src/handlers/task-execution";
import { isRecord } from "../engine/src/core/plain-record";
import { selectPiSpawnMode } from "../engine/src/core/pi-spawn-input";
import { hasStandaloneReviewContext } from "../engine/src/core/review-output";
import { subagentDir } from "../engine/src/config";
import { isReviewAgent } from "../engine/src/core/agent-catalog-projections";
import { StateManager } from "../engine/src/state-manager";
import {
  bindSessionTaskGraphPointer,
  currentHostIdentity,
  fsSessionRegistry,
  parseAgentType,
} from "../engine/src/machine";
import type { SessionRunBinding } from "../engine/src/orchestration/session-run-bindings";
import { makeAgentWorktree } from "../engine/src/orchestration/agent-worktree";
import { findSandbox, unconfinedNotice } from "../engine/src/orchestration/bash-confinement";
import { isolatingMainTree, readyAttemptWorktree } from "../engine/src/orchestration/attempt-worktree-readiness";
import { removeWorktree } from "../engine/src/orchestration/main-tree-copy";
import type { ImplementationAttemptAuthority } from "../engine/src/core/implementation-completion";
import { planPiWriteGrants } from "../engine/src/core/pi-write-grant-plan";
import { extractTaskId } from "../engine/src/utils/extract-task-id";
import {
  currentPiReviewAuthority,
  currentPiSpecCheckAuthority,
  parseReservedSlot,
  type PiReviewAttemptAuthority,
  type PiSpecCheckAttemptAuthority,
} from "./reserved-slot";
import { alignPiImplementationAuthorities } from "./reserved-results";
import { issuePiWriteGrant } from "./write-grant";
import { LOOM_INTERACTIVE_SUBAGENT_TOOL } from "./interactive-subagent";
import { LOOM_AGY_WORKER_TOOL } from "./agy-worker-tool";
import { agyWorkerRequestRefusal } from "./agy-worker-brief";
import { childShellFault } from "./child-shell";
import {
  associatePiSpawnLifecycle,
  piSpawnCwd,
  piSpawnItem,
  replacePiSpawnCwd,
  replacePiSpawnTask,
  type PiSpawnLifecycleAssociation,
} from "./tool-input";
import {
  piSubagentLaunchSlot,
  reservedReviewerEmissionLaunch,
  type PiEmissionLaunchBridge,
  type PiEmissionLaunchExpectation,
} from "./emission-launch-bridge";
import { recordPiSpawnCorrelators, withdrawPiAttemptClaim } from "./review-run-authority";
import type { TrustedReviewWitnesses } from "./trusted-review-witness";
import {
  cleanupFailureSuffix,
  describeCause,
  injectPiWriteGrantWithRevocation,
} from "./cleanup-actions";
import {
  claimOrCompensate,
  NO_SPAWN_CLAIMS,
  releaseSpawnClaims,
  remainingSpawnDebt,
  spawnRollbackStepLabel,
  type DurableClaimReleasePorts,
  type SpawnClaim,
  type SpawnClaimReleasePorts,
  type SpawnClaims,
  type SpawnRollbackStep,
} from "./spawn-claims";
import {
  legacyReservationItem,
  reservationItemOf,
  type PiParentSessions,
  type PiSessionId,
  type PiSpawnReservationItem,
} from "./spawn-reservation";
import type { SpawnBatchGraphAuthority } from "./spawn-preparation";
import type { DomainResult } from "../engine/src/core/orchestration-contract/identity";
import type { EngineRevision } from "../engine/src/types";

/** A `tool_call` refusal in the shape Pi reads. */
export type PiSpawnRefusal = Readonly<{ block: true; reason: string }>;

export type PiSpawnLifecycleRequest = Readonly<{
  /** The live tool call; its `input` is the argument object Pi dispatches. */
  event: Readonly<{ toolName: string; input: unknown; toolCallId?: unknown }>;
  /** The parent's cwd, the base every spawn cwd resolves against. */
  cwd: string;
  /** The raw session id, named verbatim in the invalid-session refusal. */
  sessionId: string;
  safeSessionId: PiSessionId | null;
  admission: Extract<SpawnAdmission, { kind: "admit" }>;
  graph: SpawnBatchGraphAuthority;
}>;

export type PiSpawnLifecyclePorts = Readonly<{
  parentSessions: PiParentSessions;
  emissionLaunchBridge: PiEmissionLaunchBridge;
  /** The witness aggregate a standalone review's first exact spawn binds. */
  reviewWitnesses: TrustedReviewWitnesses;
  /** The durable release ports (`piDurableClaimReleasePorts`,
   *  `pi/spawn-claim-shell.ts`, in production) a refusal releases the
   *  session's grants, roster entries and lease by. */
  durableClaimReleases: (sessionId: PiSessionId) => DurableClaimReleasePorts;
  /** The batch's Admission Revision: the Runtime Revision the parent loaded and
   *  admitted it at. Every child is dispatched only while the checkout still
   *  hashes to it, and an emission-enabled child's readiness must report it. */
  admissionRevision: EngineRevision;
  /** Fail-closed existence probe for the governing task graph. */
  graphExists: (path: string) => boolean;
  /** Names the lifecycle stage about to run, for fail-closed attribution. */
  enterGuard: (guard: string) => void;
}>;

/** How a batch's implementations run, as Task Execution registers them: an
 *  interactive spawn or a chain runs its children one after another, anything
 *  else in parallel. The mode is the one Pi dispatches (`selectPiSpawnMode`),
 *  so a schema echo (`chain: []` beside `tasks`) never makes a parallel batch
 *  sequential. */
export function piTaskExecutionMode(toolName: string, input: unknown): ExecutionBatchMode {
  return toolName === LOOM_INTERACTIVE_SUBAGENT_TOOL || selectPiSpawnMode(input)?.kind === "chain"
    ? "sequential"
    : "parallel";
}

/**
 * Reserve one admitted batch's lifecycle, or refuse it with every claim it
 * made rolled back (or retained as cleanup debt). Resolves `undefined` when
 * the batch may dispatch. Every Pi tool call starts from an empty ledger.
 */
export function reservePiSpawnLifecycle(
  request: PiSpawnLifecycleRequest,
  ports: PiSpawnLifecyclePorts,
): Promise<PiSpawnRefusal | undefined> {
  return reserveFromLedger(NO_SPAWN_CLAIMS, request, ports);
}

/**
 * Test seam, never a production entry point: the same lifecycle as
 * `reservePiSpawnLifecycle`, from a ledger that already holds `held`. The
 * ledger refuses a claim only when one like it is held, so this is how a test
 * drives each refusal — and its real compensation and rollback — through
 * admission.
 */
export const reservePiSpawnLifecycleHoldingForTesting = (
  held: SpawnClaims,
  request: PiSpawnLifecycleRequest,
  ports: PiSpawnLifecyclePorts,
): Promise<PiSpawnRefusal | undefined> => reserveFromLedger(held, request, ports);

/** The value, or its reason thrown to the refusal that rolls the batch back. */
function orThrow<T>(result: DomainResult<T, string>): T {
  if (!result.ok) throw new Error(result.error);
  return result.value;
}

/** Tell the operator why nothing confines a child's Bash commands, when `fault` says so; whether it did. */
function reportUnconfined(fault: string | null): boolean {
  if (fault !== null) process.stderr.write(`loom(pi): ${unconfinedNotice(fault)}\n`);
  return fault !== null;
}

/**
 * Prepare the worktree of every registered attempt, by its slot; why one is not
 * ready, or null. The project may have begun or stopped isolating its attempts
 * between the look that made `worktrees` and the registration that says where
 * the batch `runsIn`; either way the batch is refused.
 */
function readyBatchWorktrees(
  runsIn: "main" | "worktree",
  graphPath: string,
  authorities: readonly (ImplementationAttemptAuthority | null)[],
  worktrees: SpawnClaims["agentWorktrees"],
  unconfinedReported: boolean,
): string | null {
  // Work done in a worktree no attempt owns would never be installed.
  if (runsIn === "main") return worktrees.length === 0 ? null : "this project no longer gives attempts worktrees of their own; send this spawn again";
  const graph = StateManager.fromPath(graphPath);
  if (graph === null) return `the TaskGraph ${graphPath} disappeared while its attempts were being prepared`;
  for (const [slot, authority] of authorities.entries()) {
    if (authority === null) continue;
    const made = worktrees.find((worktree) => worktree.slot === slot);
    if (made === undefined) return `no worktree was made for Task ${authority.taskId}; send this spawn again`;
    const ready = readyAttemptWorktree({ graph, authority, directory: made.path, unconfinedReported: () => unconfinedReported });
    if (!ready.ok) return `the worktree of Task ${authority.taskId} is not ready: ${ready.error}`;
  }
  return null;
}

async function reserveFromLedger(
  held: SpawnClaims,
  request: PiSpawnLifecycleRequest,
  ports: PiSpawnLifecyclePorts,
): Promise<PiSpawnRefusal | undefined> {
  const { event, cwd, sessionId, safeSessionId, admission } = request;
  const {
    parentSessions,
    emissionLaunchBridge,
    reviewWitnesses,
    durableClaimReleases,
    admissionRevision,
    graphExists,
    enterGuard,
  } = ports;
  const {
    active: orchestrationGraphActive,
    path: orchestrationGraphPath,
    spawnGraphPath,
  } = request.graph;
  const emissionEnabledItems = admission.itemAdmissions.filter(
    ({ emissionExpectation }) => emissionExpectation.kind === "emission-enabled",
  );
  if (emissionEnabledItems.length > 0) {
    enterGuard("emission-launcher-capability");
    if (event.toolName !== "subagent") {
      const reason = event.toolName === LOOM_AGY_WORKER_TOOL
        ? "Emission-enabled requests require the installed normal subagent launcher; loom_agy_worker cannot provision the emission readiness barrier."
        : "Emission-enabled requests require the installed normal subagent launcher; interactive transport cannot provision the readiness barrier.";
      return { block: true, reason };
    }
    const launcherCapability = emissionLaunchBridge.probe();
    if (launcherCapability.kind === "unavailable") {
      return {
        block: true,
        reason: `Emission-enabled spawn refused: ${launcherCapability.reason}. ` +
          "Inspect/install/reload the shared launcher before retrying; Loom will not silently send a JSON-only prompt.",
      };
    }
  }
  if (event.toolName === LOOM_AGY_WORKER_TOOL) {
    enterGuard("agy-worker-request");
    for (const { item } of admission.itemAdmissions) {
      const reason = agyWorkerRequestRefusal(item.agent, item.task);
      if (reason !== null) return { block: true, reason };
    }
  }
  const needsTaskGraphLifecycle = admission.needsTaskGraphLifecycle;

  // Reserve every lifecycle identity before task-state mutation. A roster
  // failure can now refuse the spawn without leaving executing_tasks or
  // artifact baselines claiming work began. The ids hash the tool call,
  // the batch ordinal, and the agent type — task text is deliberately
  // excluded (see `piSpawnRosterId`) — so repeated verifier/designer types in
  // one batch remain distinct without the id moving when the prompt does.
  enterGuard("subagent-tracking");
  if (safeSessionId === null) {
    return {
      block: true,
      reason: `Cannot record Loom subagent lifecycle evidence for invalid session id ${JSON.stringify(sessionId)}; refusing spawn.`,
    };
  }
  const toolCallId = event.toolCallId;
  if (typeof toolCallId !== "string" || toolCallId === "") {
    return {
      block: true,
      reason: "Cannot bind Loom subagent lifecycle cleanup without a subagent toolCallId; refusing spawn.",
    };
  }
  const existingRuntime = parentSessions.get(safeSessionId);
  if (existingRuntime?.spawnReservations.has(toolCallId) ||
      existingRuntime?.issuedWriteGrants.has(toolCallId)) {
    return {
      block: true,
      reason: `Duplicate Pi subagent toolCallId ${JSON.stringify(toolCallId)} in session ${safeSessionId}; refusing spawn.`,
    };
  }
  type SpawnLifecycleState = PiSpawnLifecycleAssociation & Readonly<{
    dispatchTaskExecutionSpawn: TaskExecutionSpawn;
    /** The child prompt carrying this slot's write grant, once injected. */
    grantedTask: string | null;
    reviewAuthority: PiReviewAttemptAuthority | null;
  }>;
  let spawnLifecycle: readonly SpawnLifecycleState[] = Object.freeze(
    associatePiSpawnLifecycle(admission.itemAdmissions, toolCallId).map((association) => Object.freeze({
      ...association,
      dispatchTaskExecutionSpawn: association.admission.taskExecutionSpawn,
      grantedTask: null,
      reviewAuthority: null,
    })),
  );
  const replaceLifecycleState = (replacement: SpawnLifecycleState): void => {
    spawnLifecycle = Object.freeze(spawnLifecycle.map((state) =>
      state.slot === replacement.slot ? replacement : state));
  };
  const emissionLaunchOf = (state: SpawnLifecycleState) =>
    reservedReviewerEmissionLaunch(state.admission.emissionExpectation, event.input, state.slot);
  // Every capability taken so far, and the run binding a debt record names.
  let claims: SpawnClaims = held;
  let orchestrationRunBinding: SessionRunBinding | null = null;
  let specCheckAuthority: PiSpecCheckAttemptAuthority | null = null;
  const releasePorts: SpawnClaimReleasePorts = Object.freeze({
    ...durableClaimReleases(safeSessionId),
    removeStagedLaunches: () => emissionLaunchBridge.removeToolCall(safeSessionId, toolCallId),
    restorePrompt: (slot: number, originalTask: string) => replacePiSpawnTask(event.input, slot, originalTask),
    retractWitnessRun: (binding: SessionRunBinding) => reviewWitnesses.retract(safeSessionId, binding),
    withdrawAttemptClaim: withdrawPiAttemptClaim,
    removeAgentWorktree: ({ slot, path, mainTree, declaredCwd }) => {
      replacePiSpawnCwd(event.input, slot, declaredCwd);
      const leftover = removeWorktree(mainTree, path);
      if (leftover !== null) throw new Error(leftover);
    },
  });
  const rollbackLabel = (step: SpawnRollbackStep): string => spawnRollbackStepLabel(step, toolCallId);
  // Record a claim in the ledger; a refusal, with whatever it left unowned
  // already released, propagates to the rollback below. A capability its
  // failed compensation orphaned is owned by no ledger, so the session keeps
  // it as debt that settlement and shutdown retry.
  const claim = async (taken: SpawnClaim): Promise<void> => {
    const claimed = await claimOrCompensate(claims, taken, rollbackLabel, releasePorts);
    if (!claimed.ok) {
      if (claimed.error.orphaned !== null) parentSessions.addOrphanedClaim(safeSessionId, claimed.error.orphaned);
      throw new Error(claimed.error.reason);
    }
    claims = claimed.value;
  };
  const rollbackLifecycle = async (): Promise<readonly string[]> => {
    const { errors, releases } = await releaseSpawnClaims(claims, rollbackLabel, releasePorts);
    const debt = remainingSpawnDebt(claims, releases, {
      sessionId: safeSessionId,
      needsTaskGraphLifecycle,
      graphActiveAtSpawn: orchestrationGraphActive,
      orchestrationRunBinding,
    });
    parentSessions.retainWriteGrantDebt(safeSessionId, toolCallId, debt.grants);
    parentSessions.retainSpawnCleanupDebt(safeSessionId, toolCallId, debt.reservation);
    return errors;
  };
  // The batch registers in the graph its items declared, whatever worktrees they are given below.
  const registrationCwd = spawnGraphPath === null ? undefined : piSpawnCwd(event.input, 0, cwd);
  // Observe the graph's agents before this prospective batch writes its own
  // roster rows (ADR-0123). Those rows prove only that admission is in
  // progress: untyped and hosted by this live parent, read afterwards they
  // would hold every older unclaimed reservation for as long as the batch
  // runs, so a reservation stranded by a dead process would wait on its retry.
  const graphAgents: GraphAgentsObservation | undefined =
    orchestrationGraphActive && spawnLifecycle.some(({ admission }) =>
      admission.taskExecutionSpawn.kind === "implementation")
      ? observeGraphAgents(orchestrationGraphPath)
      : undefined;
  try {
    mkdirSync(subagentDir(), { recursive: true, mode: 0o700 });
    for (const state of spawnLifecycle) {
      // Claim before acquiring: the entry is owed from the moment markActive
      // may write it, so neither markActive's own failure nor building the
      // item can leave an active entry the rollback does not know. Removing
      // an entry that was never written is a no-op. The debt shape of a
      // roster entry carries no role authority: none is committed until the
      // whole reservation is.
      await claim({
        kind: "roster-entry",
        item: legacyReservationItem(
          { rosterId: state.rosterId, emissionLaunch: emissionLaunchOf(state), kind: state.dispatchTaskExecutionSpawn.kind },
          state.admission.item.agent,
          extractTaskId(state.admission.item.task),
        ),
      });
      // This parent process hosts the entry until its subagent call settles:
      // a parent that dies leaves an entry judged gone, never one held forever (ADR-0123).
      await fsSessionRegistry.markActive(safeSessionId, state.rosterId, currentHostIdentity());
    }
    if (needsTaskGraphLifecycle && graphExists(orchestrationGraphPath)) {
      await claim({ kind: "pointer-lease", pointer: await bindSessionTaskGraphPointer(safeSessionId, orchestrationGraphPath) });
    }
    // Bind every Loom-owned Pi native spawn identity to the exact issued
    // request before the harness can dispatch the batch. The durable run
    // directory, not the in-memory lifecycle map below, owns capture
    // authority for both Pi and Claude. Each correlator claims its request
    // attempt; the claim is owed until dispatch, so a refusal below withdraws
    // it and the request stays spawnable.
    orchestrationRunBinding = await recordPiSpawnCorrelators(
      spawnLifecycle.map(({ admission }) => admission),
      spawnLifecycle.map(({ rosterId }) => rosterId),
      safeSessionId,
      event.input,
      (attemptClaim) => claim({ kind: "request-attempt", claim: attemptClaim }),
    );
    // The first exact standalone spawn makes its run current for the root;
    // a retry of the same run never reorders it. A run this spawn newly made
    // current is a claim: a later refusal retracts it, so the root's current
    // run is never one no dispatched spawn can witness.
    if (orchestrationRunBinding !== null &&
        spawnLifecycle.some(({ admission }) => hasStandaloneReviewContext(admission.item.task)) &&
        reviewWitnesses.touch(safeSessionId, orchestrationRunBinding) === "bound") {
      await claim({ kind: "witness-run", binding: orchestrationRunBinding });
    }
    const unboundSpecChecks = orchestrationRunBinding === null
      ? spawnLifecycle.filter(({ admission }) => admission.item.agent === "spec-check-invoker")
      : [];
    if (orchestrationGraphActive && unboundSpecChecks.length > 0) {
      if (unboundSpecChecks.length !== 1) {
        throw new Error("a protected Pi spawn may reserve exactly one unbound spec-check slot");
      }
      const manager = StateManager.fromLocalSession(safeSessionId);
      if (manager === null) throw new Error("protected Pi spec-check spawn has no TaskGraph authority");
      specCheckAuthority = currentPiSpecCheckAuthority(manager.load());
      if (specCheckAuthority === null) {
        throw new Error("protected Pi spec-check spawn lacks exact current Wave slot/attempt authority");
      }
    }
    const unboundReviewers = orchestrationRunBinding === null
      ? spawnLifecycle.filter(({ admission }) =>
          isReviewAgent(admission.item.agent) && admission.taskExecutionSpawn.kind !== "standalone")
      : [];
    if (orchestrationGraphActive && unboundReviewers.length > 0) {
      const manager = StateManager.fromLocalSession(safeSessionId);
      if (manager === null) throw new Error("protected Pi reviewer spawn has no TaskGraph authority");
      const reviewGraph = manager.load();
      spawnLifecycle = Object.freeze(spawnLifecycle.map((state) => {
        const { item, taskExecutionSpawn } = state.admission;
        if (!isReviewAgent(item.agent) || taskExecutionSpawn.kind === "standalone") return state;
        const taskId = extractTaskId(item.task);
        const authority = taskId === null ? null : currentPiReviewAuthority(reviewGraph, item.agent, taskId);
        if (authority === null) {
          throw new Error(`protected Pi reviewer ${item.agent} lacks exact current Task/Review Run authority`);
        }
        return Object.freeze({ ...state, reviewAuthority: authority });
      }));
    }
    // A project may give each attempt a worktree of its own (ADR-0167). Pi
    // makes none, and a child's grant and launch are bound to the directory it
    // starts in, so Loom makes them here; they are prepared once the attempts
    // are registered. The worktree is claimed before its item is changed.
    const implementations = spawnLifecycle.filter(({ admission }) => admission.taskExecutionSpawn.kind === "implementation");
    const graph = orchestrationGraphActive && implementations.length > 0 ? StateManager.fromPath(orchestrationGraphPath) : null;
    const mainTree = graph === null ? null : orThrow(isolatingMainTree(graph));
    if (mainTree !== null) {
      if (!isRecord(event.input)) throw new Error("Pi implementation input became malformed before its worktrees were made");
      for (const { slot } of implementations) {
        const path = orThrow(makeAgentWorktree(mainTree, ".pi", randomUUID()));
        const declaredCwd = piSpawnItem(event.input, slot).cwd;
        await claim({ kind: "agent-worktree", worktree: { slot, path, mainTree, declaredCwd } });
        replacePiSpawnCwd(event.input, slot, path);
      }
    }
    // Implementation items get the classic whole-session capability bound
    // to their task-graph Task ID. Phase/panel agents (non-implementation)
    // get a SCOPED capability bound to their prompt-derived artifact dirs
    // (".claude/specs/{slug}/", ".claude/plans/", panel candidate dirs) —
    // the Pi analogue of the phase-agent write exemption Claude Code gets
    // via subagent PIDs, and the capability the phase templates promise.
    // Read-only spawns (standalone reviews, verifiers, panel judges,
    // decompose, spec-check) get nothing even when their prompts NAME
    // artifact paths — a judge's candidate paths are reads, not write
    // scope. And OUTSIDE orchestration nobody gets one at all:
    // block-direct-edits allows every edit when no task graph exists, so
    // a grant would authorize nothing that was not already permitted,
    // while its Task ID requirement refused the spawn outright.
    const grantPlan = planPiWriteGrants(
      spawnLifecycle.map(({ admission }) => admission.item),
      spawnLifecycle.map(({ admission }) => admission.taskExecutionSpawn),
      orchestrationGraphActive,
    );
    if (!grantPlan.ok) throw new Error(grantPlan.error);
    if (grantPlan.requirements.length !== spawnLifecycle.length) {
      throw new Error("Pi write-grant plan lost its structural spawn association");
    }
    for (const [slot, requirement] of grantPlan.requirements.entries()) {
      if (requirement.kind === "none") continue;
      const state = spawnLifecycle[slot];
      if (state === undefined || state.slot !== slot) {
        throw new Error(`Pi write-grant slot ${slot + 1} lost its admitted spawn association`);
      }
      const item = state.admission.item;
      // The child records its ledger facts into THIS parent session's ledger,
      // under the epoch of its grant identity and this item's agent type
      // (AD-8, FR-032); the address travels inside the MAC-bound grant.
      const agentType = parseAgentType(item.agent);
      if (agentType === null) {
        throw new Error(`Pi write-grant slot ${slot + 1} agent ${JSON.stringify(item.agent)} cannot address an evidence epoch`);
      }
      const grant = issuePiWriteGrant({
        agent: item.agent,
        taskId: requirement.taskId,
        cwd: piSpawnCwd(event.input, slot, cwd),
        taskGraphPath: orchestrationGraphPath,
        evidenceLedger: { sessionId: safeSessionId, agentType },
        ...(requirement.kind === "scoped" ? { scopeDirs: requirement.scopeDirs } : {}),
      });
      // Claim the issued token for its slot before prompt injection can
      // fail. If immediate revocation also fails, the rollback retries this
      // exact grant instead of orphaning a sibling's.
      await claim({ kind: "write-grant", grant: { slot, token: grant.token } });
      const task = await injectPiWriteGrantWithRevocation(item.task, grant, slot);
      replaceLifecycleState(Object.freeze({ ...state, grantedTask: task }));
    }
    // Mutate before task-state validation. Rollback restores prompts and
    // revokes grants, leaving no post-validation operation that can fail
    // after executing_tasks/baselines have committed. Each rewrite is claimed
    // before the prompt changes, so a refusal or a failed write still plans
    // its restore.
    for (const state of spawnLifecycle) {
      if (state.grantedTask === null) continue;
      await claim({ kind: "grant-injection", rewrite: { slot: state.slot, originalTask: state.admission.item.task } });
      replacePiSpawnTask(event.input, state.slot, state.grantedTask);
    }
    spawnLifecycle = Object.freeze(spawnLifecycle.map((state) => {
      const spawn = state.admission.taskExecutionSpawn;
      if (spawn.kind !== "implementation") return state;
      if (!isRecord(event.input)) {
        throw new Error("Pi implementation input became malformed before dispatch registration");
      }
      const prompt = piSpawnItem(event.input, state.slot).task;
      if (typeof prompt !== "string") {
        throw new Error(`Pi implementation spawn item ${state.slot + 1} lost its child-visible prompt`);
      }
      return Object.freeze({
        ...state,
        dispatchTaskExecutionSpawn: Object.freeze({ ...spawn, prompt }),
      });
    }));

    const launchExpectations = spawnLifecycle.flatMap((state): readonly PiEmissionLaunchExpectation[] => {
      const expectation = state.admission.emissionExpectation;
      if (expectation.kind !== "emission-enabled") return [];
      if (!isRecord(event.input)) {
        throw new Error("Pi emission input became malformed before launcher provisioning");
      }
      const finalTask = piSpawnItem(event.input, state.slot).task;
      if (typeof finalTask !== "string") {
        throw new Error(`Pi emission spawn item ${state.slot + 1} lost its final child task`);
      }
      return [Object.freeze({
        slot: piSubagentLaunchSlot(event.input, state.slot),
        agent: state.admission.item.agent,
        task: finalTask,
        cwd: piSpawnCwd(event.input, state.slot, cwd),
        expectation,
      })];
    });
    // Every admitted batch is staged, with or without emission launches: the
    // launcher port judges each of its children against the Admission
    // Revision when the child is about to start (loom#226).
    const staged = emissionLaunchBridge.stage(
      Object.freeze({ sessionId: safeSessionId, toolCallId, admittedAt: admissionRevision }),
      launchExpectations,
    );
    if (!staged.ok) throw new Error(staged.reason);
    await claim({ kind: "staged-launches" });
  } catch (error) {
    const cleanupErrors = await rollbackLifecycle();
    return {
      block: true,
      reason: `Cannot record Loom subagent lifecycle evidence; refusing spawn: ${describeCause(error)}${cleanupFailureSuffix(cleanupErrors)}`,
    };
  }

  enterGuard("validate-task-execution");
  let taskRegistration;
  try {
    const executionMode = piTaskExecutionMode(event.toolName, event.input);
    taskRegistration = orchestrationGraphActive
      ? await registerTaskExecutionBatch(
          spawnLifecycle.map(({ dispatchTaskExecutionSpawn }) => dispatchTaskExecutionSpawn),
          executionMode,
          graphAgents,
          registrationCwd,
        )
      : NOTHING_REGISTERED;
  } catch (error) {
    const cleanupErrors = await rollbackLifecycle();
    throw new Error(
      `${describeCause(error)}${cleanupFailureSuffix(cleanupErrors)}`,
      error instanceof Error ? { cause: error } : undefined,
    );
  }
  if (taskRegistration.kind === "block") {
    const cleanupErrors = await rollbackLifecycle();
    return { block: true, reason: `${taskRegistration.message}${cleanupFailureSuffix(cleanupErrors)}` };
  }
  const alignment = orchestrationGraphActive
    ? alignPiImplementationAuthorities(
        spawnLifecycle.map(({ admission }) => admission.item),
        spawnLifecycle.map(({ dispatchTaskExecutionSpawn }) => dispatchTaskExecutionSpawn),
        taskRegistration.authorities,
      )
    : {
        ok: true as const,
        authoritiesBySlot: Object.freeze(spawnLifecycle.map(() => null)),
      };
  // A registered batch that cannot be aligned unwinds in one fixed order:
  // the task-state registration first, then every lifecycle claim.
  const refuseRegisteredBatch = async (
    authorities: readonly ImplementationAttemptAuthority[],
    problem: string,
  ): Promise<PiSpawnRefusal> => {
    const registrationRollback = await rollbackTaskExecutionRegistration(
      authorities,
      registrationCwd,
    );
    const cleanupErrors = await rollbackLifecycle();
    return {
      block: true,
      reason: `BLOCKED: ${problem}${cleanupFailureSuffix([
        ...(registrationRollback.kind === "block" ? [registrationRollback.message] : []),
        ...cleanupErrors,
      ])}`,
    };
  };
  if (!alignment.ok) return refuseRegisteredBatch(taskRegistration.authorities, alignment.error);
  if (alignment.authoritiesBySlot.length !== spawnLifecycle.length) {
    return refuseRegisteredBatch(
      taskRegistration.authorities,
      "implementation authority alignment lost its structural spawn association",
    );
  }
  const [isolated] = claims.agentWorktrees;
  const sandbox = isolated === undefined ? null : findSandbox();
  const unconfinedReported = reportUnconfined(sandbox === null || sandbox.ok ? null : sandbox.error);
  const unready = readyBatchWorktrees(taskRegistration.runsIn, orchestrationGraphPath, alignment.authoritiesBySlot, claims.agentWorktrees, unconfinedReported);
  if (unready !== null) return refuseRegisteredBatch(taskRegistration.authorities, unready);
  // Asked in a prepared worktree: the settings there may lack what the main tree's ignored file says.
  if (isolated !== undefined && !unconfinedReported) reportUnconfined(childShellFault(isolated.path));
  // Parse every slot's role claims at the producer: a contradictory slot
  // refuses the registered batch here, never at settlement.
  const reservedItem = (state: SpawnLifecycleState): DomainResult<PiSpawnReservationItem, string> => {
    const slot = parseReservedSlot({
      agentType: state.admission.item.agent,
      taskId: extractTaskId(state.admission.item.task),
      implementationAuthority: alignment.authoritiesBySlot[state.slot] ?? null,
      reviewAuthority: state.reviewAuthority,
      specCheckAuthority: state.admission.item.agent === "spec-check-invoker" ? specCheckAuthority : null,
    });
    if (!slot.ok) return slot;
    return reservationItemOf(
      { rosterId: state.rosterId, emissionLaunch: emissionLaunchOf(state), kind: state.dispatchTaskExecutionSpawn.kind },
      slot.value,
    );
  };
  const items: PiSpawnReservationItem[] = [];
  for (const state of spawnLifecycle) {
    const item = reservedItem(state);
    if (!item.ok) return refuseRegisteredBatch(taskRegistration.authorities, item.error);
    items.push(item.value);
  }
  const sessionRuntime = parentSessions.runtimeFor(safeSessionId);
  if (claims.grants.length > 0) {
    sessionRuntime.issuedWriteGrants.set(toolCallId, claims.grants);
  }
  sessionRuntime.spawnReservations.set(toolCallId, Object.freeze({
    sessionId: safeSessionId,
    needsTaskGraphLifecycle,
    graphActiveAtSpawn: orchestrationGraphActive,
    orchestrationRunBinding,
    pointerBinding: claims.pointer,
    items: Object.freeze(items),
  }));
  return undefined;
}
