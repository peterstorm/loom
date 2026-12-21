/**
 * The implementation window's policy, tested at its own seam: one pure
 * classifier from a protected graph and the reservation-liveness observation
 * to a closed outcome, without deriving any status around it.
 */
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import {
  classifyImplementationWindow,
  remediateEscalationCommand,
} from "../../src/core/implementation-window";
import { SPAWN_WIDTH, spawnWidth } from "../../src/core/spawn-width";
import { deriveLoomStatusFromParsedGraph } from "../../src/core/loom-status";
import { implementationEscalatedLineage } from "../fixtures/implementation-escalation";
import { parseNewTestEvidence, type Task, type TaskGraph } from "../../src/types";
import { evaluateTaskProof } from "../../src/core/proof-obligations";
import { activeWaveGateFixture, completedWaveGateFixture, graphFixture, taskFixture, trustedPassEvidence } from "../fixtures/task-lifecycle";
import { graphObservedAt, heldReservation, LIVE_UNBOUND_IMPLEMENTER } from "../fixtures/graph-agents";
import { type GraphAgentsObservation } from "../../src/core/reservation-liveness";

const abandoned = (supersededBy: string | null) => ({ kind: "terminal-abandoned", reason: "exhausted", supersededBy });
const gate = (terminalOutcome: unknown) =>
  activeWaveGateFixture({ runId: "run.old", wave: 1, authorityDigest: "d".repeat(64), terminalOutcome });

const NOW = Date.parse("2026-10-07T12:00:00.000Z");
/** The graph's agents at NOW: none, or one live implementer whose binding is pending. */
const observed = (unboundImplementer: boolean): GraphAgentsObservation =>
  graphObservedAt(NOW, unboundImplementer ? LIVE_UNBOUND_IMPLEMENTER : undefined);

const task = (id: string, overrides: Partial<Parameters<typeof taskFixture>[0]> = {}): Task => taskFixture({
  id, description: id, agent: "code-implementer-agent", wave: 1, depends_on: [], file_list: [`src/${id}.ts`], ...overrides,
});
const executing = (graph: TaskGraph, ids: readonly string[]): TaskGraph => ({ ...graph, executing_tasks: [...ids] });

