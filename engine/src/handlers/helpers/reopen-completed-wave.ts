import { argumentValue } from "./cli-args";
import { StateManager } from "../../state-manager";
import { taskGraphPath } from "../../config";
import { attestationExitNote } from "../../core/attestation-mode";
import { newWaveGate, reconcileWaveBlock } from "../../core/wave-gate-model";
import { retireReopenedWaveReview } from "../../core/wave-gate-registration";
import { parseReopenRequest, type ReopenRequest } from "../../core/wave-reopening-request";
import {
  exactRevalidationTargets,
  reopenedTaskIdsOf,
  returnedTaskIds,
  returnToRevalidation,
  revalidationTargets,
} from "../../core/task-revalidation";
import { redThenGreenScope } from "../../core/proof-obligations";
import { observeReviewedWorkspace } from "./reviewed-workspace";
import { requireGraphProject } from "../../orchestration/graph-project";
import { openRunDirectory } from "../../orchestration/run-directory-handle";
import { readWaveReviewContext, waveReviewView, type WaveReviewContextAuthority } from "../../core/wave-review-authority";
import type { HookHandler, Task, TaskGraph, WaveReopeningAudit } from "../../types";

const USAGE = "Usage: helper reopen-completed-wave --runs-root <root> < exact-reopening.json";

type WaveReopeningStore = Readonly<{
  updateAndReturn<T>(
    mutate: (state: TaskGraph) => Readonly<{ state: TaskGraph; value: T }>,
  ): Promise<T>;
}>;

export type WaveReopeningProof = Readonly<{
  mode: "modern-exact-workspace-drift" | "legacy-workspace-authority-unverifiable";
  taskIds: readonly string[];
}>;

function exactIds(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((id, index) => id === right[index]);
}

/** Pure, conservative evidence check. A later pending Task is safe only when
 * it is wholly untouched: any reservation, implementation, test/proof, review,
 * packet, finding, recovery, retry, or execution evidence blocks reopening.
 * Population-time proof-boundary stamps (start_sha and artifact_baseline) are
 * planning provenance, not Task progress: populatedTask stamps them on every
 * roster Task before any work exists, so they must not refuse a documented
 * completed-Wave reopen. */
export function hasLaterWaveTaskProgress(task: Task, executingTaskIds: readonly string[]): boolean {
  return executingTaskIds.includes(task.id) ||
    task.status !== "pending" ||
    task.reserved_at !== undefined || task.active_implementation_attempt !== undefined ||
    (task.implementation_attempt_history?.length ?? 0) > 0 ||
    task.files_modified !== undefined || task.test_result !== undefined ||
    task.test_evidence !== undefined || task.new_test_observation !== undefined ||
    task.proof.state !== "pending" ||
    (task.review_status !== undefined && task.review_status !== "pending") ||
    (task.review_generation ?? 0) > 0 || task.review_run !== undefined ||
    task.accepted_review_authority !== undefined || task.review_error !== undefined ||
    task.review_evidence_failures !== undefined || task.review_prior_unassessed !== undefined ||
    (task.findings?.length ?? 0) > 0 || (task.critical_findings?.length ?? 0) > 0 ||
    (task.advisory_findings?.length ?? 0) > 0 || (task.refuted_findings?.length ?? 0) > 0 ||
    (task.resolved_findings?.length ?? 0) > 0 ||
    task.attempt_artifact_baseline !== undefined ||
    task.attempt_repository_baseline !== undefined || task.issued_review_packets !== undefined ||
    task.artifact_baseline_recovered_from !== undefined || task.recovered_artifact_writes !== undefined ||
    task.failure_reason !== undefined || (task.retry_count ?? 0) > 0;
}

export function hasLaterWaveProgress(graph: TaskGraph, reopeningWave: number): boolean {
  return graph.tasks.some((task) => task.wave > reopeningWave &&
    hasLaterWaveTaskProgress(task, graph.executing_tasks ?? []));
}

function taskContexts(
  task: Task,
  request: ReopenRequest,
  contexts: readonly WaveReviewContextAuthority[],
): readonly Extract<WaveReviewContextAuthority, { taskRun: NonNullable<WaveReviewContextAuthority["taskRun"]> }>[] {
  return contexts.filter((context): context is Extract<WaveReviewContextAuthority, { taskRun: NonNullable<WaveReviewContextAuthority["taskRun"]> }> =>
    context.runId === request.runId && context.wave === request.wave &&
    context.authorityDigest === request.authorityDigest && context.taskRun !== null &&
    context.task !== null && context.taskRun.taskId === task.id &&
    context.taskRun.generation === (task.review_generation ?? 0),
  );
}

