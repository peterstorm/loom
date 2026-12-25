import { attemptRootAt } from "../fixtures/attempt-code-root";
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";
import type { ResolvedBaseDirectory } from "../../src/utils/no-follow-fs";
import { afterEach, describe, expect, it } from "vitest";
import {
  registerTaskExecutionBatch,
  rollbackTaskExecutionRegistration,
} from "../../src/handlers/task-execution";
import {
  registerTaskExecutionAuthorityBatch,
  createTaskExecutionAuthorityBatch,
  proveStaleReservations,
  rollbackTaskExecutionAuthorityBatch,
  taskExecutionRegistrationError,
} from "../../src/core/validate-task-execution";
import { derivePendingTaskProof, evaluateTaskProof, TRUSTED_LEDGER_ONLY_POLICY } from "../../src/core/proof-obligations";
import { settleAttemptFault } from "../../src/core/implementation-application";
import { environmentFault } from "../../src/core/attempt-fault";
import {
  productionExactSettlementPorts,
  settleExactImplementation,
} from "../../src/handlers/helpers/exact-implementation-settlement";
import { StateManager } from "../../src/state-manager";
import {
  createImplementationAttemptAuthority,
  parseIsoInstant,
  parseReservationId,
  observedByteScope,
  settleImplementationAttempt,
  type ImplementationAttemptAuthority,
} from "../../src/core/implementation-completion";
import { EMPTY_EPOCH } from "../fixtures/problem-report";
import { taskFixture, graphFixture, observedEvidence, trustedPassEvidence } from "../fixtures/task-lifecycle";
import { deriveImplementationRetryDisposition } from "../../src/core/implementation-retry";
import { capturedSpecCheck } from "../../src/core/spec-check";
import type { TaskGraph } from "../../src/types";

const roots: string[] = [];
const previousState = process.env.LOOM_STATE_PATH;
const previousProject = process.env.CLAUDE_PROJECT_DIR;
const previousSubagents = process.env.LOOM_SUBAGENT_DIR;

function repository(): Readonly<{ root: ResolvedBaseDirectory; statePath: string; headSha: string }> {
  const root = canonicalTempDir("loom-attempt-registration-");
  roots.push(root);
  execFileSync("git", ["init", "--quiet"], { cwd: root });
  execFileSync("git", ["config", "user.email", "loom@example.test"], { cwd: root });
  execFileSync("git", ["config", "user.name", "Loom Test"], { cwd: root });
  writeFileSync(join(root, "seed.txt"), "seed\n");
  writeFileSync(join(root, ".gitignore"), ".loom-state/\n");
  execFileSync("git", ["add", "seed.txt", ".gitignore"], { cwd: root });
  execFileSync("git", ["commit", "--quiet", "-m", "seed"], { cwd: root });
  mkdirSync(join(root, ".loom-state"));
  const statePath = join(root, ".loom-state", "active_task_graph.json");
  process.env.LOOM_STATE_PATH = statePath;
  process.env.CLAUDE_PROJECT_DIR = root;
  process.env.LOOM_SUBAGENT_DIR = join(root, "subagents");
  return {
    root,
    statePath,
    headSha: execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim(),
  };
}

function graph(tasks = [
  taskFixture({ id: "T1", description: "one", agent: "code-implementer-agent", wave: 1, status: "pending", depends_on: [], file_list: ["src/a.ts"] }),
  taskFixture({ id: "T2", description: "two", agent: "code-implementer-agent", wave: 1, status: "pending", depends_on: [], file_list: ["src/b.ts"] }),
]): TaskGraph {
  return graphFixture(tasks);
}

const spawn = (taskId: string) => ({
  kind: "implementation" as const,
  prompt: `Task ID: ${taskId}`,
  description: "",
});