describe("classifyImplementationWindow", () => {
  describe("outside the window", () => {
    it.each<readonly [string, TaskGraph]>([
      ["no current Wave", { ...graphFixture([task("T1")]), current_wave: undefined }],
      ["a current Wave without Tasks", graphFixture([task("T1", { wave: 2 })])],
      ["terminal history for the current Wave",
        { ...graphFixture([task("T1")]), wave_gate_history: [completedWaveGateFixture({ runId: "run.done", wave: 1 })] }],
      ["a live registration", { ...graphFixture([task("T1")]), active_wave_gate: gate(null) }],
      ["a registration for another Wave",
        { ...graphFixture([task("T1")]), active_wave_gate: activeWaveGateFixture({
          runId: "run.old", wave: 2, authorityDigest: "d".repeat(64), terminalOutcome: abandoned(null) }) }],
    ])("is not in the window with %s", (_name, graph) => {
      expect(classifyImplementationWindow(graph, observed(false), [], SPAWN_WIDTH["claude-code"])).toEqual({ kind: "not-in-window" });
    });
  });

  it("dispatches a pending Task and names it pending", () => {
    const window = classifyImplementationWindow(graphFixture([task("T1")]), observed(false), [], SPAWN_WIDTH["claude-code"]);
    expect(window).toMatchObject({
      kind: "window", wave: 1, pendingTaskIds: ["T1"], activeTaskIds: [], escalated: [],
      recovery: { kind: "spawn-wave-implementation", wave: 1, dispatches: [{ taskId: "T1" }] },
    });
  });

  it.each([null, "run.next"])("stays inside the window under an abandoned registration with successor %s", (successor) => {
    const graph: TaskGraph = { ...graphFixture([task("T1")]), active_wave_gate: gate(abandoned(successor)) };
    expect(classifyImplementationWindow(graph, observed(false), [], SPAWN_WIDTH["claude-code"]).kind).toBe("window");
  });

  // Only the named successor may register the Wave, so the
  // start recovery must name it instead of inviting a fresh run id.
  it.each([
    [null, { kind: "start-wave-gate", wave: 1 }],
    ["run.next", { kind: "start-successor-wave-gate", wave: 1, runId: "run.next", abandonedRunId: "run.old" }],
  ] as const)("starts the run a tombstone with successor %s authorizes", (successor, recovery) => {
    const startReady = task("T1", {
      status: "implemented",
      file_list: [],
      proof: evaluateTaskProof(
        { declaredArtifactExpectation: "changed", newTestsRequired: true, declaredArtifacts: [] },
        trustedPassEvidence([]),
      ),
      test_result: { verdict: "trusted-pass" },
      test_evidence: "1 passed",
      new_test_observation: parseNewTestEvidence(true, "1 new test"),
    });
    const graph: TaskGraph = { ...graphFixture([startReady]), active_wave_gate: gate(abandoned(successor)) };
    expect(classifyImplementationWindow(graph, observed(false), [], SPAWN_WIDTH["claude-code"])).toMatchObject({ kind: "window", recovery });
  });

  it("awaits a live reservation and never dispatches it", () => {
    const graph = executing(graphFixture([task("T1", heldReservation("T1", new Date(NOW).toISOString()))]), ["T1"]);
    expect(classifyImplementationWindow(graph, observed(true), [], SPAWN_WIDTH["claude-code"])).toMatchObject({
      kind: "window", activeTaskIds: ["T1"],
      recovery: { kind: "await-wave-implementation", wave: 1, activeTaskIds: ["T1"] },
    });
  });

  it("reclaims a policy-expired reservation and dispatches it again", () => {
    const graph = executing(graphFixture([task("T1", heldReservation("T1", "2000-01-01T00:00:00.000Z"))]), ["T1"]);
    expect(classifyImplementationWindow(graph, observed(false), [], SPAWN_WIDTH["claude-code"])).toMatchObject({
      kind: "window", activeTaskIds: [],
      recovery: { kind: "spawn-wave-implementation", dispatches: [{ taskId: "T1" }] },
    });
  });

  it("keeps a reservation active, fail-closed, when liveness was never observed", () => {
    const graph = executing(graphFixture([task("T1", heldReservation("T1", "2000-01-01T00:00:00.000Z"))]), ["T1"]);
    expect(classifyImplementationWindow(graph, undefined, [], SPAWN_WIDTH["claude-code"])).toMatchObject({
      kind: "window", recovery: { kind: "await-wave-implementation" },
    });
  });

  it("is unavailable when a reservation exists but liveness is unavailable", () => {
    const graph = executing(graphFixture([task("T1", heldReservation("T1", new Date(NOW).toISOString()))]), ["T1"]);
    expect(classifyImplementationWindow(graph, { kind: "unavailable", reason: "registry unreadable" }, [], SPAWN_WIDTH["claude-code"])).toEqual({
      kind: "unavailable",
      message: "cannot determine implementation reservation liveness: registry unreadable",
    });
  });

  it.each<readonly [string, TaskGraph, string]>([
    ["a completed Task that retains a reservation",
      executing(graphFixture([task("T1", { status: "completed" })]), ["T1"]),
      "T1 is completed but retains implementation reservation authority; repair the Task Graph"],
    ["a timestamp-less legacy reservation",
      executing(graphFixture([task("T1")]), ["T1"]),
      "T1 has timestamp-less legacy implementation authority that canonical status cannot reclaim; repair or migrate the Task Graph"],
  ])("reports %s as a Task-scoped contradiction", (_name, graph, message) => {
    expect(classifyImplementationWindow(graph, observed(false), [], SPAWN_WIDTH["claude-code"])).toEqual({
      kind: "contradiction",
      reason: { kind: "authority-contradiction", message, taskId: "T1" },
    });
  });

  describe("an escalated Task", () => {
    const { retry, escalation } = implementationEscalatedLineage();
    const escalatedGraph = graphFixture([task("T1", {
      implementation_attempt_history: [retry, escalation],
      implementation_retry_protocol: 2,
      implementation_retry_history_start: 0,
    } as never)]);
    const command = `helper orchestration remediate --task 'T1' --receipt '${escalation.receiptId}' ` +
      `--reason '<why a fresh attempt is now sanctioned>'`;

    it("renders the exact remediate command, quoting every operand", () => {
      expect(remediateEscalationCommand({ taskId: "T1", receiptId: escalation.receiptId }))
        .toBe(command);
      expect(remediateEscalationCommand({ taskId: "T1", receiptId: "it's" }))
        .toContain(`--receipt 'it'\\''s'`);
    });

    it("names the remediate recovery in the window message", () => {
      const window = classifyImplementationWindow(escalatedGraph, observed(false), [], SPAWN_WIDTH["claude-code"]);
      expect(window).toMatchObject({ kind: "window", recovery: { kind: "escalate-wave-implementation" } });
      if (window.kind !== "window") return;
      expect(window.message).toBe(
        "Wave 1 requires implementation escalation; 1 task(s) reached a terminal implementation failure. " +
        "Fix the cause, then remediate each Task with the helper orchestration remediate command on its status reason",
      );
    });

    it("gives each escalated Task's status reason its exact remediate command", () => {
      const status = deriveLoomStatusFromParsedGraph({ ok: true, value: escalatedGraph }, {
        loadPlanModels: () => ({ kind: "none" }),
        filePresence: () => ({ ok: true, exists: true }),
        implementationReservations: observed(false),
      });
      const reason = status.next.reasons.find(({ kind }) => kind === "implementation-escalation-required");
      expect(reason?.taskId).toBe("T1");
      expect(reason?.message).toBe(
        `Task T1 exhausted semantic attempt 2, a terminal implementation failure (${escalation.failureKinds.join(", ")}); ` +
        `after fixing the cause, remediate it: ${command}`,
      );
    });
  });

  describe("the spawn width (loom#368, ADR-0156)", () => {
    const ids = (count: number, from = 1): readonly string[] => Array.from({ length: count }, (_, index) => `T${index + from}`);
    /** `ready` pending Tasks after `active` Tasks holding a reservation that stays active (liveness never observed). */
    const wave = (active: number, ready: number): TaskGraph => executing(graphFixture([
      ...ids(active).map((id) => task(id, heldReservation(id, new Date(NOW).toISOString()))),
      ...ids(ready, active + 1).map((id) => task(id)),
    ]), ids(active));

    it("offers only as many ready Tasks as the width, in graph order, and names how many more wait", () => {
      expect(classifyImplementationWindow(wave(0, 5), undefined, [], spawnWidth(3))).toMatchObject({
        kind: "window",
        message: expect.stringMatching(/3 task\(s\) are ready to dispatch; 2 more ready task\(s\) wait for the spawn width of 3 to free up$/),
        recovery: { kind: "spawn-wave-implementation", dispatches: [{ taskId: "T1" }, { taskId: "T2" }, { taskId: "T3" }] },
      });
    });

    it("counts the Wave's active Tasks against the width", () => {
      expect(classifyImplementationWindow(wave(1, 4), undefined, [], spawnWidth(3))).toMatchObject({
        kind: "window",
        activeTaskIds: ["T1"],
        message: expect.stringContaining("2 more ready task(s) wait for the spawn width of 3"),
        recovery: { kind: "spawn-wave-implementation", dispatches: [{ taskId: "T2" }, { taskId: "T3" }] },
      });
    });

    it("awaits the active Tasks when they fill the width, naming the ready ones that wait", () => {
      expect(classifyImplementationWindow(wave(2, 2), undefined, [], spawnWidth(2))).toMatchObject({
        kind: "window",
        message: expect.stringMatching(/wait for 2 active task\(s\); 2 more ready task\(s\) wait for the spawn width of 2 to free up$/),
        recovery: { kind: "await-wave-implementation", activeTaskIds: ["T1", "T2"] },
      });
    });

    it("says nothing about the width when every ready Task fits", () => {
      const window = classifyImplementationWindow(wave(1, 2), undefined, [], spawnWidth(3));
      expect(window).toMatchObject({ recovery: { kind: "spawn-wave-implementation", dispatches: [{ taskId: "T2" }, { taskId: "T3" }] } });
      expect(window.kind === "window" && window.message).not.toContain("spawn width");
    });

    it("never offers more than the headroom, and offers the ready Tasks in graph order", () => {
      fc.assert(fc.property(
        fc.integer({ min: 0, max: 6 }),
        fc.integer({ min: 1, max: 12 }),
        fc.integer({ min: 1, max: 10 }),
        (active, ready, width) => {
          const window = classifyImplementationWindow(wave(active, ready), undefined, [], spawnWidth(width));
          if (window.kind !== "window") throw new Error(`expected a window, got ${window.kind}`);
          const offered = window.recovery.kind === "spawn-wave-implementation"
            ? window.recovery.dispatches.map(({ taskId }) => taskId)
            : [];
          expect(offered.length + active).toBeLessThanOrEqual(Math.max(width, active));
          expect(offered).toEqual(ids(ready, active + 1).slice(0, offered.length));
          // Nothing ready is starved while there is room: a Task is withheld only for want of width.
          expect(offered.length).toBe(Math.min(ready, Math.max(0, width - active)));
          expect(window.recovery.kind).toBe(offered.length > 0 ? "spawn-wave-implementation" : "await-wave-implementation");
        },
      ), { numRuns: 200 });
    });
  });

  it("asks for the Wave Gate, or its start repair, once nothing is outstanding", () => {
    const window = classifyImplementationWindow(graphFixture([task("T1", { status: "implemented" })]), observed(false), [], SPAWN_WIDTH["claude-code"]);
    expect(window.kind).toBe("window");
    if (window.kind !== "window") return;
    expect(["start-wave-gate", "repair-wave-start-readiness"]).toContain(window.recovery.kind);
    expect(window.pendingTaskIds).toEqual([]);
    expect(window.activeTaskIds).toEqual([]);
  });
});