/** Re-prove reopening authority from immutable packet contexts. Legacy packet
 * headSha is a batch epoch, not a workspace digest: it is deliberately never
 * compared with current bytes. If any completed Task lacks workspaceHeadSha,
 * byte-exact authority for the Wave is unverifiable and every completed Task
 * must be reopened for a fresh review.
 *
 * Only reviewed Tasks hold packet authority and are compared. A Task exempt
 * from Wave review (the Distill Task) is never proven drifted itself: the
 * proof names it when it names any of its siblings, because re-implemented
 * code is distilled again (`revalidationTargets`). */
export function deriveWaveReopeningProof(
  graph: TaskGraph,
  request: ReopenRequest,
  contexts: readonly WaveReviewContextAuthority[],
  observeWorkspace: (tasks: readonly Task[]) => readonly Readonly<{ taskId: string; headSha: string }>[],
): WaveReopeningProof {
  const everyWaveTask = graph.tasks.filter((task) => task.wave === request.wave);
  if (everyWaveTask.length === 0 || everyWaveTask.some((task) => task.status !== "completed")) {
    throw new Error("reopening requires every Task in the completed Wave to remain completed");
  }
  const waveTasks = waveReviewView(everyWaveTask).reviewed;
  const authorities = waveTasks.map((task) => {
    const taskAuthority = taskContexts(task, request, contexts);
    if (taskAuthority.length === 0) {
      throw new Error(`Task ${task.id} has no immutable accepted Review Packet authority for this completed run`);
    }
    return taskAuthority;
  });
  if (authorities.some((entries) => entries.some(({ taskRun }) => taskRun.workspaceHeadSha === undefined))) {
    return Object.freeze({
      mode: "legacy-workspace-authority-unverifiable",
      taskIds: returnedTaskIds(revalidationTargets(graph.tasks, waveTasks.map(({ id }) => id))),
    });
  }

  const expected = new Map<string, string>();
  for (const [index, task] of waveTasks.entries()) {
    const entries = authorities[index];
    const packet = entries[0];
    const declared = task.file_list ?? [];
    if (declared.length !== packet.task.declaredFiles.length ||
        declared.some((path, pathIndex) => path !== packet.task.declaredFiles[pathIndex])) {
      throw new Error(`Task ${task.id} current declared scope differs from the immutable Review Packet scope`);
    }
    if (entries.some((candidate) => candidate.taskRun.packetId !== packet.taskRun.packetId ||
        candidate.taskRun.workspaceHeadSha !== packet.taskRun.workspaceHeadSha)) {
      throw new Error(`Task ${task.id} has contradictory immutable Review Packet workspace authorities`);
    }
    // Unreachable by construction, kept as the narrowing TypeScript needs: the
    // legacy return above fires when ANY entry of ANY Task lacks
    // `workspaceHeadSha`, and `packet` is `entries[0]` of a non-empty `entries`
    // (`taskContexts` refused an empty one), so its head is always set here. No
    // input can reach it, so it has no behavioural test.
    if (packet.taskRun.workspaceHeadSha === undefined) {
      throw new Error(`Task ${task.id} immutable Review Packet records no workspace head`);
    }
    expected.set(task.id, packet.taskRun.workspaceHeadSha);
  }
  const observed = observeWorkspace(waveTasks);
  const observations = new Map(observed.map((observation) => [observation.taskId, observation.headSha]));
  if (observations.size !== waveTasks.length || waveTasks.some((task) => observations.get(task.id) === undefined)) {
    throw new Error("current declared-workspace bytes could not be observed for every completed Task");
  }
  const drifted = waveTasks.flatMap((task) => observations.get(task.id) !== expected.get(task.id) ? [task.id] : []);
  return Object.freeze({
    mode: "modern-exact-workspace-drift",
    taskIds: returnedTaskIds(revalidationTargets(graph.tasks, drifted)),
  });
}

