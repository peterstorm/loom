import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalTempDir } from "../../fixtures/canonical-temp-dir";
import { describe, it, expect } from "vitest";
import {
  classifyTaskExecutionSpawn,
  parseImplementationTaskBindings,
  registerTaskExecutionBaseline,
  taskExecutionDecision,
  taskExecutionOwnershipError,
  taskExecutionRegistrationError,
} from "../../../src/core/validate-task-execution";
import { validateTaskExecutionBatch } from "../../../src/handlers/task-execution";
import type { TaskGraph, Task, WaveGate } from "../../../src/types";
import { taskFixture, type TaskFixtureInput } from "../../fixtures/task-lifecycle";
import { capturedSpecCheck } from "../../../src/core/spec-check";
import { preI6DefaultVerificationManifest } from "../../../src/core/verification-manifest";
import {
  NO_GRAPH_AGENTS,
  RESERVATION_START_WINDOW_MS,
  reclaimableFrom,
  reservationLivenessByTask,
  type GraphAgentObservation,
  type ReservationLiveness,
} from "../../../src/core/reservation-liveness";
import { LIVE_UNBOUND_IMPLEMENTER, graphObservedAt, heldReservation } from "../../fixtures/graph-agents";

/** Each named reservation proven gone (unclaimed), as registration judges a reclaimable one. */
const goneReservations = (...taskIds: readonly string[]): ReadonlyMap<string, ReservationLiveness> =>
  new Map(taskIds.map((taskId) => [taskId, { kind: "gone", reason: "unclaimed" }] as const));

/** Exercise the production pure decision while preserving concise assertions. */
function validateExecution(
  taskId: string,
  state: TaskGraph,
): { kind: "allow" } | { kind: "block"; reason: string } {
  const decision = taskExecutionDecision(state, taskId);
  return decision.kind === "ineligible"
    ? { kind: "block", reason: decision.reason }
    : { kind: "allow" };
}

function mkTask(overrides: Partial<TaskFixtureInput> & { id: string; wave: number }): Task {
  return taskFixture({
    description: `task ${overrides.id}`,
    agent: "code-implementer-agent",
    status: "pending",
    depends_on: [],
    ...overrides,
  });
}

function mkGate(overrides: Partial<WaveGate> = {}): WaveGate {
  return {
    impl_complete: false,
    tests_passed: null,
    reviews_complete: false,
    blocked: false,
    ...overrides,
  };
}

function mkState(
  tasks: Task[],
  overrides: Partial<TaskGraph> = {},
): TaskGraph {
  return {
    current_phase: "execute",
    verification_manifest: preI6DefaultVerificationManifest(),
    phase_artifacts: {},
    skipped_phases: [],
    spec_file: null,
    plan_file: null,
    tasks,
    wave_gates: {},
    ...overrides,
  };
}

describe("validate-task-execution — spawn lifecycle parsing", () => {
  it("makes only implementation agents eligible for task execution state", () => {
    expect(classifyTaskExecutionSpawn({
      agentType: "code-implementer-agent",
      prompt: "Task ID: T1",
      description: "",
    })).toEqual({ kind: "implementation", prompt: "Task ID: T1", description: "" });
    expect(classifyTaskExecutionSpawn({
      agentType: "code-reviewer",
      prompt: "Task: T1",
      description: "",
    })).toEqual({ kind: "non-implementation" });
    expect(classifyTaskExecutionSpawn({
      agentType: "review-verifier-agent",
      prompt: "Task: T1",
      description: "",
    })).toEqual({ kind: "non-implementation" });
  });

  it("restricts the standalone marker to review and verifier agents", () => {
    expect(classifyTaskExecutionSpawn({
      agentType: "loom:code-reviewer",
      prompt: "LOOM_REVIEW_CONTEXT: standalone\nReview the frozen scope",
      description: "",
    })).toEqual({ kind: "standalone" });
    expect(classifyTaskExecutionSpawn({
      agentType: "review-verifier-agent",
      prompt: "LOOM_REVIEW_CONTEXT: standalone\nJudge the manifest",
      description: "",
    })).toEqual({ kind: "standalone" });
    expect(classifyTaskExecutionSpawn({
      agentType: "code-implementer-agent",
      prompt: "LOOM_REVIEW_CONTEXT: standalone\nTask ID: T1",
      description: "",
    })).toEqual({
      kind: "implementation",
      prompt: "LOOM_REVIEW_CONTEXT: standalone\nTask ID: T1",
      description: "",
    });
  });

  it("requires every implementation spawn to bind one existing task exactly once", () => {
    const state = mkState([mkTask({ id: "T1", wave: 1 }), mkTask({ id: "T2", wave: 1 })]);
    const implementation = (prompt: string) => ({ kind: "implementation" as const, prompt, description: "" });

    expect(parseImplementationTaskBindings(state, [implementation("Task ID: T1"), implementation("Task ID: T2")]))
      .toEqual({ ok: true, taskIds: ["T1", "T2"] });
    expect(parseImplementationTaskBindings(state, [implementation("implement this")]))
      .toEqual({ ok: false, error: expect.stringContaining("no extractable Task ID") });
    expect(parseImplementationTaskBindings(state, [implementation("Task ID: T99")]))
      .toEqual({ ok: false, error: expect.stringContaining("unknown task T99") });
    expect(parseImplementationTaskBindings(state, [implementation("Task ID: T1"), implementation("Task ID: T1")]))
      .toEqual({ ok: false, error: expect.stringContaining("more than once") });
  });
});

