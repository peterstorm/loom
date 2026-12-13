/**
 * The sealed-Wave scenario the add-task suites share (ADR-0086): Wave 1
 * completed (T1 wrote `src/serve.ts`, T2 wrote `src/recompute.ts`), Wave 2
 * active with T3, a budget judge whose first attempt failed, and an unrelated
 * pending T4. Proven by the State File parser, so it is a graph the engine
 * loads. `legacyForwardFixGraph` is the same run as a State File the retired
 * `add-forward-fix` wrote: fix Task T5 holding T3. `redWindowGraph` is the
 * scenario inside Acceptance Contract CT-1's red window, and
 * `addedBeforeTheRule` an added Task as an engine before the red-window rule
 * reached add-task wrote it.
 */
import type { AcceptanceContract } from "../../src/core/acceptance-contract";
import { newWaveGate } from "../../src/core/wave-gate-model";
import { nonEmpty } from "../../src/core/orchestration-contract";
import { evaluateProofObligations, redThenGreenScope } from "../../src/core/proof-obligations";
import { pendingAuthoredTask } from "../../src/core/task-graph-population";
import { parseTaskId, type TaskId } from "../../src/core/task-id";
import { serializeVerificationPolicy, taskVerificationPolicy } from "../../src/core/verification-policy";
import type { ForwardFixAudit, Task, TaskGraph } from "../../src/types";
import { semanticAttemptReceipt } from "./implementation-settlement";
import { frozenContract } from "./stop-check-plan-fixtures";
import { completedWaveGateFixture, protectedGraphFixture, satisfiedProof, taskFixture, trustedPassEvidence } from "./task-lifecycle";

/** A pending implementer Task of `wave` owning `file_list`; `extra` replaces any field. */
export const waveTask = (id: string, wave: number, file_list: readonly string[], extra: Partial<Task> = {}): Task => taskFixture({
  id, description: `Implement ${id}`, agent: "code-implementer-agent", wave, depends_on: [],
  file_list, spec_anchors: [], spec_contributions: [], review_status: "pending", review_generation: 0,
  ...extra,
});

/** A Wave 1 Task its completed gate sealed. */
export const sealedTask = (id: string, file_list: readonly string[]): Task =>
  waveTask(id, 1, file_list, { status: "completed", proof: satisfiedProof(file_list), review_status: "passed" });

/** A Wave 2 judge whose first attempt failed, so it is owed the engine-authorized retry. */
export const failedJudge = (id: string, file_list: readonly string[]): Task => ({
  ...waveTask(id, 2, file_list),
  implementation_attempt_history: [semanticAttemptReceipt(id, 1, [])],
  implementation_retry_protocol: 2,
  implementation_retry_history_start: 0,
});

/** The scenario's TaskGraph; `overrides` replace any top-level field. */
export function sealedWaveGraph(overrides: Partial<TaskGraph> = {}): TaskGraph {
  return protectedGraphFixture({
    spec_trace_version: 2,
    current_phase: "execute",
    phase_artifacts: {},
    skipped_phases: [],
    spec_file: null,
    plan_file: null,
    current_wave: 2,
    executing_tasks: [],
    tasks: [
      sealedTask("T1", ["src/serve.ts"]),
      sealedTask("T2", ["src/recompute.ts"]),
      failedJudge("T3", ["tests/budget.test.ts"]),
      waveTask("T4", 2, ["src/other.ts"]),
    ],
    wave_gates: {
      "1": { ...newWaveGate(), impl_complete: true, tests_passed: true, reviews_complete: true },
      "2": newWaveGate(),
    },
    wave_gate_history: [completedWaveGateFixture({ runId: "run.wave-1", wave: 1 })],
    ...overrides,
  });
}

/** A Task id a fixture names, parsed. */
const id = (raw: string): TaskId => {
  const parsed = parseTaskId(raw);
  if (!parsed.ok) throw new Error(`fixture Task id ${raw} is invalid`);
  return parsed.value;
};

/** A non-empty list a fixture names. */
const some = <T>(values: readonly T[]): NonNullable<ReturnType<typeof nonEmpty<T>>> => {
  const list = nonEmpty(values);
  if (list === null) throw new Error("fixture list is empty");
  return list;
};

/** An audit the retired `add-forward-fix` wrote: by default fix Task T5 holding T3 for src/serve.ts. */
export const legacyForwardFixAudit = (
  over: Readonly<{ fixTaskId?: string; heldTaskIds?: readonly string[]; sealedPaths?: readonly string[] }> = {},
): ForwardFixAudit => Object.freeze({
  schemaVersion: 1,
  kind: "forward-fix-added",
  wave: 2,
  fixTaskId: id(over.fixTaskId ?? "T5"),
  heldTaskIds: some((over.heldTaskIds ?? ["T3"]).map(id)),
  sealedPaths: some(over.sealedPaths ?? ["src/serve.ts"]),
  reason: "T3's budget test fails on src/serve.ts",
  abandonedRunId: null,
});

/** `candidate` settled: implemented with a satisfied proof of its file list. */
export const implemented = (candidate: Task): Task =>
  ({ ...candidate, status: "implemented", proof: satisfiedProof(candidate.file_list ?? []) }) as Task;