/** The proof of `graph`, the State File at `statePath`, over its packets under `runsRoot` and the bytes of its own project. */
function packetReopeningProof(graph: TaskGraph, request: ReopenRequest, runsRoot: string, statePath: string): WaveReopeningProof {
  const opened = openRunDirectory(runsRoot, request.runId);
  if (!opened.ok) throw new Error(`cannot open completed Wave Run Directory: ${opened.error.message}`);
  const issued = opened.value.readIssuedRequests();
  if (!issued.ok) throw new Error(`cannot read immutable reviewer authorities: ${issued.error.message}`);
  const contexts: WaveReviewContextAuthority[] = [];
  for (const authority of issued.value) {
    if (authority.program !== "wave-gate" || authority.role === "spec-check-invoker") continue;
    const read = opened.value.readContext(authority.contextDigest);
    if (!read.ok) throw new Error(`cannot read immutable Review Packet context: ${read.error.message}`);
    const parsed = readWaveReviewContext([read.value], authority.contextDigest);
    if (parsed.kind === "corrupt") throw new Error(`immutable Review Packet context is corrupt: ${parsed.message}`);
    if (parsed.kind === "loaded") contexts.push(parsed.value);
  }
  return deriveWaveReopeningProof(graph, request, contexts, (tasks) => observeReviewedWorkspace(tasks, requireGraphProject(statePath).root));
}

export function reopenCompletedWave(
  graph: TaskGraph,
  request: ReopenRequest,
  proof: WaveReopeningProof,
): TaskGraph {
  if (graph.current_phase !== "execute" || graph.current_wave !== request.wave + 1 || graph.active_wave_gate !== undefined) {
    throw new Error("reopening requires execute phase, current_wave exactly wave + 1, and no active Wave Gate");
  }
  if (hasLaterWaveProgress(graph, request.wave)) {
    throw new Error("reopening refuses because a later-Wave Task has progress evidence");
  }
  const waveTasks = graph.tasks.filter((task) => task.wave === request.wave);
  if (waveTasks.length === 0 || waveTasks.some((task) => task.status !== "completed")) {
    throw new Error("reopening proof requires every Task in the completed Wave to remain completed");
  }
  const waveTaskIds = new Set(waveTasks.map(({ id }) => id));
  if (new Set(proof.taskIds).size !== proof.taskIds.length) {
    throw new Error("reopening proof Task IDs must be unique");
  }
  const foreignProofTask = proof.taskIds.find((taskId) => !waveTaskIds.has(taskId));
  if (foreignProofTask !== undefined) {
    throw new Error(
      `reopening proof Task ${foreignProofTask} does not belong to completed Wave ${request.wave}`,
    );
  }
  // The proof is the whole returned set. The engine-derived one already names
  // the Wave's Distill Task with any sibling; a hand-built proof that leaves it
  // standing is refused, never swept silently past the operator's exact payload.
  const returned = exactRevalidationTargets(graph.tasks, proof.taskIds);
  if (!returned.ok) {
    throw new Error(`reopening proof must also name the Wave's Distill Task ${returned.error.join(", ")}: re-implemented code is distilled again`);
  }
  // Every proof id is a Task of the Wave, so the proof returns none only when it names none.
  const reopenedIds = reopenedTaskIdsOf(returned.value);
  if (reopenedIds === null) throw new Error("reopening proof requires at least one completed-Wave Task ID");
  const completed = (graph.wave_gate_history ?? []).find((entry) => entry.runId === request.runId);
  if (completed === undefined || completed.wave !== request.wave || completed.authorityDigest !== request.authorityDigest) {
    throw new Error("reopening requires the exact completed run/wave/authority receipt");
  }
  if (!exactIds(request.taskIds, proof.taskIds)) {
    throw new Error(`reopening taskIds must exactly equal engine-derived ${proof.mode}: ${proof.taskIds.join(", ") || "none"}`);
  }
  const audit: WaveReopeningAudit = Object.freeze({
    schemaVersion: 1,
    kind: "completed-wave-reopened-for-review-integrity",
    proofMode: proof.mode,
    runId: completed.runId,
    wave: completed.wave,
    authorityDigest: completed.authorityDigest,
    completionReceipt: completed.completionReceipt,
    // The payload names the Distill Task too, so the audit says which ids
    // returned with a sibling and were never judged by the proof itself.
    ...reopenedIds,
  });
  const scope = redThenGreenScope(graph.verification_manifest, graph.acceptance_contracts ?? []);
  const tasks = graph.tasks.map((task) => proof.taskIds.includes(task.id) ? returnToRevalidation(task, scope) : task);
  const gate = {
    ...(graph.wave_gates[String(request.wave)] ?? newWaveGate()),
    impl_complete: false,
    tests_passed: null,
    reviews_complete: false,
  };
  // The reopened run joins the retired runs the Wave's next start succeeds:
  // its unchanged Tasks keep their acceptances, and that start carries each one
  // whose subject is still unchanged (ADR-0091).
  return retireReopenedWaveReview({
    ...graph,
    current_wave: request.wave,
    tasks,
    wave_gates: reconcileWaveBlock({ ...graph.wave_gates, [String(request.wave)]: gate }, tasks, undefined, request.wave),
    wave_gate_history: (graph.wave_gate_history ?? []).filter((entry) => entry.runId !== request.runId),
    wave_reopening_history: [...(graph.wave_reopening_history ?? []), audit],
    wave_review_epoch: undefined,
    spec_check: undefined,
  }, completed);
}

