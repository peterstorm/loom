/**
 * Replacing an active Wave Gate run. Two pure protected-state transitions —
 * restart after every outstanding reviewer slot exhausted its final attempt,
 * and orphan recovery after the shell proved the authoritative Run Directory
 * absent — each produce the next TaskGraph plus the replacement run's exact
 * registration. The shell re-derives the transition under the state lock and
 * compares registrations with the matching `same…Registration` predicate.
 * A replacement is a new Wave Gate registration and issues the current Wave
 * reviewer protocol (v6, ADR-0182) whatever its predecessor issued.
 *
 * A restart carries every accepted reviewer slot of a same-protocol
 * predecessor into the replacement by reference (ADR-0089) and records the
 * plan in the registration; only spec-check and the exhausted slots are
 * reissued. A predecessor under another protocol carries nothing, so no
 * reviewer straddles two protocols. A restart's replacement inherits the
 * predecessor's narrowed reviews (ADR-0094), so each reissued slot keeps the
 * roster it was issued under, except where the plan or the Task's files are no
 * longer the ones the narrowed review rests on (loom#237, loom#551): that Task
 * is issued whole. Orphan
 * recovery always reissues every request in full: the predecessor's Run
 * Directory, and the registration that named its narrowing, are gone.
 */
import type { ReviewRunSlotAuthority, Task, TaskGraph } from "../types";
import { captureKey } from "./harness-capture";
import { canonicalStructuralEquals, parseArtifactDigest, parseOrchestrationRunId } from "./orchestration-contract";
import { REVIEWER_PROTOCOL_V6 } from "./reviewer-contract";
import { resetWaveGateReviewAuthority } from "./wave-gate-registration";
import type { RegisteredWaveGateProgram } from "./wave-gate-program";
import { waveGateAuthorityDigest, waveRunRosterProblem } from "./wave-review-authority";
import { registeredIssuance } from "./wave-review-carry-plan";
import { planRestartCarry, type RestartCarryObservation, type TaskNotCarried } from "./wave-review-carry";

export type { RestartCarryObservation, TaskNotCarried } from "./wave-review-carry";

type ReplacementRefusal = Readonly<{ ok: false; message: string }>;

function replacementWaveGate(
  resetGraph: TaskGraph,
  wave: number,
  taskIds: readonly string[],
  nextRunId: string,
  nextRunsRoot: string,
): ReplacementRefusal | Readonly<{
  ok: true;
  active: NonNullable<TaskGraph["active_wave_gate"]>;
}> {
  const authorityDigest = waveGateAuthorityDigest(wave, taskIds, resetGraph);
  const parsedNextRunId = parseOrchestrationRunId(nextRunId);
  const parsedAuthorityDigest = parseArtifactDigest(authorityDigest);
  if (!parsedNextRunId.ok) return { ok: false, message: parsedNextRunId.error.message };
  if (!parsedAuthorityDigest.ok) return { ok: false, message: parsedAuthorityDigest.error.message };
  return {
    ok: true,
    active: Object.freeze({
      schemaVersion: 1,
      kind: "active-wave-gate",
      runId: parsedNextRunId.value,
      wave,
      authorityDigest: parsedAuthorityDigest.value,
      revision: 0,
      runsRoot: nextRunsRoot,
      terminalOutcome: null,
    }),
  };
}

export type WaveGateRestartPreparation = Readonly<{
  graph: TaskGraph;
  registration: RegisteredWaveGateProgram;
  exhaustedSlots: readonly string[];
  /** Each reviewed Task this restart issues in full, and why it carried
   *  nothing. Reported by the restart, never recorded in the registration. */
  notCarried: readonly TaskNotCarried[];
}>;

export type WaveGateRestartResult =
  | Readonly<{ ok: true; value: WaveGateRestartPreparation }>
  | ReplacementRefusal;

/**
 * Pure protected-state transition for replacing one exhausted Wave review run.
 * Existing findings survive as prior findings; only packet-bound evidence is
 * invalidated. Review Generation stays stable because implementation bytes did
 * not change; fresh packet, epoch, and Run identities reject stale transcripts.
 * `exhaustedAttempts` holds the capture keys the shell proved terminally
 * rejected at attempt 2. `carry` is what the shell observed for the carry
 * decision: a Task carries its accepted evidence only when the observation
 * proves nothing it judged has changed, and is reset otherwise.
 */