/** `graph` with Task `taskId` replaced by `change` of it. */
export const withTask = (graph: TaskGraph, taskId: string, change: (candidate: Task) => Task): TaskGraph =>
  ({ ...graph, tasks: graph.tasks.map((candidate) => candidate.id === taskId ? change(candidate) : candidate) });

/** A Distill Task of Wave 2. */
export const distillPass = (taskId: string): Task => taskFixture({
  id: taskId, description: "Distill pass for Wave 2", agent: "distill-agent", wave: 2, depends_on: [],
  file_list: ["src/other.ts"], spec_anchors: [], spec_contributions: [], review_status: "pending",
});

// ---------------------------------------------------------------------------
// The scenario inside an Acceptance Contract's red window
// ---------------------------------------------------------------------------

/**
 * CT-1, frozen by Wave 1's gate: T1 wrote its types file and acceptance file,
 * and AS-001 is completed by whichever Task claims it. Its red window runs
 * from Wave 1 through the claimant's Wave.
 */
export const windowContract = (): AcceptanceContract => frozenContract({
  id: "CT-1",
  contractTask: "T1",
  types: "src/serve.ts",
  files: [{ path: "tests/serve.acceptance.test.ts", anchors: ["AS-001"] }],
  roster: [{ file: "tests/serve.acceptance.test.ts", name: "serve > AS-001: answers within budget", anchors: ["AS-001"] }],
});

/**
 * The scenario with CT-1 (written by T1) and its claimant T6 in
 * `claimantWave`, so the active Wave 2 sits inside CT-1's red window exactly
 * when `claimantWave` is 2 or later. Proven by the State File parser.
 */
export function redWindowGraph(claimantWave: number): TaskGraph {
  const graph = sealedWaveGraph();
  const claimant = claimantWave === 1
    ? { ...sealedTask("T6", ["src/claim.ts"]), spec_anchors: ["AS-001"] }
    : waveTask("T6", claimantWave, ["src/claim.ts"], { spec_anchors: ["AS-001"] });
  return protectedGraphFixture({
    ...graph,
    tasks: [
      sealedTask("T1", ["src/serve.ts", "tests/serve.acceptance.test.ts"]),
      ...graph.tasks.filter(({ id }) => id !== "T1"),
      claimant,
    ],
    acceptance_contracts: [windowContract()],
    wave_gates: { ...graph.wave_gates, ...(claimantWave > 2 ? { [String(claimantWave)]: newWaveGate() } : {}) },
  });
}

/** The add-task arguments the red-window suites add T7 with: the recompute code, with T3 waiting for it. */
export const WINDOW_ADD_ARGS: readonly string[] = Object.freeze([
  "--sealed-file", "src/recompute.ts", "--file", "src/recompute.test.ts", "--before", "T3",
  "--description", "Lower the recompute peak", "--reason", "T3's budget test fails on src/recompute.ts",
]);

/**
 * `graph` with its added Task `taskId` as an engine before the red-window
 * rule reached add-task wrote it: the same record, through the same builder,
 * but always outside every red window, so it owes a regression pass.
 */
export function addedBeforeTheRule(graph: TaskGraph, taskId: string): TaskGraph {
  const scope = redThenGreenScope(graph.verification_manifest, graph.acceptance_contracts ?? []);
  return withTask(graph, taskId, (added) => pendingAuthoredTask(
    {
      id: added.id,
      description: added.description,
      agent: added.agent,
      wave: added.wave,
      depends_on: added.depends_on,
      plan_context: added.plan_context,
      verification_policy: serializeVerificationPolicy({ ...taskVerificationPolicy(added), regression: { kind: "required" } }),
      file_list: added.file_list ?? [],
    },
    scope,
    false,
  ));
}

/**
 * `candidate` after its first attempt failed only on its regression run, the
 * live T137 case: pending, owed the engine-authorized retry, its failed Proof
 * evaluated over its own obligations, and the failure recorded.
 */
export function failedOnRegression(candidate: Task): Task {
  if (candidate.status !== "pending" || candidate.revalidation_required === true) throw new Error("the fixture attempt starts from a pending Task");
  const files = candidate.file_list ?? [];
  const proof = evaluateProofObligations(candidate.proof.obligations, trustedPassEvidence(files, { testResult: { verdict: "trusted-fail" } }));
  if (proof.state !== "failed") throw new Error("the fixture attempt must fail its regression run");
  return {
    ...candidate,
    proof,
    retry_count: 1,
    failure_reason: "proof:regression-tests-failed",
    implementation_attempt_history: [semanticAttemptReceipt(candidate.id, 1, [])],
    implementation_retry_protocol: 2,
    implementation_retry_history_start: 0,
  };
}

/** The scenario as an older State File carries it: fix Task T5 on the roster and its audit holding T3. */
export function legacyForwardFixGraph(overrides: Partial<TaskGraph> = {}): TaskGraph {
  const graph = sealedWaveGraph();
  return protectedGraphFixture({
    ...graph,
    tasks: [...graph.tasks, waveTask("T5", 2, ["src/serve.ts", "src/serve.test.ts"])],
    forward_fix_history: [legacyForwardFixAudit()],
    ...overrides,
  });
}