type WaveReopeningCommit =
  | Readonly<{ kind: "already-committed"; proof: WaveReopeningProof }>
  /** `exits` says which reopened Tasks left attestation mode, or is empty. */
  | Readonly<{ kind: "committed"; proof: WaveReopeningProof; exits: string }>;

/** What the operator reads of a committed or replayed reopening of `wave`. */
export const waveReopeningMessage = (wave: number, commit: WaveReopeningCommit): string =>
  commit.kind === "already-committed"
    ? "completed Wave reopening already committed"
    : `reopened Wave ${wave} (${commit.proof.mode}); refresh review evidence for ${commit.proof.taskIds.join(", ")}` +
      (commit.exits === "" ? "" : `\n${commit.exits.trimEnd()}`);

/** Commit and return one proof derived from the same locked graph. */
export function commitCompletedWaveReopening(
  store: WaveReopeningStore,
  request: ReopenRequest,
  prove: (locked: TaskGraph, request: ReopenRequest) => WaveReopeningProof,
): Promise<WaveReopeningCommit> {
  return store.updateAndReturn<WaveReopeningCommit>((locked) => {
    const replay = locked.wave_reopening_history?.find((audit) =>
      audit.runId === request.runId && audit.authorityDigest === request.authorityDigest);
    if (replay !== undefined) {
      if (replay.wave !== request.wave || !exactIds(replay.reopenedTaskIds, request.taskIds)) {
        throw new Error("reopening conflicts with an immutable prior reopening audit");
      }
      return {
        state: locked,
        value: Object.freeze({
          kind: "already-committed",
          proof: Object.freeze({
            mode: replay.proofMode,
            taskIds: Object.freeze([...replay.reopenedTaskIds]),
          }),
        }),
      };
    }
    const proof = prove(locked, request);
    const state = reopenCompletedWave(locked, request, proof);
    return { state, value: Object.freeze({ kind: "committed", proof, exits: attestationExitNote(locked.tasks, state.tasks) }) };
  });
}

function formatErrorDetail(error: unknown, seen: Set<unknown>): string {
  if (!(error instanceof Error)) return String(error);
  if (seen.has(error)) return `${error.message} (cyclic cause)`;
  seen.add(error);
  const details: string[] = [];
  if (error instanceof AggregateError) {
    details.push(...error.errors.map((child, index) =>
      `cause ${index + 1}: ${formatErrorDetail(child, seen)}`));
  }
  if (error.cause !== undefined) details.push(`caused by: ${formatErrorDetail(error.cause, seen)}`);
  return details.length === 0 ? error.message : `${error.message}; ${details.join("; ")}`;
}

/** Render aggregate children and cause chains at the user-facing helper boundary. */
export function formatWaveReopeningError(error: unknown): string {
  return formatErrorDetail(error, new Set());
}

const handler: HookHandler = async (stdin, args) => {
  const parsed = parseReopenRequest(stdin);
  if (!parsed.ok) return { kind: "error", message: `[loom] reopen-completed-wave: ${parsed.error}` };
  const request = parsed.value;
  try {
    const runsRoot = argumentValue(args, "--runs-root");
    if (runsRoot === null) return { kind: "error", message: USAGE };
    const manager = StateManager.fromPath(taskGraphPath());
    if (manager === null) return { kind: "error", message: "no protected TaskGraph exists" };
    const committed = await commitCompletedWaveReopening(
      manager,
      request,
      (locked, lockedRequest) => packetReopeningProof(locked, lockedRequest, runsRoot, manager.getPath()),
    );
    return { kind: "passthrough", systemMessage: waveReopeningMessage(request.wave, committed) };
  } catch (error) {
    return { kind: "error", message: `[loom] reopen-completed-wave: ${formatWaveReopeningError(error)}` };
  }
};

export default handler;