export function prepareExhaustedWaveGateRestart(
  graph: TaskGraph,
  previousRunId: string,
  previous: RegisteredWaveGateProgram,
  nextRunId: string,
  nextRunsRoot: string,
  exhaustedAttempts: ReadonlySet<string>,
  carry: RestartCarryObservation,
): WaveGateRestartResult {
  const wave = previous.input.wave;
  if (wave === null || graph.current_phase !== "execute" || graph.current_wave !== wave) {
    return { ok: false, message: "Wave Gate restart requires exact protected execute/current_wave authority" };
  }
  const active = graph.active_wave_gate;
  if (active === undefined || active.runId !== previousRunId || active.wave !== wave ||
      active.authorityDigest !== previous.authorityDigest || active.terminalOutcome !== null) {
    return { ok: false, message: "the previous run no longer owns exact active Wave Gate authority" };
  }
  const epoch = graph.wave_review_epoch;
  if (epoch === undefined || epoch.runId !== active.runId || epoch.wave !== wave) {
    return { ok: false, message: "the previous run has no exact active Wave review epoch" };
  }
  const waveTasks = graph.tasks.filter((task) => previous.taskIds.includes(task.id));
  if (waveTasks.length !== previous.taskIds.length) {
    return { ok: false, message: "the previous Wave Gate task authority no longer matches the protected graph" };
  }
  // Each bound run with the slot authority it carries: a run without one is
  // refused here, never read as "no outstanding reviewers".
  const outstanding: Readonly<{ task: Task; slot: ReviewRunSlotAuthority }>[] = [];
  for (const task of waveTasks) {
    const run = task.review_run;
    if (run === undefined) continue;
    if (run.head_sha !== epoch.batchEpoch ||
        waveRunRosterProblem(graph, previous.schemaVersion, task, run, registeredIssuance(previous, task.id)) !== null ||
        run.slot_authority === undefined) {
      return { ok: false, message: `task ${task.id} Review Packet is not bound to the active epoch and exact reviewer roster` };
    }
    outstanding.push(...run.slot_authority
      .filter((slot) => !run.evidence.some(({ agent }) => agent === slot.agent))
      .map((slot) => ({ task, slot })));
  }
  if (outstanding.length === 0) {
    return { ok: false, message: "the active Wave Gate has no outstanding reviewer slots to restart" };
  }
  const nonExhausted = outstanding.filter(({ slot }) =>
    slot.attempted !== 2 || !exhaustedAttempts.has(captureKey(slot.slot_id, 2)));
  if (nonExhausted.length > 0) {
    return {
      ok: false,
      message: `Wave Gate restart refused before final-attempt rejection for: ${nonExhausted.map(({ task, slot }) => `${task.id}/${slot.agent}`).join(", ")}`,
    };
  }
  const plan = planRestartCarry({ graph, previousRunId, previous, protocol: REVIEWER_PROTOCOL_V6, observation: carry });
  const carried = plan.carry;
  const carriedRunTaskIds = new Set((carried?.carried ?? [])
    .flatMap((entry) => (entry.kind === "accepted-slots" ? [entry.taskId] : [])));
  const resetGraph = resetWaveGateReviewAuthority(graph, previous.taskIds, carriedRunTaskIds);
  const replacement = replacementWaveGate(resetGraph, wave, previous.taskIds, nextRunId, nextRunsRoot);
  if (!replacement.ok) return replacement;
  const exhaustedSlots = Object.freeze(outstanding.map(({ task, slot }) => `${task.id}/${slot.agent}`));
  const registration: RegisteredWaveGateProgram = Object.freeze({
    schemaVersion: 2,
    reviewerProtocol: REVIEWER_PROTOCOL_V6,
    kind: "wave-gate",
    input: Object.freeze({ wave }),
    taskIds: previous.taskIds,
    authorityDigest: replacement.active.authorityDigest,
    restart: Object.freeze({ previousRunId, exhaustedSlots, ...(carried === undefined ? {} : { carry: carried }) }),
    ...plan.narrowing,
  });
  const nextGraph: TaskGraph = {
    ...resetGraph,
    active_wave_gate: replacement.active,
  };
  return {
    ok: true,
    value: Object.freeze({
      graph: nextGraph,
      registration,
      exhaustedSlots,
      notCarried: plan.notCarried,
    }),
  };
}

/** The registration identity both replacement predicates share: schema and
 *  issued reviewer protocol, wave, authority, the ordered Task roster and the
 *  narrowed reviews (ADR-0094). Each replacement kind compares its own audit
 *  on top, so the two predicates guard the re-derive-under-lock seam with the
 *  same strictness. */
function sameReplacementRegistration(left: RegisteredWaveGateProgram, right: RegisteredWaveGateProgram): boolean {
  return left.schemaVersion === right.schemaVersion && canonicalStructuralEquals(left.reviewerProtocol, right.reviewerProtocol) &&
    left.input.wave === right.input.wave && left.authorityDigest === right.authorityDigest &&
    canonicalStructuralEquals(left.taskIds, right.taskIds) &&
    canonicalStructuralEquals(left.narrowedReviews ?? null, right.narrowedReviews ?? null);
}

/** Restart registrations agree on the shared replacement identity and the
 *  exact restart audit (predecessor, ordered exhausted slots and carry plan). */