describe("validate-task-execution — transport-neutral core decision", () => {
  it("returns eligibility data without HookResult tags or transport prefixes", () => {
    const eligible = taskExecutionDecision(mkState([mkTask({ id: "T1", wave: 1 })]), "T1");
    const ineligible = taskExecutionDecision(
      mkState([mkTask({ id: "T1", wave: 1, status: "completed" })]),
      "T1",
    );

    expect(eligible).toEqual({ kind: "eligible" });
    expect(ineligible).toEqual({
      kind: "ineligible",
      reason: "Cannot execute T1 because it is already completed.",
    });
    expect(JSON.stringify([eligible, ineligible])).not.toContain("BLOCKED:");
  });
});

describe("validate-task-execution — lazy task graph authority", () => {
  it("honors LOOM_STATE_PATH set after the module was imported", async () => {
    const root = canonicalTempDir("loom-lazy-task-graph-");
    const statePath = join(root, "active_task_graph.json");
    const previous = process.env.LOOM_STATE_PATH;
    writeFileSync(statePath, JSON.stringify(mkState([mkTask({ id: "T1", wave: 1 })])));
    process.env.LOOM_STATE_PATH = statePath;
    try {
      const result = await validateTaskExecutionBatch([{
        kind: "implementation",
        prompt: "implement this without a binding",
        description: "",
      }]);
      expect(result).toMatchObject({ kind: "block", message: expect.stringContaining("no extractable Task ID") });
    } finally {
      if (previous === undefined) delete process.env.LOOM_STATE_PATH;
      else process.env.LOOM_STATE_PATH = previous;
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("validate-task-execution — repository proof boundary", () => {
  it.each(["not-a-repository", "unborn-repository"])(
    "blocks an active implementation spawn in %s",
    async (scenario) => {
      const root = canonicalTempDir("loom-task-execution-git-");
      const statePath = join(root, "active_task_graph.json");
      const previousState = process.env.LOOM_STATE_PATH;
      const previousProject = process.env.CLAUDE_PROJECT_DIR;
      writeFileSync(statePath, JSON.stringify(mkState([mkTask({ id: "T1", wave: 1 })])));
      if (scenario === "unborn-repository") {
        const { execFileSync } = await import("node:child_process");
        execFileSync("git", ["init", "--quiet"], { cwd: root });
      }
      process.env.LOOM_STATE_PATH = statePath;
      process.env.CLAUDE_PROJECT_DIR = root;
      try {
        const result = await validateTaskExecutionBatch([{
          kind: "implementation",
          prompt: "Task ID: T1",
          description: "",
        }]);
        expect(result).toMatchObject({
          kind: "block",
          message: expect.stringContaining("Cannot capture implementation baseline"),
        });
      } finally {
        if (previousState === undefined) delete process.env.LOOM_STATE_PATH;
        else process.env.LOOM_STATE_PATH = previousState;
        if (previousProject === undefined) delete process.env.CLAUDE_PROJECT_DIR;
        else process.env.CLAUDE_PROJECT_DIR = previousProject;
        rmSync(root, { recursive: true, force: true });
      }
    },
  );
});

describe("validate-task-execution — exclusive ownership", () => {
  const scoped = (id: string, path: string) => mkTask({ id, wave: 1, file_list: [path] });

  it("rejects an already-executing task", () => {
    const state = mkState([scoped("T1", "src/a.ts")], { executing_tasks: ["T1"] });
    expect(taskExecutionOwnershipError(state, ["T1"], "parallel")).toContain("already executing");
  });

  it("rejects parallel siblings with overlapping declared paths", () => {
    const state = mkState([scoped("T1", "src/a.ts"), scoped("T2", "src/a.ts")]);
    expect(taskExecutionOwnershipError(state, ["T1", "T2"], "parallel"))
      .toContain("both declare src/a.ts");
  });

  it("rejects a directory artifact overlapping a path below it, in either direction", () => {
    const tasks = [scoped("T1", "calibration/run"), scoped("T2", "calibration/run/result.json")];
    expect(taskExecutionOwnershipError(mkState(tasks), ["T1", "T2"], "parallel"))
      .toContain("both declare calibration/run");
    expect(taskExecutionOwnershipError(mkState(tasks), ["T2", "T1"], "parallel"))
      .toContain("both declare calibration/run/result.json");
    expect(taskExecutionOwnershipError(mkState(tasks, { executing_tasks: ["T1"] }), ["T2"], "parallel"))
      .toContain("T1 owns declared path calibration/run/result.json");
  });

  it("does not treat a name-prefix sibling as overlapping a directory artifact", () => {
    const state = mkState([scoped("T1", "calibration/run"), scoped("T2", "calibration/runner.ts")]);
    expect(taskExecutionOwnershipError(state, ["T1", "T2"], "parallel")).toBeNull();
  });

  it("rejects overlap with an active same-wave owner", () => {
    const state = mkState(
      [scoped("T1", "src/a.ts"), scoped("T2", "src/a.ts")],
      { executing_tasks: ["T1"] },
    );
    expect(taskExecutionOwnershipError(state, ["T2"], "parallel"))
      .toContain("T1 owns declared path src/a.ts");
  });

  // A reservation commits during PreToolUse, before the sibling PreToolUse
  // gates vote. On Claude Code those gates are separate processes with no
  // shared rollback, so a spawn one of them denies strands `executing_tasks`
  // with no SubagentStop ever coming to clear it.
  describe("reservations whose agent is proven gone", () => {
    it("lets a reclaimable reservation re-claim its own task", () => {
      const state = mkState([scoped("T1", "src/a.ts")], { executing_tasks: ["T1"] });

      expect(taskExecutionOwnershipError(state, ["T1"], "parallel")).toContain("already executing");
      expect(taskExecutionOwnershipError(state, ["T1"], "parallel", goneReservations("T1"))).toBeNull();
    });

    it("releases the declared paths a reclaimable reservation was holding hostage", () => {
      const state = mkState(
        [scoped("T1", "src/a.ts"), scoped("T2", "src/a.ts")],
        { executing_tasks: ["T1"] },
      );

      expect(taskExecutionOwnershipError(state, ["T2"], "parallel"))
        .toContain("T1 owns declared path src/a.ts");
      expect(taskExecutionOwnershipError(state, ["T2"], "parallel", goneReservations("T1"))).toBeNull();
    });

    it("releases only the proven reservations, never the rest of the roster", () => {
      const state = mkState(
        [scoped("T1", "src/a.ts"), scoped("T2", "src/b.ts"), scoped("T3", "src/b.ts")],
        { executing_tasks: ["T1", "T2"] },
      );

      // T1 proven gone; T2 is not judged, so it still owns src/b.ts.
      expect(taskExecutionOwnershipError(state, ["T3"], "parallel", goneReservations("T1")))
        .toContain("T2 owns declared path src/b.ts");
      expect(taskExecutionOwnershipError(state, ["T1"], "parallel", goneReservations("T1"))).toBeNull();
    });

    it("keeps preflight and the locked re-check on the same judgment", () => {
      const input = [{ kind: "implementation" as const, prompt: "Task ID: T1", description: "" }];
      const baseline = [{ artifact: "src/a.ts", snapshot: { kind: "missing" as const } }];
      const baselines = new Map([[
        "T1",
        { proof: baseline, attempt: baseline, repositoryAttempt: [], repositoryObservation: [] },
      ]]);
      const state = mkState([scoped("T1", "src/a.ts")], {
        current_wave: 1,
        executing_tasks: ["T1"],
      });

      // Without the judgment the locked re-check would reject a spawn that
      // preflight had already accepted.
      expect(taskExecutionRegistrationError(state, input, ["T1"], "parallel", baselines))
        .toContain("already executing");
      expect(taskExecutionRegistrationError(
        state, input, ["T1"], "parallel", baselines, goneReservations("T1"),
      )).toBeNull();
    });
  });

  it("rejects sequential overlap until each child can receive a fresh baseline", () => {
    const state = mkState([scoped("T1", "src/a.ts"), scoped("T2", "src/a.ts")]);
    expect(taskExecutionOwnershipError(state, ["T1", "T2"], "sequential"))
      .toContain("separate subagent calls");
  });

  it("allows a sequential chain with disjoint proof scopes", () => {
    const state = mkState([scoped("T1", "src/a.ts"), scoped("T2", "src/b.ts")]);
    expect(taskExecutionOwnershipError(state, ["T1", "T2"], "sequential")).toBeNull();
  });

  it("re-evaluating against a newer locked snapshot catches stale preflight ownership", () => {
    const tasks = [scoped("T1", "src/a.ts"), scoped("T2", "src/a.ts")];
    expect(taskExecutionOwnershipError(mkState(tasks), ["T2"], "parallel")).toBeNull();
    expect(taskExecutionOwnershipError(
      mkState(tasks, { executing_tasks: ["T1"] }),
      ["T2"],
      "parallel",
    )).toContain("T1 owns declared path");
  });

  it("revalidates status, wave authority, and artifact scope under the lock", () => {
    const input = [{ kind: "implementation" as const, prompt: "Task ID: T1", description: "" }];
    const baseline = [{ artifact: "src/a.ts", snapshot: { kind: "missing" as const } }];
    const baselines = new Map([[
      "T1",
      { proof: baseline, attempt: baseline, repositoryAttempt: [], repositoryObservation: [] },
    ]]);
    const pending = scoped("T1", "src/a.ts");

    expect(taskExecutionRegistrationError(
      mkState([pending], { current_wave: 1 }), input, ["T1"], "parallel", baselines,
    )).toBeNull();
    expect(taskExecutionRegistrationError(
      mkState([taskFixture({ ...pending, status: "completed" })], { current_wave: 1 }),
      input, ["T1"], "parallel", baselines,
    )).toContain("already completed");
    expect(taskExecutionRegistrationError(
      mkState([{ ...pending, wave: 2 }], { current_wave: 1 }),
      input, ["T1"], "parallel", baselines,
    )).toContain("current wave is 1");
    expect(taskExecutionRegistrationError(
      mkState([{ ...pending, file_list: ["src/changed.ts"] }], { current_wave: 1 }),
      input, ["T1"], "parallel", baselines,
    )).toContain("artifact scope changed");
  });
});

describe("validate-task-execution — reservation liveness at registration (ADR-0123)", () => {
  const T0 = Date.parse("2026-01-01T00:00:00.000Z");
  const WINDOW = RESERVATION_START_WINDOW_MS;
  const reserved = (id: string, atMs: number, status: Task["status"] = "pending"): Task => mkTask({
    id, wave: 1, status, file_list: [`src/${id}.ts`],
    ...heldReservation(id, new Date(atMs).toISOString(), { reservationId: `reservation-${id}` }),
  });
  /** The reservations registration would reclaim, judged as it judges them: one observation, then the pure policy. */
  const reclaimable = (state: TaskGraph, graph: GraphAgentObservation, nowMs: number) =>
    [...reclaimableFrom(state, reservationLivenessByTask(state, graphObservedAt(nowMs, graph)))];

  it("shields a freshly committed reservation from reclamation (scenario A: live sibling mid-startup)", () => {
    // T1 was reserved an instant ago and its agent has not reached SubagentStart
    // yet: nothing claims it and no roster serves the graph. A parallel
    // sibling's registration must NOT reclaim it.
    const state = mkState([reserved("T1", T0)], { executing_tasks: ["T1"] });
    expect(reclaimable(state, NO_GRAPH_AGENTS, T0 + 5_000)).toEqual([]);
  });

  it("reclaims an unclaimed reservation once its start window passes with no agent that may serve it", () => {
    const state = mkState([reserved("T1", T0)], { executing_tasks: ["T1"] });
    expect(reclaimable(state, NO_GRAPH_AGENTS, T0 + WINDOW - 1)).toEqual([]);
    expect(reclaimable(state, NO_GRAPH_AGENTS, T0 + WINDOW)).toEqual([["T1", "unclaimed"]]);
  });

  it("never reclaims an unclaimed reservation while an unbound implementer is live for the graph, at any age", () => {
    const state = mkState([reserved("T1", T0)], { executing_tasks: ["T1"] });
    expect(reclaimable(state, LIVE_UNBOUND_IMPLEMENTER, T0 + WINDOW * 100)).toEqual([]);
  });

  it("reclaims a stranded reservation on an implemented or failed Task (a refused remediation spawn)", () => {
    const implemented = mkState([reserved("T1", T0, "implemented")], { executing_tasks: ["T1"] });
    const failed = mkState([reserved("T1", T0, "failed")], { executing_tasks: ["T1"] });
    expect(reclaimable(implemented, NO_GRAPH_AGENTS, T0 + WINDOW)).toEqual([["T1", "unclaimed"]]);
    expect(reclaimable(failed, NO_GRAPH_AGENTS, T0 + WINDOW)).toEqual([["T1", "unclaimed"]]);
  });

  it("never reclaims a completed Task, which can no longer be executed at all", () => {
    const state = mkState([reserved("T1", T0, "completed")], { executing_tasks: ["T1"] });
    expect(reclaimable(state, NO_GRAPH_AGENTS, T0 + WINDOW * 100)).toEqual([]);
  });

  it("does not treat a pre-parse orphan reservation as reclaim authority", () => {
    const state = mkState([reserved("T1", T0)], { executing_tasks: ["T1", "T404"] });
    expect(reclaimable(state, NO_GRAPH_AGENTS, T0 + WINDOW)).toEqual([["T1", "unclaimed"]]);
  });

  it("closes the double-registration race (scenario B): a fresh reservation is not re-reclaimed under the lock", () => {
    // Two concurrent retries of a genuinely stranded T1, judged by one observation.
    const preflight = mkState([reserved("T1", T0 - WINDOW - 60_000)], { executing_tasks: ["T1"] });
    expect(reclaimable(preflight, NO_GRAPH_AGENTS, T0)).toEqual([["T1", "unclaimed"]]);

    // Spawn A wins the lock and commits a fresh reservation. Spawn B re-derives
    // liveness against THIS locked graph and sees an unclaimed reservation
    // inside its start window, so its locked ownership re-check blocks.
    const afterA = mkState([reserved("T1", T0)], { executing_tasks: ["T1"] });
    const lockedForB = reservationLivenessByTask(afterA, graphObservedAt(T0 + 10));
    expect([...reclaimableFrom(afterA, lockedForB)]).toEqual([]);
    expect(taskExecutionOwnershipError(afterA, ["T1"], "parallel", lockedForB))
      .toContain("already executing: its reservation is held because awaiting its agent's start");
  });

  it("holds every reservation when the graph's agents could not be observed, and the refusal says why", () => {
    const state = mkState([reserved("T1", T0 - WINDOW * 100)], { executing_tasks: ["T1"] });
    const unobserved = reservationLivenessByTask(state, { kind: "unavailable", reason: "cannot read /tmp/claude-subagents (EACCES)" });
    expect([...reclaimableFrom(state, unobserved)]).toEqual([]);
    expect(taskExecutionOwnershipError(state, ["T1"], "parallel", unobserved)).toBe(
      "Task T1 is already executing: its reservation is held because its agent cannot be judged: " +
        "the graph's agents could not be observed (cannot read /tmp/claude-subagents (EACCES)).",
    );
  });
});

describe("validate-task-execution — retry baselines", () => {
  it("preserves the first proof boundary and refreshes the attempt boundary on retry", () => {
    const originalBaseline = [{
      artifact: "src/a.ts",
      snapshot: { kind: "sha256" as const, digest: "a".repeat(64) },
    }];
    const retryBaseline = [{
      artifact: "src/a.ts",
      snapshot: { kind: "sha256" as const, digest: "b".repeat(64) },
    }];
    const existing = mkTask({
      id: "T1", wave: 1, start_sha: "1".repeat(40), artifact_baseline: originalBaseline,
    });

    const retryAttemptBaseline = [
      ...retryBaseline,
      { artifact: "tests/a.test.ts", snapshot: { kind: "missing" as const } },
    ];
    const repositoryAttemptBaseline = [{
      artifact: "dirty-before-spawn.ts",
      snapshot: { kind: "sha256" as const, digest: "c".repeat(64) },
    }];
    const registered = registerTaskExecutionBaseline(
      existing,
      "2".repeat(40),
      retryBaseline,
      retryAttemptBaseline,
      repositoryAttemptBaseline,
    );

    expect(registered.start_sha).toBe("1".repeat(40));
    expect(registered.artifact_baseline).toBe(originalBaseline);
    expect(registered.attempt_artifact_baseline).toBe(retryAttemptBaseline);
    expect(registered.attempt_repository_baseline).toBe(repositoryAttemptBaseline);
  });

  it("fills a missing execution boundary on first spawn", () => {
    const captured = [{ artifact: "src/a.ts", snapshot: { kind: "missing" as const } }];
    const registered = registerTaskExecutionBaseline(
      mkTask({ id: "T1", wave: 1 }),
      "1".repeat(40),
      captured,
    );

    expect(registered.start_sha).toBe("1".repeat(40));
    expect(registered.artifact_baseline).toBe(captured);
    expect(registered.attempt_artifact_baseline).toBe(captured);
    expect(registered.attempt_repository_baseline).toEqual([]);
  });
});

describe("validate-task-execution — wave gates", () => {
  it("blocks task in wave 2 when current_wave=1", () => {
    const state = mkState(
      [mkTask({ id: "T1", wave: 2 })],
      { current_wave: 1 },
    );
    const result = validateExecution("T1", state);
    expect(result.kind).toBe("block");
  });

  it("allows task in wave 1 when current_wave=1", () => {
    const state = mkState(
      [mkTask({ id: "T1", wave: 1 })],
      { current_wave: 1 },
    );
    expect(validateExecution("T1", state).kind).toBe("allow");
  });

  it("blocks a completed task from acquiring a new implementation reservation", () => {
    const state = mkState([mkTask({ id: "T1", wave: 1, status: "completed" })]);
    expect(validateExecution("T1", state)).toMatchObject({
      kind: "block",
      reason: expect.stringContaining("already completed"),
    });
  });

  it("allows task in wave 1 when current_wave=2 (earlier wave ok)", () => {
    const state = mkState(
      [mkTask({ id: "T1", wave: 1 })],
      { current_wave: 2 },
    );
    expect(validateExecution("T1", state).kind).toBe("allow");
  });

  it("allows unknown task ID (passthrough)", () => {
    const state = mkState([mkTask({ id: "T1", wave: 1 })]);
    expect(validateExecution("T99", state).kind).toBe("allow");
  });
});

describe("validate-task-execution — dependency gates", () => {
  it("blocks when dependency is pending", () => {
    const state = mkState([
      mkTask({ id: "T1", wave: 1, status: "completed" }),
      mkTask({ id: "T2", wave: 1, status: "pending" }),
      mkTask({ id: "T3", wave: 2, depends_on: ["T1", "T2"] }),
    ], { current_wave: 2 });

    const result = validateExecution("T3", state);
    expect(result.kind).toBe("block");
  });

  it("blocks when dependency is implemented (not completed)", () => {
    const state = mkState([
      mkTask({ id: "T1", wave: 1, status: "implemented" }),
      mkTask({ id: "T2", wave: 2, depends_on: ["T1"] }),
    ], { current_wave: 2 });

    const result = validateExecution("T2", state);
    expect(result.kind).toBe("block");
  });

  it("allows when all dependencies completed", () => {
    const state = mkState([
      mkTask({ id: "T1", wave: 1, status: "completed" }),
      mkTask({ id: "T2", wave: 1, status: "completed" }),
      mkTask({ id: "T3", wave: 2, depends_on: ["T1", "T2"] }),
    ], { current_wave: 2, wave_gates: { "1": mkGate({ reviews_complete: true }) } });

    expect(validateExecution("T3", state).kind).toBe("allow");
  });

  it("allows task with no dependencies", () => {
    const state = mkState(
      [mkTask({ id: "T1", wave: 1 })],
      { current_wave: 1 },
    );
    expect(validateExecution("T1", state).kind).toBe("allow");
  });

  it("blocks when dependency references non-existent task", () => {
    const state = mkState([
      mkTask({ id: "T1", wave: 1, depends_on: ["T99"] }),
    ], { current_wave: 1 });

    const result = validateExecution("T1", state);
    expect(result.kind).toBe("block");
    if (result.kind === "block") {
      expect(result.reason).toContain("not found");
    }
  });
});

describe("validate-task-execution — review gate (previous wave)", () => {
  it("blocks wave 2 task when wave 1 reviews not complete", () => {
    const state = mkState([
      mkTask({ id: "T1", wave: 1, status: "completed" }),
      mkTask({ id: "T2", wave: 2 }),
    ], {
      current_wave: 2,
      wave_gates: { "1": mkGate({ reviews_complete: false }) },
    });

    const result = validateExecution("T2", state);
    expect(result.kind).toBe("block");
  });

  it("allows wave 2 task when wave 1 reviews complete", () => {
    const state = mkState([
      mkTask({ id: "T1", wave: 1, status: "completed" }),
      mkTask({ id: "T2", wave: 2 }),
    ], {
      current_wave: 2,
      wave_gates: { "1": mkGate({ reviews_complete: true }) },
    });

    expect(validateExecution("T2", state).kind).toBe("allow");
  });

  it("no review gate check for wave 1 tasks", () => {
    const state = mkState([
      mkTask({ id: "T1", wave: 1 }),
    ], { current_wave: 1 });

    expect(validateExecution("T1", state).kind).toBe("allow");
  });

  it("names a previous wave blocked solely by critical spec-check findings", () => {
    const state = mkState([
      mkTask({ id: "T1", wave: 1, status: "completed" }),
      mkTask({ id: "T2", wave: 2 }),
    ], {
      current_wave: 2,
      wave_gates: { "1": mkGate({ reviews_complete: false, blocked: true }) },
      spec_check: capturedSpecCheck({
        wave: 1,
        runAt: "2026-08-20T00:00:00.000Z",
        criticalFindings: ["spec contract drift"],
      }),
    });

    const result = validateExecution("T2", state);

    expect(result).toEqual({
      kind: "block",
      reason: expect.stringContaining("1 critical spec-check findings"),
    });
  });

  it("blocks when prev gate is blocked", () => {
    const state = mkState([
      mkTask({ id: "T1", wave: 2 }),
    ], {
      current_wave: 2,
      wave_gates: { "1": mkGate({ reviews_complete: false, blocked: true }) },
    });

    const result = validateExecution("T1", state);
    expect(result.kind).toBe("block");
  });

  it("no gate entry for previous wave → allows (gate undefined)", () => {
    const state = mkState([
      mkTask({ id: "T1", wave: 2 }),
    ], { current_wave: 2, wave_gates: {} });

    expect(validateExecution("T1", state).kind).toBe("allow");
  });
});

describe("validate-task-execution — combined scenarios", () => {
  it("full happy path: 2 waves, deps met, gates passed", () => {
    const state = mkState([
      mkTask({ id: "T1", wave: 1, status: "completed" }),
      mkTask({ id: "T2", wave: 1, status: "completed" }),
      mkTask({ id: "T3", wave: 2, depends_on: ["T1", "T2"] }),
    ], {
      current_wave: 2,
      wave_gates: { "1": mkGate({ impl_complete: true, reviews_complete: true }) },
    });

    expect(validateExecution("T3", state).kind).toBe("allow");
  });

  it("wave ok + deps ok but review gate fails → block", () => {
    const state = mkState([
      mkTask({ id: "T1", wave: 1, status: "completed" }),
      mkTask({ id: "T2", wave: 2, depends_on: ["T1"] }),
    ], {
      current_wave: 2,
      wave_gates: { "1": mkGate({ reviews_complete: false }) },
    });

    expect(validateExecution("T2", state).kind).toBe("block");
  });

  it("default current_wave is 1 when undefined", () => {
    const state = mkState([
      mkTask({ id: "T1", wave: 1 }),
      mkTask({ id: "T2", wave: 2 }),
    ]); // current_wave not set → defaults to 1

    expect(validateExecution("T1", state).kind).toBe("allow");
    expect(validateExecution("T2", state).kind).toBe("block");
  });
});
