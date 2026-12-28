/**
 * The Wave the scoped-reopening suites reopen (ADR-0093, ADR-0151): Wave 1
 * current under an I6-era manifest, T1 and T2 implemented with a satisfied
 * I6 Proof, no Wave Gate registered. Also the reopening operations over it,
 * one attempt at T1 from registration to settlement, and the State File
 * helpers that read a reopened graph back or edit one stored Task before it
 * is parsed.
 */
import { expect } from "vitest";
import type { DeclaredArtifactBaseline } from "../../src/core/artifact-baseline";
import {
  buildTaskLocalByteObservation,
  NO_ENGINE_SKELETONS,
  settleObservedImplementation,
  type ImplementationSettlementApplicationResult,
  type IncomingImplementationEvidence,
  type TaskLocalByteObservation,
} from "../../src/core/implementation-application";
import { createImplementationAttemptAuthority, type ImplementationAttemptAuthority } from "../../src/core/implementation-completion";
import { remediateImplementationEscalation } from "../../src/core/implementation-lifecycle";
import {
  evaluateTaskProof,
  NO_CONTRACT_TASK_OBSERVATION,
  redThenGreenScope,
  TRUSTED_LEDGER_ONLY_POLICY,
  type SatisfiedTaskProof,
} from "../../src/core/proof-obligations";
import { DISTILL_AGENT } from "../../src/core/model-profiles";
import { observedRescopeRequest, type ObservedRescopeRequest, type ReopeningRescopeRequest } from "../../src/core/reopening-rescope";
import {
  parseTaskReopeningArgs,
  reopenImplementedTasks,
  type TaskReopening,
  type TaskReopeningRefusal,
  type TaskReopeningRequest,
} from "../../src/core/task-reopening";
import { registerTaskExecutionBaseline } from "../../src/core/validate-task-execution";
import { DISTILL_VERIFICATION_POLICY, parseVerificationPolicy, serializeVerificationPolicy, type StoredVerificationPolicy } from "../../src/core/verification-policy";
import { newWaveGate } from "../../src/core/wave-gate-model";
import { parseTaskGraph } from "../../src/state-file-wire";
import { NEW_TEST_EVIDENCE_NOT_WRITTEN, type Task, type TaskGraph } from "../../src/types";
import { i6PlanTask } from "./i6-plan-task";
import { i6RunnerManifest } from "./i6-runner-manifest";
import { narrowed, value } from "./parse-result";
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

/** `state`'s document with T1's `file_list` edited to `files` and its artifact baseline kept over the same files, parsed as the State File. */
export const parseWithStoredFileList = (state: TaskGraph, files: readonly string[]) =>
  parseWithStoredTask(state, "T1", (task) => ({
    ...task, file_list: files, artifact_baseline: files.map((artifact) => ({ artifact, snapshot: { kind: "missing" } })),
  }));

/** A stored Task's `reopen_scope`, as its document holds it. */
export const storedScopeOf = (task: Record<string, unknown>) => task.reopen_scope as Record<string, unknown>;

/** A stored Task's document put in attestation mode, under a policy that mode admits. */
export const storedAttesting = ({ new_tests_required: _replaced, ...task }: Record<string, unknown>): Record<string, unknown> =>
  ({ ...task, implementation_attestation: true, verification_policy: NEW_TESTS_WAIVED });

/** A stored Task's document given a Distill Task's agent and the engine-only policy that agent must carry. */
export const storedDistill = ({ new_tests_required: _replaced, ...task }: Record<string, unknown>): Record<string, unknown> =>
  ({ ...task, agent: DISTILL_AGENT, verification_policy: serializeVerificationPolicy(DISTILL_VERIFICATION_POLICY) });

// --- One attempt at T1, from registration to settlement ---

/** T1's files, each by the one character its fixture digest repeats. */
export type Bytes = Readonly<Record<string, string>>;
/** The bytes T1's files hold when it is reopened. */
export const REOPENED: Bytes = { [IMPL]: "1", [TEST]: "2" };
export const snapshotOf = (bytes: Bytes): readonly DeclaredArtifactBaseline[] =>
  FILES.map((artifact) => ({ artifact, snapshot: { kind: "sha256" as const, digest: (bytes[artifact] ?? "0").repeat(64) } }));

