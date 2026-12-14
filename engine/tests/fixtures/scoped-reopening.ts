/**
 * The Wave the scoped-reopening suites reopen (ADR-0093, ADR-0151): Wave 1
 * current under an I6-era manifest, T1 and T2 implemented with a satisfied
 * I6 Proof, no Wave Gate registered. Also the reopening operations over it,
 * and the State File helpers that read a reopened graph back or edit one
 * stored Task before it is parsed.
 */
import { expect } from "vitest";
import { evaluateTaskProof, type SatisfiedTaskProof } from "../../src/core/proof-obligations";
import {
  parseTaskReopeningArgs,
  reopenImplementedTasks,
  type TaskReopening,
  type TaskReopeningRefusal,
  type TaskReopeningRequest,
} from "../../src/core/task-reopening";
import { parseVerificationPolicy, type StoredVerificationPolicy } from "../../src/core/verification-policy";
import { newWaveGate } from "../../src/core/wave-gate-model";
import { parseTaskGraph } from "../../src/state-file-wire";
import type { Task, TaskGraph } from "../../src/types";
import { i6PlanTask } from "./i6-plan-task";
import { i6RunnerManifest } from "./i6-runner-manifest";
import { value } from "./parse-result";
import { protectedGraphFixture, satisfiedProof, shownRedThenGreen, trustedPassEvidence } from "./task-lifecycle";

export const IMPL = "src/order.ts";
export const TEST = "src/order.test.ts";
export const FILES = [IMPL, TEST] as const;
export const PAY_FILES = ["src/pay.ts", "src/pay.test.ts"] as const;

/** An implemented I6-era Task of Wave 1 declaring `files`, its Proof satisfied and its review passed. */
export const implemented = (id: string, files: readonly string[] = FILES): Task =>
  i6PlanTask(id, 1, files, {
    status: "implemented", proof: satisfiedProof(files, "owed-if-new-tests"), review_status: "passed", review_generation: 2,
  });

export const NEW_TESTS_WAIVED: StoredVerificationPolicy = {
  regression: { kind: "required" }, new_tests: { kind: "waived", reason: "existing-tests-sufficient" },
};

/** The satisfied Proof an I6-era Task under `policy` settled with, having changed `files`. */
export function satisfiedUnder(policy: StoredVerificationPolicy, files: readonly string[]): SatisfiedTaskProof {
  const proof = evaluateTaskProof(
    {
      verificationPolicy: value(parseVerificationPolicy(policy)),
      declaredArtifacts: files,
      declaredArtifactExpectation: "changed",
      redThenGreen: "owed-if-new-tests",
    },
    trustedPassEvidence(files, { redThenGreen: shownRedThenGreen(files[0]) }),
  );
  if (proof.state !== "satisfied") throw new Error("fixture Proof must be satisfied");
  return proof;
}

/** Wave 1 current under an I6-era manifest: implemented T1 and T2 unless `tasks` says otherwise, no Wave Gate registered. */
export function reopeningGraph(tasks?: readonly Task[], overrides: Record<string, unknown> = {}): TaskGraph {
  return protectedGraphFixture({
    spec_trace_version: 2, current_phase: "execute", phase_artifacts: {}, skipped_phases: [],
    spec_file: null, plan_file: null, current_wave: 1, executing_tasks: [],
    verification_manifest: i6RunnerManifest(),
    tasks: tasks ?? [implemented("T1"), implemented("T2", PAY_FILES)],
    wave_gates: { "1": { ...newWaveGate(), impl_complete: true } },
    ...overrides,
  });
}

/** `reopen-task` of Wave 1 naming `taskIds` for `reason`, with `--needs` when given. */
export const reopenRequest = (needs: string | undefined, taskIds: readonly string[], reason: string): TaskReopeningRequest =>
  value(parseTaskReopeningArgs([
    "--wave", "1", ...taskIds.flatMap((id) => ["--task", id]), "--reason", reason, ...(needs === undefined ? [] : ["--needs", needs]),
  ]));

/** The reopening operations over a graph, each defaulting to `fallback`'s request. */
export function reopeningOperations(fallback: TaskReopeningRequest) {
  const reopened = (state: TaskGraph, req = fallback): TaskReopening => {
    const result = reopenImplementedTasks(state, req);
    if (!result.ok) throw new Error(`expected a reopening, got ${result.error.kind}: ${result.error.message}`);
    return result.value;
  };
  const committed = (state: TaskGraph, req = fallback): TaskGraph => {
    const outcome = reopened(state, req);
    if (outcome.kind !== "reopened") throw new Error("expected a committed reopening");
    return outcome.graph;
  };
  const refusal = (state: TaskGraph, req = fallback): TaskReopeningRefusal => {
    const result = reopenImplementedTasks(state, req);
    if (result.ok) throw new Error(`expected a refusal, got ${result.value.kind}`);
    return result.error;
  };
  return { reopened, committed, refusal };
}

export function byId(state: TaskGraph, id: string): Task {
  const task = state.tasks.find((candidate) => candidate.id === id);
  if (task === undefined) throw new Error(`fixture graph has no Task ${id}`);
  return task;
}
export const roundTrip = (state: TaskGraph) => parseTaskGraph(JSON.parse(JSON.stringify(state)));

/** `state` read back through the State File: T1's scope and Proof, and the reopening history, exactly as written. */
export function expectScopedRoundTrip(state: TaskGraph): void {
  const parsed = roundTrip(state);
  expect(parsed.ok, parsed.ok ? "" : parsed.error).toBe(true);
  if (!parsed.ok) return;
  expect(byId(parsed.value, "T1").reopen_scope).toEqual(byId(state, "T1").reopen_scope);
  expect(byId(parsed.value, "T1").proof).toEqual(byId(state, "T1").proof);
  expect(parsed.value.task_reopening_history).toEqual(state.task_reopening_history);
}

/** `state` as its State File document. */
export const stateDocument = (state: TaskGraph): Record<string, unknown> => JSON.parse(JSON.stringify(state));

/** `state`'s document with Task `id` edited by `edit`, parsed as the State File. */
export function parseWithStoredTask(state: TaskGraph, id: string, edit: (task: Record<string, unknown>) => Record<string, unknown>) {
  const document = stateDocument(state);
  const tasks = document.tasks as Record<string, unknown>[];
  return parseTaskGraph({ ...document, tasks: tasks.map((task) => task.id === id ? edit(task) : task) });
}

/** A stored Task's `reopen_scope`, as its document holds it. */
export const storedScopeOf = (task: Record<string, unknown>) => task.reopen_scope as Record<string, unknown>;