export function sameRestartRegistration(left: RegisteredWaveGateProgram, right: RegisteredWaveGateProgram): boolean {
  return sameReplacementRegistration(left, right) &&
    left.restart?.previousRunId === right.restart?.previousRunId &&
    canonicalStructuralEquals(left.restart?.exhaustedSlots ?? [], right.restart?.exhaustedSlots ?? []) &&
    canonicalStructuralEquals(left.restart?.carry ?? null, right.restart?.carry ?? null);
}

export type OrphanedWaveGateRecoveryExpectation = Readonly<{
  runId: string;
  wave: number;
  authorityDigest: string;
}>;

export type OrphanedWaveGateRecoveryPreparation = Readonly<{
  graph: TaskGraph;
  registration: RegisteredWaveGateProgram;
}>;

export type OrphanedWaveGateRecoveryResult =
  | Readonly<{ ok: true; value: OrphanedWaveGateRecoveryPreparation }>
  | ReplacementRefusal;

/** Pure state transition for replacing an active Wave Gate whose authoritative
 * Run Directory has been proven absent by the shell. Packet-bound evidence is
 * retired, accepted findings are materialized, and every durable finding,
 * refutation, resolution, and review generation survives unchanged.
 * `authoritativeRunsRoot` is the shell-resolved (absolute, normalized) runs
 * root; the retired Run Directory is its direct child named by the run ID. */
export function prepareOrphanedWaveGateRecovery(
  graph: TaskGraph,
  expected: OrphanedWaveGateRecoveryExpectation,
  authoritativeRunsRoot: string,
  nextRunId: string,
  nextRunsRoot: string,
): OrphanedWaveGateRecoveryResult {
  const active = graph.active_wave_gate;
  if (graph.current_phase !== "execute" || graph.current_wave !== expected.wave ||
      active === undefined || active.terminalOutcome !== null || active.runId !== expected.runId ||
      active.wave !== expected.wave || active.authorityDigest !== expected.authorityDigest ||
      (active.runsRoot !== undefined && active.runsRoot !== authoritativeRunsRoot)) {
    return { ok: false, message: "orphan recovery requires the exact protected active run ID, wave, authority digest, and runs root" };
  }
  if (nextRunId === expected.runId) {
    return { ok: false, message: "orphan recovery requires a distinct replacement run identity" };
  }
  if ((graph.orphaned_wave_gate_history ?? []).some(({ runId }) => runId === active.runId)) {
    return { ok: false, message: `active Wave Gate run ${active.runId} already has a retirement audit record` };
  }
  const taskIds = Object.freeze(graph.tasks.filter(({ wave }) => wave === expected.wave).map(({ id }) => id));
  if (taskIds.length === 0) return { ok: false, message: `active Wave ${expected.wave} has no protected tasks` };

  const resetGraph = resetWaveGateReviewAuthority(graph, taskIds);
  const replacement = replacementWaveGate(resetGraph, expected.wave, taskIds, nextRunId, nextRunsRoot);
  if (!replacement.ok) return replacement;

  const retirement = Object.freeze({
    schemaVersion: 1 as const,
    kind: "orphaned-wave-gate-retirement" as const,
    runId: active.runId,
    wave: active.wave,
    authorityDigest: active.authorityDigest,
    revision: active.revision,
    reason: "authoritative-run-directory-missing" as const,
    runsRoot: authoritativeRunsRoot,
    runDirectory: `${authoritativeRunsRoot.replace(/\/+$/, "")}/${active.runId}`,
    replacementRunId: replacement.active.runId,
    replacementAuthorityDigest: replacement.active.authorityDigest,
  });
  const registration: RegisteredWaveGateProgram = Object.freeze({
    schemaVersion: 2,
    reviewerProtocol: REVIEWER_PROTOCOL_V6,
    kind: "wave-gate",
    input: Object.freeze({ wave: expected.wave }),
    taskIds,
    authorityDigest: replacement.active.authorityDigest,
    orphanRecovery: Object.freeze({
      previousRunId: active.runId,
      previousAuthorityDigest: active.authorityDigest,
    }),
  });
  const nextGraph: TaskGraph = {
    ...resetGraph,
    orphaned_wave_gate_history: Object.freeze([...(graph.orphaned_wave_gate_history ?? []), retirement]),
    active_wave_gate: replacement.active,
  };
  return {
    ok: true,
    value: Object.freeze({ graph: nextGraph, registration }),
  };
}

/** Orphan-recovery registrations agree on the shared replacement identity and
 *  the exact retired predecessor. */
export function sameOrphanRecoveryRegistration(
  left: RegisteredWaveGateProgram,
  right: RegisteredWaveGateProgram,
): boolean {
  return sameReplacementRegistration(left, right) &&
    left.orphanRecovery?.previousRunId === right.orphanRecovery?.previousRunId &&
    left.orphanRecovery?.previousAuthorityDigest === right.orphanRecovery?.previousAuthorityDigest;
}