export function attemptAuthority(state: TaskGraph, semanticAttempt: 1 | 2, before: Bytes): ImplementationAttemptAuthority {
  return value(createImplementationAttemptAuthority({
    taskId: "T1", wave: 1, semanticAttempt, reservationId:
      `scoped-${semanticAttempt}-${state.task_reopening_history?.length ?? 0}-${byId(state, "T1").implementation_attempt_history?.length ?? 0}`,
    headSha: "a".repeat(40), reservedAt: `2026-12-13T00:00:0${semanticAttempt}.000Z`,
    taskScopeBaseline: snapshotOf(before), dirtySetBaseline: [],
  }));
}

/** What a registration may hold beside its baseline: the files already changed in the repository, and the spawn's context. */
type Registration = Readonly<{ dirty?: readonly DeclaredArtifactBaseline[]; context?: Task["active_implementation_context"] }>;

/** `state` with T1's attempt registered over the bytes `declared` records, as registration writes it. */
export function registeredAttempt(
  state: TaskGraph,
  attempt: ImplementationAttemptAuthority,
  declared: readonly DeclaredArtifactBaseline[],
  { dirty = [], context }: Registration = {},
): TaskGraph {
  return {
    ...state,
    executing_tasks: ["T1"],
    tasks: state.tasks.map((task) => task.id !== "T1" ? task : {
      ...registerTaskExecutionBaseline(task, attempt.headSha, declared, declared, dirty),
      ...(context === undefined ? {} : { active_implementation_context: context }),
      active_implementation_attempt: attempt,
      implementation_retry_protocol: 2,
      implementation_retry_history_start: 0,
      reserved_at: attempt.reservedAt,
    }),
  };
}

/** What the shell observes of T1's registered attempt, which left the files at `after`. */
export function observedAttemptBytes(state: TaskGraph, before: Bytes, after: Bytes): TaskLocalByteObservation {
  const t1 = byId(state, "T1");
  return buildTaskLocalByteObservation({
    attemptBaseline: snapshotOf(before),
    currentAttemptScope: snapshotOf(after),
    proofBaseline: t1.artifact_baseline,
    currentProofScope: snapshotOf(after),
    ...(t1.reopen_baseline === undefined ? {} : { reopenScope: { baseline: t1.reopen_baseline, current: snapshotOf(after) } }),
    // The bytes alone say what the attempt changed.
    parserModifiedPaths: [],
    priorAttributedPaths: [],
    repositoryChangedPaths: [],
    siblingOwnedPaths: [],
    engineSkeletons: NO_ENGINE_SKELETONS,
  });
}

const isApplied = (result: ImplementationSettlementApplicationResult): result is Extract<ImplementationSettlementApplicationResult, { kind: "applied" }> =>
  result.kind === "applied";

/** T1's attempt `semanticAttempt` registered over `before` in `state` and settled at `after`: complete, passing and writing no new test unless `evidence` says otherwise. */
export function attemptedReopening(
  state: TaskGraph,
  semanticAttempt: 1 | 2,
  before: Bytes,
  after: Bytes,
  evidence: Partial<IncomingImplementationEvidence> = {},
) {
  const attempt = attemptAuthority(state, semanticAttempt, before);
  const live = registeredAttempt(state, attempt, snapshotOf(before));
  return narrowed("an applied settlement", settleObservedImplementation(
    live, attempt, `2026-12-13T00:05:0${attempt.semanticAttempt}.000Z` as never,
    {
      taskCompleted: true, contractTask: NO_CONTRACT_TASK_OBSERVATION, changedFileLint: { kind: "clean" }, newTests: NEW_TEST_EVIDENCE_NOT_WRITTEN,
      testResult: { verdict: "trusted-pass" }, ...evidence,
    },
    TRUSTED_LEDGER_ONLY_POLICY,
    observedAttemptBytes(live, before, after),
  ), isApplied);
}

/** `request` as the re-scope decides it, for one that reads no Review Basis: asking for one fails the test. */
export const observingNothing = (request: ReopeningRescopeRequest): ObservedRescopeRequest =>
  observedRescopeRequest(request, () => { throw new Error(`a re-scope to ${request.needs} read a Review Basis`); });

/** `state` with T1's terminal escalation `receiptId` remediated, as `helper orchestration remediate` writes it. */
export function remediatedEscalation(state: TaskGraph, receiptId: string): TaskGraph {
  const { task: remediated } = value(remediateImplementationEscalation(byId(state, "T1"), {
    executing: false, terminalReceiptId: receiptId, observedAt: "2026-12-13T00:09:00.000Z",
    scope: redThenGreenScope(state.verification_manifest, []),
  }));
  return { ...state, tasks: state.tasks.map((task) => task.id === "T1" ? remediated : task) };
}