function nextSpawn(state: TaskGraph, taskId: string) {
  const task = state.tasks.find((candidate) => candidate.id === taskId);
  if (task === undefined) throw new Error(`missing task ${taskId}`);
  const disposition = deriveImplementationRetryDisposition(task, undefined);
  if (disposition.kind === "invalid" || disposition.kind === "escalated") {
    throw new Error(`task ${taskId} is not spawnable: ${disposition.kind}`);
  }
  const initial = spawn(taskId);
  return disposition.kind === "retry"
    ? { ...initial, prompt: `${initial.prompt}\n${disposition.promptAppendix}` }
    : initial;
}

function writeGraph(path: string, state: TaskGraph): void {
  writeFileSync(path, JSON.stringify(state, null, 2));
}

afterEach(() => {
  if (previousState === undefined) delete process.env.LOOM_STATE_PATH;
  else process.env.LOOM_STATE_PATH = previousState;
  if (previousProject === undefined) delete process.env.CLAUDE_PROJECT_DIR;
  else process.env.CLAUDE_PROJECT_DIR = previousProject;
  if (previousSubagents === undefined) delete process.env.LOOM_SUBAGENT_DIR;
  else process.env.LOOM_SUBAGENT_DIR = previousSubagents;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("modern implementation attempt registration", () => {
  it("returns blocking outcomes when StateManager authority capture rejects the TaskGraph parent", async () => {
    const repo = repository();
    writeGraph(repo.statePath, graph());
    const symlinkedStateDirectory = join(repo.root, "state-link");
    symlinkSync(join(repo.root, ".loom-state"), symlinkedStateDirectory, "dir");
    process.env.LOOM_STATE_PATH = join(symlinkedStateDirectory, "active_task_graph.json");

    await expect(registerTaskExecutionBatch([spawn("T1")])).resolves.toMatchObject({
      kind: "block",
      message: expect.stringContaining("cannot establish task graph authority"),
    });

    const reservedAt = parseIsoInstant("2026-01-01T00:00:00.000Z");
    const reservationId = parseReservationId("rollback-capture-refusal");
    if (!reservedAt.ok || !reservationId.ok) throw new Error("authority fixture failed");
    const authority = createImplementationAttemptAuthority({
      taskId: "T1",
      wave: 1,
      semanticAttempt: 1,
      reservationId: reservationId.value,
      headSha: repo.headSha,
      reservedAt: reservedAt.value,
      taskScopeBaseline: [],
      dirtySetBaseline: [],
    });
    if (!authority.ok) throw new Error(authority.error.errors.join("; "));
    await expect(rollbackTaskExecutionRegistration([authority.value])).resolves.toMatchObject({
      kind: "block",
      message: expect.stringContaining("Cannot roll back implementation registration"),
    });
  });

  it("atomically returns ordered cryptographically unique authorities in baseline lockstep", async () => {
    const repo = repository();
    writeGraph(repo.statePath, graph());

    const result = await registerTaskExecutionBatch([spawn("T2"), spawn("T1")]);
    expect(result.kind).toBe("registered");
    if (result.kind !== "registered") return;
    expect(result.authorities.map(({ taskId }) => taskId)).toEqual(["T2", "T1"]);
    expect(new Set(result.authorities.map(({ reservationId }) => reservationId)).size).toBe(2);
    for (const authority of result.authorities) {
      expect(authority.reservationId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
      expect(authority.semanticAttempt).toBe(1);
      expect(authority.headSha).toBe(repo.headSha);
      expect(authority.authorityDigest).toMatch(/^[0-9a-f]{64}$/);
    }

    const stored = JSON.parse(readFileSync(repo.statePath, "utf8")) as TaskGraph;
    expect(stored.executing_tasks).toEqual(["T2", "T1"]);
    for (const authority of result.authorities) {
      const task = stored.tasks.find(({ id }) => id === authority.taskId)!;
      expect(task.active_implementation_attempt).toEqual(authority);
      expect(task.active_implementation_context).toMatchObject({
        kind: "implementation-attempt-context",
        taskId: authority.taskId,
        semanticAttempt: 1,
        authorityDigest: authority.authorityDigest,
        predecessorReceiptId: null,
        retryContext: null,
      });
      expect(task.reserved_at).toBe(authority.reservedAt);
      expect(task.implementation_retry_protocol).toBe(2);
      expect(task.implementation_retry_history_start).toBe(0);
      expect(task.attempt_artifact_baseline).toBeDefined();
      expect(task.attempt_repository_baseline).toBeDefined();
    }
  });

  it("binds a fresh attempt to a retained repository baseline", async () => {
    const repo = repository();
    writeFileSync(join(repo.root, "foreign.ts"), "foreign write from failed attempt\n");
    const task = taskFixture({
      id: "T1",
      description: "retry after foreign write",
      agent: "code-implementer-agent",
      wave: 1,
      status: "pending",
      depends_on: [],
      file_list: ["src/a.ts"],
      repository_baseline: [],
    });
    writeFileSync(repo.statePath, JSON.stringify(graph([task]), null, 2));

    const result = await registerTaskExecutionBatch([spawn("T1")]);

    expect(result.kind).toBe("registered");
    if (result.kind !== "registered") return;
    const stored = JSON.parse(readFileSync(repo.statePath, "utf8")) as TaskGraph;
    expect(stored.tasks[0]?.repository_baseline).toEqual([]);
    expect(stored.tasks[0]?.attempt_repository_baseline).toEqual([]);
  });

  it("re-arms a retry on a fresh repository boundary so foreign and sibling movement between attempts cannot block or attribute it", async () => {
    const repo = repository();
    const task = taskFixture({
      id: "T1",
      description: "foreign-write carry",
      agent: "code-implementer-agent",
      wave: 1,
      status: "pending",
      depends_on: [],
      file_list: ["src/a.ts"],
      new_tests_required: false,
    });
    const sibling = taskFixture({
      id: "T2",
      description: "parallel sibling owner",
      agent: "code-implementer-agent",
      wave: 1,
      status: "pending",
      depends_on: [],
      file_list: ["sibling.ts"],
    });
    writeGraph(repo.statePath, graph([task, sibling]));
    const manager = StateManager.fromPath(repo.statePath);
    if (manager === null) throw new Error("state fixture missing");
    const settle = async (
      authority: ImplementationAttemptAuthority,
      parserModifiedPaths: readonly string[],
      observedAt: string,
      taskCompleted = true,
    ) => manager.update((state) => settleExactImplementation(state, {
      transport: "Pi",
      authority,
      observedAt: observedAt as never,
      parserModifiedPaths,
      parserPathLabel: "integration result paths",
      taskCompleted,
      test: { result: { verdict: "trusted-pass" }, evidence: "focused integration pass" },
      proofEvaluationPolicy: TRUSTED_LEDGER_ONLY_POLICY,
      ledger: { kind: "read", events: [] },
    }, productionExactSettlementPorts(attemptRootAt(repo.root), repo.statePath)).application.state);

    const first = await registerTaskExecutionBatch([spawn("T1")]);
    if (first.kind !== "registered") throw new Error(first.message);
    mkdirSync(join(repo.root, "src"), { recursive: true });
    writeFileSync(join(repo.root, "src/a.ts"), "export const a = 1;\n");
    writeFileSync(join(repo.root, "foreign.ts"), "foreign\n");
    writeFileSync(join(repo.root, "sibling.ts"), "parallel T2 bytes\n");
    await settle(first.authorities[0]!, ["src/a.ts"], "2026-08-25T00:01:00.000Z", false);
    // The foreign delta observed DURING attempt 1 invalidates its review and
    // retires the attempt boundary with the retry-required transition: the
    // re-armed attempt freezes a FRESH boundary at its own registration, so
    // the surviving foreign bytes (never repaired) cannot refuse or sully it.
    expect(manager.load().tasks[0]).toMatchObject({
      status: "pending",
      review_status: "pending",
    });
    expect(manager.load().tasks[0]?.repository_baseline).toBeUndefined();
    expect(manager.load().tasks[0]).not.toHaveProperty("unresolved_repository_paths");

    // No foreign repair before the retry: the fresh boundary absorbs it.
    const second = await registerTaskExecutionBatch([
      nextSpawn(manager.load(), "T1"),
      spawn("T2"),
    ]);
    if (second.kind !== "registered") throw new Error(second.message);
    expect(second.authorities.map(({ taskId, semanticAttempt }) => ({ taskId, semanticAttempt }))).toEqual([
      { taskId: "T1", semanticAttempt: 2 },
      { taskId: "T2", semanticAttempt: 1 },
    ]);
    expect(manager.load().tasks[0]?.active_implementation_context).toMatchObject({
      semanticAttempt: 2,
      authorityDigest: second.authorities[0]?.authorityDigest,
      predecessorReceiptId: manager.load().tasks[0]?.implementation_attempt_history?.[0]?.receiptId,
      retryContext: expect.objectContaining({ semanticAttempt: 2 }),
    });
    expect(manager.load().tasks[1]?.active_implementation_context).toMatchObject({
      semanticAttempt: 1,
      authorityDigest: second.authorities[1]?.authorityDigest,
      predecessorReceiptId: null,
      retryContext: null,
    });
    const infrastructureAt = parseIsoInstant("2026-08-25T00:02:00.000Z");
    if (!infrastructureAt.ok) throw new Error("infrastructure instant fixture failed");
    await manager.update((state) => {
      const applied = settleAttemptFault(
        state,
        second.authorities[0]!,
        infrastructureAt.value,
        environmentFault("agent-process-failed", "temporary model transport failure"),
        EMPTY_EPOCH,
      );
      if (applied.kind === "error") throw new Error(JSON.stringify(applied.error));
      return applied.state;
    });
    expect(manager.load().tasks[0]?.implementation_attempt_history).toEqual([
      expect.objectContaining({ semanticAttempt: 1, transition: "retry-required" }),
      expect.objectContaining({ semanticAttempt: 2, transition: "infrastructure-blocked" }),
    ]);

    const third = await registerTaskExecutionBatch([nextSpawn(manager.load(), "T1")]);
    if (third.kind !== "registered") throw new Error(third.message);
    expect(third.authorities[0]?.semanticAttempt).toBe(2);
    await settle(third.authorities[0]!, [], "2026-08-25T00:03:00.000Z");
    expect(manager.load().tasks[0]).toMatchObject({ status: "implemented" });
    expect(manager.load().tasks[0]?.retry_count).toBeUndefined();
    expect(manager.load().tasks[0]?.files_modified).not.toContain("sibling.ts");
    expect(manager.load().tasks[0]?.files_modified).not.toContain("foreign.ts");
    expect(manager.load().tasks[0]?.repository_baseline).toBeUndefined();
    expect(readFileSync(join(repo.root, "sibling.ts"), "utf8")).toBe("parallel T2 bytes\n");
    // The foreign write survived every attempt unattributed and unblocked.
    expect(readFileSync(join(repo.root, "foreign.ts"), "utf8")).toBe("foreign\n");
  });

  it("rejects a preflight authority plan when locked settlement history advances the semantic attempt", () => {
    const state = graph([taskFixture({
      id: "T1", description: "one", agent: "code-implementer-agent",
      wave: 1, status: "pending", depends_on: [], file_list: ["src/a.ts"],
    })]);
    const artifactBaseline = [{ artifact: "src/a.ts", snapshot: { kind: "missing" as const } }];
    const baselines = new Map([["T1", {
      proof: artifactBaseline,
      attempt: artifactBaseline,
      repositoryAttempt: [],
      repositoryObservation: [],
    }]]);
    const reservedAt = parseIsoInstant("2026-01-01T00:00:00.000Z");
    const reservationId = parseReservationId("stale-preflight-plan");
    if (!reservedAt.ok || !reservationId.ok) throw new Error("plan fixture failed");
    const batch = createTaskExecutionAuthorityBatch(
      state,
      [spawn("T1")],
      ["T1"],
      [reservationId.value],
      "1".repeat(40),
      reservedAt.value,
      baselines,
    );
    if (!batch.ok) throw new Error(batch.error);
    const plannedAuthority = batch.plans[0]!.authority;
    const settled = settleImplementationAttempt(
      {
        ...state.tasks[0]!,
        proof: derivePendingTaskProof({ declaredArtifactExpectation: "changed", newTestsRequired: false, declaredArtifacts: ["src/a.ts"] }),
        active_implementation_attempt: plannedAuthority,
      },
      plannedAuthority,
      plannedAuthority,
      {
        schemaVersion: 1,
        kind: "implementation-observed",
        observedAt: "2026-01-01T00:01:00.000Z",
        evidence: observedEvidence({
          taskCompleted: false,
          testResult: { verdict: "trusted-pass" },
          filesModified: [],
          newTestsWritten: false,
          newTestEvidence: "waived",
        }),
        proofEvaluationPolicy: TRUSTED_LEDGER_ONLY_POLICY,
      },
      observedByteScope([]),
    );
    if (!settled.ok || settled.value.kind !== "retry-required") {
      throw new Error("retry receipt fixture failed");
    }
    const lockedState: TaskGraph = {
      ...state,
      tasks: [{
        ...state.tasks[0]!,
        implementation_attempt_history: [settled.value.receipt],
      }],
    };

    expect(taskExecutionRegistrationError(
      lockedState,
      [spawn("T1")],
      ["T1"],
      "parallel",
      baselines,
      new Map(),
      batch.plans,
    )).toBe("Task T1 implementation authority changed before execution registration.");
  });

  it("writes no TaskGraph bytes when any sibling makes the batch invalid", async () => {
    const repo = repository();
    const state = graph([
      taskFixture({ id: "T1", description: "one", agent: "code-implementer-agent", wave: 1, status: "pending", depends_on: [], file_list: ["src/shared.ts"] }),
      taskFixture({ id: "T2", description: "two", agent: "code-implementer-agent", wave: 1, status: "pending", depends_on: [], file_list: ["src/shared.ts"] }),
    ]);
    writeGraph(repo.statePath, state);
    const before = readFileSync(repo.statePath);

    const result = await registerTaskExecutionBatch([spawn("T1"), spawn("T2")]);
    expect(result).toMatchObject({ kind: "block" });
    expect(readFileSync(repo.statePath)).toEqual(before);
  });

  it("reclaims and archives only the exact stale authority before installing its replacement", async () => {
    const repo = repository();
    const baseline = [{ artifact: "src/a.ts", snapshot: { kind: "missing" as const } }];
    const reservedAt = parseIsoInstant("2020-01-01T00:00:00.000Z");
    const reservationId = parseReservationId("old-reservation");
    if (!reservedAt.ok || !reservationId.ok) throw new Error("fixture parse failed");
    const old = createImplementationAttemptAuthority({
      taskId: "T1", wave: 1, semanticAttempt: 1, reservationId: reservationId.value,
      headSha: repo.headSha, reservedAt: reservedAt.value,
      taskScopeBaseline: baseline, dirtySetBaseline: [],
    });
    if (!old.ok) throw new Error(old.error.errors.join("; "));
    const task = taskFixture({
      id: "T1", description: "one", agent: "code-implementer-agent", wave: 1,
      status: "pending", depends_on: [], file_list: ["src/a.ts"],
      active_implementation_attempt: old.value,
      attempt_artifact_baseline: baseline,
      attempt_repository_baseline: [],
      reserved_at: old.value.reservedAt,
      review_status: "passed",
      review_generation: 2,
      test_result: { verdict: "trusted-pass" },
      test_evidence: "trusted unchanged baseline",
    });
    writeGraph(repo.statePath, { ...graph([task]), executing_tasks: ["T1"] });

    const result = await registerTaskExecutionBatch([spawn("T1")]);
    expect(result.kind).toBe("registered");
    if (result.kind !== "registered") return;
    expect(result.authorities[0]?.authorityDigest).not.toBe(old.value.authorityDigest);
    const stored = JSON.parse(readFileSync(repo.statePath, "utf8")) as TaskGraph;
    const updated = stored.tasks[0]!;
    expect(updated.active_implementation_attempt).toEqual(result.authorities[0]);
    expect(updated).toMatchObject({
      review_status: "passed",
      review_generation: 2,
      test_result: { verdict: "trusted-pass" },
      test_evidence: "trusted unchanged baseline",
    });
    expect(updated.implementation_attempt_history).toEqual([
      expect.objectContaining({
        authorityDigest: old.value.authorityDigest,
        reservationId: old.value.reservationId,
        transition: "infrastructure-blocked",
        consumesSemanticAttempt: false,
        failureKinds: ["environment-fault:reservation-reclaimed", "reclaim-reason:unclaimed", "reservation-reclaimed"],
      }),
    ]);
  });

  it.each([
    ["declared", "src/a.ts"],
    ["undeclared", "foreign.ts"],
  ] as const)("invalidates passed authority when an abandoned modern attempt changed %s bytes", async (_scope, changedPath) => {
    const repo = repository();
    const baseline = [{ artifact: "src/a.ts", snapshot: { kind: "missing" as const } }];
    const reservedAt = parseIsoInstant("2020-01-01T00:00:00.000Z");
    const reservationId = parseReservationId("stale-reviewed-attempt");
    if (!reservedAt.ok || !reservationId.ok) throw new Error("fixture parse failed");
    const old = createImplementationAttemptAuthority({
      taskId: "T1", wave: 1, semanticAttempt: 1, reservationId: reservationId.value,
      headSha: repo.headSha, reservedAt: reservedAt.value,
      taskScopeBaseline: baseline, dirtySetBaseline: [],
    });
    if (!old.ok) throw new Error(old.error.errors.join("; "));
    const proof = evaluateTaskProof(
      { declaredArtifactExpectation: "changed", newTestsRequired: false, declaredArtifacts: ["src/a.ts"] },
      trustedPassEvidence(["src/a.ts"], { newTestsWritten: false, newTestEvidence: "verification waived" }),
    );
    if (proof.state !== "satisfied") throw new Error("fixture proof must be satisfied");
    const reviewed = taskFixture({
      id: "T1", description: "reviewed before stale write", agent: "code-implementer-agent", wave: 1,
      status: "implemented", proof, depends_on: [], file_list: ["src/a.ts"], new_tests_required: false,
      active_implementation_attempt: old.value,
      attempt_artifact_baseline: baseline,
      attempt_repository_baseline: [],
      artifact_baseline: baseline,
      repository_baseline: [],
      reserved_at: old.value.reservedAt,
      review_status: "passed",
      review_generation: 4,
      test_result: { verdict: "trusted-pass" },
      test_evidence: "trusted pre-abandonment result",
      new_test_observation: { kind: "not-written", written: false, evidence: "verification waived" },
    });
    writeGraph(repo.statePath, {
      ...graph([reviewed]),
      executing_tasks: ["T1"],
      active_wave_gate: {
        schemaVersion: 1,
        kind: "active-wave-gate",
        runId: "run.reclaimed-spec-authority" as never,
        wave: 1,
        authorityDigest: "a".repeat(64) as never,
        revision: 1,
        terminalOutcome: null,
      },
      wave_review_epoch: {
        runId: "run.reclaimed-spec-authority" as never,
        wave: 1,
        batchEpoch: "b".repeat(64) as never,
        specCheckSlotAuthority: { slot_id: "wave-slot:stale" as never, attempted: 1 },
      },
      spec_check: capturedSpecCheck({
        wave: 1,
        runAt: "2020-01-01T00:01:00.000Z",
        criticalFindings: [],
      }),
      wave_gates: {
        "1": { impl_complete: true, tests_passed: true, reviews_complete: true, blocked: false },
      },
    });

    if (changedPath.includes("/")) mkdirSync(join(repo.root, "src"), { recursive: true });
    writeFileSync(join(repo.root, changedPath), "export const staleWrite = true;\n");

    const result = await registerTaskExecutionBatch([spawn("T1")]);
    expect(result.kind).toBe("registered");
    if (result.kind !== "registered") return;
    const stored = JSON.parse(readFileSync(repo.statePath, "utf8")) as TaskGraph;
    expect(stored.tasks[0]).toMatchObject({
      status: "pending",
      revalidation_required: true,
      review_status: "pending",
      review_generation: 5,
      failure_reason: "infrastructure-blocked: reservation-reclaimed (unclaimed)",
    });
    expect(stored.tasks[0]).not.toHaveProperty("test_result");
    expect(stored.tasks[0]).not.toHaveProperty("test_evidence");
    expect(stored.tasks[0]).not.toHaveProperty("new_test_observation");
    expect(stored.spec_check).toBeUndefined();
    expect(stored.wave_review_epoch).toMatchObject({
      runId: "run.reclaimed-spec-authority",
      wave: 1,
    });
    expect(stored.wave_review_epoch).not.toHaveProperty("specCheckSlotAuthority");
    expect(stored.wave_gates["1"]).toMatchObject({
      impl_complete: false,
      tests_passed: null,
      reviews_complete: false,
      blocked: false,
    });
    expect(stored.tasks[0]?.implementation_attempt_history).toContainEqual(expect.objectContaining({
      authorityDigest: old.value.authorityDigest,
      failureKinds: ["environment-fault:reservation-reclaimed", "reclaim-reason:unclaimed", "reservation-reclaimed"],
    }));
  });

  it("an exact rollback retires matching authority and Attempt Context together", () => {
    const state = graph([taskFixture({
      id: "T1", description: "one", agent: "code-implementer-agent",
      wave: 1, status: "pending", depends_on: [], file_list: ["src/a.ts"],
    })]);
    const baseline = [{ artifact: "src/a.ts", snapshot: { kind: "missing" as const } }];
    const instant = parseIsoInstant("2026-01-01T00:00:00.000Z");
    const reservation = parseReservationId("matching-rollback");
    if (!instant.ok || !reservation.ok) throw new Error("rollback fixture failed");
    const batch = createTaskExecutionAuthorityBatch(
      state,
      [spawn("T1")],
      ["T1"],
      [reservation.value],
      "1".repeat(40),
      instant.value,
      new Map([["T1", {
        proof: baseline,
        attempt: baseline,
        repositoryAttempt: [],
        repositoryObservation: [],
      }]]),
    );
    if (!batch.ok) throw new Error(batch.error);
    const active: TaskGraph = {
      ...state,
      executing_tasks: ["T1"],
      tasks: [{
        ...state.tasks[0]!,
        active_implementation_attempt: batch.plans[0]!.authority,
        active_implementation_context: batch.plans[0]!.context,
        attempt_artifact_baseline: baseline,
        attempt_repository_baseline: [],
        reserved_at: instant.value,
      }],
    };

    const rolledBack = rollbackTaskExecutionAuthorityBatch(active, [batch.plans[0]!.authority], instant.value);

    expect(rolledBack.executing_tasks).toEqual([]);
    expect(rolledBack.tasks[0]?.active_implementation_attempt).toBeUndefined();
    expect(rolledBack.tasks[0]?.active_implementation_context).toBeUndefined();
    expect(rolledBack.tasks[0]?.implementation_attempt_history).toEqual([
      expect.objectContaining({
        authorityDigest: batch.plans[0]!.authority.authorityDigest,
        transition: "infrastructure-blocked",
      }),
    ]);
  });

  it("refuses to reclaim a held authority that no longer parses, instead of leaving its Task reserved", () => {
    const state = graph([taskFixture({
      id: "T1", description: "one", agent: "code-implementer-agent",
      wave: 1, status: "pending", depends_on: [], file_list: ["src/a.ts"],
    })]);
    const baseline = [{ artifact: "src/a.ts", snapshot: { kind: "missing" as const } }];
    const instant = parseIsoInstant("2026-01-01T00:00:00.000Z");
    const later = parseIsoInstant("2026-01-02T00:00:00.000Z");
    const reservation = parseReservationId("corrupt-authority");
    if (!instant.ok || !later.ok || !reservation.ok) throw new Error("corrupt-authority fixture failed");
    const batch = createTaskExecutionAuthorityBatch(
      state, [spawn("T1")], ["T1"], [reservation.value], "1".repeat(40), instant.value,
      new Map([["T1", { proof: baseline, attempt: baseline, repositoryAttempt: [], repositoryObservation: [] }]]),
    );
    if (!batch.ok) throw new Error(batch.error);
    // Same authorityDigest, other body: the digest no longer matches its canonical authority.
    const corrupt: ImplementationAttemptAuthority = { ...batch.plans[0]!.authority, reservedAt: later.value };
    const held: TaskGraph = {
      ...state,
      executing_tasks: ["T1"],
      tasks: [{
        ...state.tasks[0]!,
        active_implementation_attempt: corrupt,
        attempt_artifact_baseline: baseline,
        attempt_repository_baseline: [],
        reserved_at: instant.value,
      }],
    };

    expect(() => rollbackTaskExecutionAuthorityBatch(held, [corrupt], instant.value))
      .toThrow(/Cannot reclaim the implementation attempt of T1: .*authorityDigest does not match/);
    expect(() => registerTaskExecutionAuthorityBatch(held, [], proveStaleReservations(held, new Map([["T1", "unclaimed"]])), instant.value))
      .toThrow(/Cannot reclaim the implementation attempt of T1/);
  });

  it("an exact rollback cannot clear a late replacement for the same Task", () => {
    const state = graph([taskFixture({ id: "T1", description: "one", agent: "code-implementer-agent", wave: 1, status: "pending", depends_on: [], file_list: ["src/a.ts"] })]);
    const baseline = [{ artifact: "src/a.ts", snapshot: { kind: "missing" as const } }];
    const instant = parseIsoInstant("2026-01-01T00:00:00.000Z");
    const oldId = parseReservationId("old");
    const newId = parseReservationId("new");
    if (!instant.ok || !oldId.ok || !newId.ok) throw new Error("fixture parse failed");
    const oldBatch = createTaskExecutionAuthorityBatch(state, [spawn("T1")], ["T1"], [oldId.value], "1".repeat(40), instant.value,
      new Map([["T1", { proof: baseline, attempt: baseline, repositoryAttempt: [], repositoryObservation: [] }]]));
    const newBatch = createTaskExecutionAuthorityBatch(state, [spawn("T1")], ["T1"], [newId.value], "1".repeat(40), instant.value,
      new Map([["T1", { proof: baseline, attempt: baseline, repositoryAttempt: [], repositoryObservation: [] }]]));
    if (!oldBatch.ok || !newBatch.ok) throw new Error("authority fixture failed");
    const current: TaskGraph = {
      ...state,
      executing_tasks: ["T1"],
      tasks: [{
        ...state.tasks[0]!,
        active_implementation_attempt: newBatch.plans[0]!.authority,
        active_implementation_context: newBatch.plans[0]!.context,
        attempt_artifact_baseline: baseline,
        attempt_repository_baseline: [],
        reserved_at: instant.value,
      }],
    };
    const rolledBack = rollbackTaskExecutionAuthorityBatch(
      current,
      [oldBatch.plans[0]!.authority],
      instant.value,
    );
    expect(rolledBack).toBe(current);
    expect(rolledBack.executing_tasks).toEqual(["T1"]);
    expect(rolledBack.tasks[0]?.active_implementation_attempt).toEqual(newBatch.plans[0]!.authority);
    expect(rolledBack.tasks[0]?.active_implementation_context).toEqual(newBatch.plans[0]!.context);
  });
});
