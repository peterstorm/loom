/**
 * `add-dependency` (ADR-0081): same-Wave ordering as audited, enforced data.
 * Every committed graph is round-tripped through the State File parser, so an
 * edit that would load back corrupt fails here.
 */
import { describe, expect, it } from "vitest";
import {
  addDependency,
  parseAddDependencyArgs,
  type AddDependencyRefusal,
  type AddDependencyRequest,
} from "../../src/core/task-dependency-edit";
import { dispatchHoldMessage, dispatchHoldOf } from "../../src/core/dispatch-holds";
import { classifyImplementationWindow } from "../../src/core/implementation-window";
import { armImplementationAttestation } from "../../src/core/implementation-lifecycle";
import { SPAWN_WIDTH } from "../../src/core/spawn-width";
import { taskExecutionDecision } from "../../src/core/validate-task-execution";
import { DISTILL_VERIFICATION_POLICY, serializeVerificationPolicy } from "../../src/core/verification-policy";
import { implementationEscalatedTaskFields } from "../fixtures/implementation-escalation";
import { newWaveGate } from "../../src/core/wave-gate-model";
import { parseTaskGraph } from "../../src/state-file-wire";
import { NO_OBLIGATIONS, parsedDecomposition } from "../fixtures/decompose-capture";
import type { Task, TaskGraph, WaveGate } from "../../src/types";
import { i6RunnerManifest } from "../fixtures/i6-runner-manifest";
import { i6PlanTask } from "../fixtures/i6-plan-task";
import {
  activeWaveGateFixture,
  completedWaveGateFixture,
  protectedGraphFixture,
  satisfiedProof,
  executingGraphFixture,
} from "../fixtures/task-lifecycle";
import { graphObservedAt } from "../fixtures/graph-agents";
import { value } from "../fixtures/parse-result";

const task = i6PlanTask;

/** A Task that has settled its implementation: `implemented`, or `completed` with a passed review. */
const implemented = (id: string, wave: number, files: readonly string[], status: "implemented" | "completed" = "implemented"): Task =>
  task(id, wave, files, {
    status, proof: satisfiedProof([...files], "owed-if-new-tests"), ...(status === "completed" ? { review_status: "passed" as const } : {}),
  });

/** Wave 2 current: T1 of completed Wave 1; T25, T28, T12 pending in Wave 2. */
function graph(tasks?: readonly Task[], overrides: Partial<TaskGraph> = {}): TaskGraph {
  return protectedGraphFixture({
    spec_trace_version: 2,
    current_phase: "execute",
    phase_artifacts: {},
    skipped_phases: [],
    spec_file: null,
    plan_file: null,
    current_wave: 2,
    executing_tasks: [],
    verification_manifest: i6RunnerManifest(),
    wave_gate_history: [completedWaveGateFixture({ runId: "run.wave-1", wave: 1 })],
    tasks: tasks ?? [
      implemented("T1", 1, ["src/t1.ts", "src/t1.test.ts"], "completed"),
      task("T25", 2, ["src/t25.ts", "src/t25.test.ts"]),
      task("T28", 2, ["src/t28.ts", "src/t28.test.ts"]),
      task("T12", 2, ["src/t12.ts", "src/t12.test.ts"]),
    ],
    wave_gates: { "1": newWaveGate(), "2": newWaveGate() },
    ...overrides,
  });
}

const request = (taskId: string, on: readonly string[], reason = "T12 benchmarks the served code"): AddDependencyRequest => {
  const parsed = parseAddDependencyArgs(["--task", taskId, ...on.flatMap((id) => ["--on", id]), "--reason", reason]);
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.value;
};

/** The committed graph, proven to load back through the State File parser. */
const committed = (state: TaskGraph, req: AddDependencyRequest): TaskGraph => {
  const result = addDependency(state, req);
  if (!result.ok || result.value.kind !== "added") throw new Error(`expected an added dependency, got ${JSON.stringify(result)}`);
  const reloaded = parseTaskGraph(JSON.parse(JSON.stringify(result.value.graph)));
  if (!reloaded.ok) throw new Error(`the edited graph does not load back: ${reloaded.error}`);
  return result.value.graph;
};
const refusal = (state: TaskGraph, req: AddDependencyRequest): AddDependencyRefusal => {
  const result = addDependency(state, req);
  if (result.ok) throw new Error(`expected a refusal, got ${result.value.kind}`);
  return result.error;
};
const byId = (state: TaskGraph, id: string): Task => state.tasks.find((candidate) => candidate.id === id)!;
/** The Wave's engine-added distill pass. */
const distill = (id: string): Task => task(id, 2, ["src/t25.ts"], {
  agent: "distill-agent", description: "Distill pass for Wave 2", verification_policy: serializeVerificationPolicy(DISTILL_VERIFICATION_POLICY),
});
/** `state` with `id` armed for attestation, as `helper orchestration attest` leaves it. */
const armed = (state: TaskGraph, id: string): TaskGraph => {
  const { task: attesting } = value(armImplementationAttestation(byId(state, id), { executing: false }));
  return protectedGraphFixture({ ...state, tasks: state.tasks.map((candidate) => (candidate.id === id ? attesting : candidate)) });
};

describe("parseAddDependencyArgs", () => {
  it("accepts a Task, its dependencies and a trimmed reason, in any order", () => {
    expect(parseAddDependencyArgs(["--on", "T25", "--reason", " order ", "--task", "T12", "--on", "T28"])).toEqual({
      ok: true, value: { taskId: "T12", dependsOn: ["T25", "T28"], reason: "order" },
    });
  });

  it.each([
    [["--task", "T12", "--reason", "r"], "--on must name at least one Task"],
    [["--on", "T25", "--reason", "r"], "--task must name the Task"],
    [["--task", "T12", "--on", "T12", "--reason", "r"], "cannot depend on itself"],
    [["--task", "T12", "--on", "T25", "--on", "T25", "--reason", "r"], "--on T25 is given twice"],
    [["--task", "T12", "--on", "T25"], "--reason must say why"],
    [["--task", "T12", "--on", "nope", "--reason", "r"], "--on"],
    [["--task", "T12", "--hold", "T25", "--reason", "r"], "unknown argument '--hold'"],
  ])("refuses %j", (args, problem) => {
    expect(parseAddDependencyArgs(args)).toMatchObject({ ok: false, error: expect.stringContaining(problem) });
  });
});

describe("addDependency", () => {
  it("adds same-Wave and earlier-Wave edges, audited, and loads back", () => {
    const next = committed(graph(), request("T12", ["T25", "T1"]));
    expect(byId(next, "T12").depends_on).toEqual(["T25", "T1"]);
    expect(next.wave_plan_edits).toEqual([{
      schemaVersion: 1, kind: "dependency-added", wave: 2, taskId: "T12", dependsOn: ["T25", "T1"], reason: "T12 benchmarks the served code",
    }]);
  });

  it("is idempotent: repeating an applied edit changes nothing", () => {
    const next = committed(graph(), request("T12", ["T25"]));
    expect(addDependency(next, request("T12", ["T25"]))).toEqual({ ok: true, value: { kind: "unchanged", taskId: "T12" } });
  });

  it("refuses an edge that would close a cycle, naming it", () => {
    const chained = committed(committed(graph(), request("T12", ["T25"])), request("T25", ["T28"]));
    expect(refusal(chained, request("T28", ["T12"]))).toEqual({
      kind: "cycle", message: "T28 → T12 would close the dependency cycle T28 → T12 → T25 → T28",
    });
  });

  it("refuses a cycle closed between two edges of one request", () => {
    const next = committed(graph(), request("T25", ["T28"]));
    expect(refusal(next, request("T28", ["T12", "T25"]))).toMatchObject({ kind: "cycle" });
  });

  it.each<[string, () => TaskGraph, AddDependencyRequest, AddDependencyRefusal["kind"]]>([
    ["an unknown Task", () => graph(), request("T99", ["T25"]), "unknown-task"],
    ["an unknown dependency", () => graph(), request("T12", ["T99"]), "unknown-task"],
    ["a Task outside the active Wave", () => graph(), request("T1", ["T25"]), "not-active-wave"],
    ["a Task that is not pending", () => graph([implemented("T12", 2, ["src/t12.ts", "src/t12.test.ts"]), task("T25", 2, ["src/t25.ts", "src/t25.test.ts"])]), request("T12", ["T25"]), "not-pending"],
    ["a later-Wave dependency", () => graph([task("T12", 2, ["src/t12.ts", "src/t12.test.ts"]), task("T30", 3, ["src/t30.ts", "src/t30.test.ts"])]), request("T12", ["T30"]), "illegal-dependency"],
    ["a live Wave Gate run", () => graph(undefined, { active_wave_gate: activeWaveGateFixture({ runId: "run.wave-2", wave: 2, authorityDigest: "a".repeat(64) }) }), request("T12", ["T25"]), "live-wave-gate"],
    ["an active implementation reservation", () => executingGraphFixture(graph(), ["T28"]), request("T12", ["T25"]), "implementation-active"],
    ["a graph outside the execute Phase", () => graph(undefined, { current_phase: "decompose" }), request("T12", ["T25"]), "not-executing"],
    ["a Distill Task that waits", () => graph([distill("T30"), task("T25", 2, ["src/t25.ts", "src/t25.test.ts"])]), request("T30", ["T25"]), "distill-task"],
    ["a Distill Task as the dependency", () => graph([distill("T30"), task("T25", 2, ["src/t25.ts", "src/t25.test.ts"])]), request("T25", ["T30"]), "illegal-dependency"],
  ])("refuses %s", (_label, state, req, kind) => {
    expect(refusal(state(), req).kind).toBe(kind);
  });
});

describe("addDependency of a Task armed for attestation (ADR-0188)", () => {
  it("gives the waiting Task back the policy and Proof it owed before it was armed, and names it", () => {
    const state = graph();
    const edited = committed(armed(state, "T12"), request("T12", ["T25"]));
    const { depends_on, proof, verification_policy, implementation_attestation } = byId(edited, "T12");
    expect({ depends_on, proof, verification_policy, implementation_attestation }).toEqual({
      depends_on: ["T25"], proof: byId(state, "T12").proof, verification_policy: byId(state, "T12").verification_policy, implementation_attestation: undefined,
    });
    expect(byId(edited, "T28")).toEqual(byId(state, "T28"));
    expect(addDependency(armed(state, "T12"), request("T12", ["T25"]))).toMatchObject({ ok: true, value: { leftAttestation: [{ taskId: "T12", policy: "restored" }] } });
  });

  it("leaves an armed Task armed when only another Task gains an edge, and names nobody", () => {
    const state = armed(graph(), "T28");
    expect(addDependency(state, request("T12", ["T25"]))).toMatchObject({ ok: true, value: { leftAttestation: [] } });
    expect(byId(committed(state, request("T12", ["T25"])), "T28")).toEqual(byId(state, "T28"));
  });
});

describe("the State File and population hold same-Wave edges to their audit", () => {
  it("refuses at load a same-Wave edge no dependency-added audit records", () => {
    const { wave_plan_edits: _audits, ...unaudited } = committed(graph(), request("T12", ["T25"]));
    const loaded = parseTaskGraph(JSON.parse(JSON.stringify(unaudited)));
    expect(loaded).toMatchObject({ ok: false, error: expect.stringContaining("deps must be in earlier wave") });
  });

  it("refuses at load a cycle written around the audits", () => {
    const chained = committed(committed(graph(), request("T12", ["T25"])), request("T25", ["T28"]));
    const tampered = {
      ...chained,
      tasks: chained.tasks.map((candidate) => candidate.id === "T28" ? { ...candidate, depends_on: ["T12"] } : candidate),
      wave_plan_edits: [...(chained.wave_plan_edits ?? []), { schemaVersion: 1, kind: "dependency-added", wave: 2, taskId: "T28", dependsOn: ["T12"], reason: "forged" }],
    };
    expect(parseTaskGraph(JSON.parse(JSON.stringify(tampered)))).toMatchObject({ ok: false, error: expect.stringContaining("dependency cycle") });
  });

  it("refuses an authored payload that splits a coupled file set across Tasks (ADR-0082)", () => {
    // Each Task answers every field, so the coupled-set rule is the only defect.
    const authored = (id: string, wave: number, file_list: readonly string[]) => ({
      id, description: `implement ${id}`, agent: "code-implementer-agent", wave, depends_on: [], spec_anchors: ["FR-001"], spec_contributions: [],
      verification_policy: { regression: { kind: "required" }, new_tests: { kind: "waived", reason: "existing-tests-sufficient" } },
      plan_context: "", file_list, ...NO_OBLIGATIONS,
    });
    const validation = parsedDecomposition({
      spec_trace_version: 2, plan_title: "Bump", plan_file: "plan.md", spec_file: "spec.md",
      tasks: [authored("T1", 1, ["package.json", "src/a.ts"]), authored("T2", 1, ["bun.lock", "src/b.ts"])],
    });
    expect(validation).toEqual({
      ok: false,
      errors: [
        "Task T1: T1 lists package.json but not bun.lock, which changes with it (a package manifest and its lockfile are one coupled file set); one Task takes the whole set",
        "Task T2: T2 lists bun.lock but not package.json, which changes with it (a package manifest and its lockfile are one coupled file set); one Task takes the whole set",
      ],
    });
  });
});

describe("registration applies the same rule", () => {
  const decision = (state: TaskGraph, id: string) => taskExecutionDecision(state, id, [id]);

  it("refuses a same-Wave dependent while its dependency is pending and admits it once the dependency settles", () => {
    const next = committed(graph(), request("T12", ["T25"]));
    expect(decision(next, "T12")).toMatchObject({ kind: "ineligible", reason: expect.stringContaining("depends on T25 of its Wave") });
    const settled = { ...next, tasks: next.tasks.map((candidate) => candidate.id === "T25" ? implemented("T25", 2, ["src/t25.ts", "src/t25.test.ts"]) : candidate) };
    // Wave 1's gate passed, so registration judges T12 on its dependency alone.
    const passed: WaveGate = { ...newWaveGate(), impl_complete: true, tests_passed: true, reviews_complete: true };
    const gated = { ...settled, wave_gates: { ...settled.wave_gates, "1": passed } };
    expect(decision(gated, "T12")).toEqual({ kind: "eligible" });
  });
});

describe("the dependency Dispatch Hold", () => {
  it("withholds a Task until its same-Wave dependency settles, then releases it", () => {
    const next = committed(graph(), request("T12", ["T25"]));
    const hold = dispatchHoldOf(next, new Set(), byId(next, "T12"));
    expect(hold).toEqual({ kind: "dependency", blockers: [{ id: "T25", escalated: false }] });
    expect(dispatchHoldMessage("T12", hold!)).toBe("T12 depends on T25 of its Wave and runs after it settles");
    const settled = { ...next, tasks: next.tasks.map((candidate) => candidate.id === "T25" ? implemented("T25", 2, ["src/t25.ts", "src/t25.test.ts"]) : candidate) };
    expect(dispatchHoldOf(settled, new Set(), byId(settled, "T12"))).toBeNull();
  });

  it("keeps withholding a settled dependency that still holds a reservation", () => {
    const next = committed(graph(), request("T12", ["T25"]));
    const reserved = { ...next, tasks: next.tasks.map((candidate) => candidate.id === "T25" ? implemented("T25", 2, ["src/t25.ts", "src/t25.test.ts"]) : candidate) };
    expect(dispatchHoldOf(reserved, new Set(["T25"]), byId(reserved, "T12"))).toMatchObject({ kind: "dependency", blockers: [{ id: "T25" }] });
  });

  it("names an escalated dependency as blocking, and the Wave's escalation lists the Task behind it", () => {
    const escalatedT1 = { ...task("T1", 2, ["src/t1.ts", "src/t1.test.ts"]), ...implementationEscalatedTaskFields() } as Task;
    const base = graph([escalatedT1, task("T12", 2, ["src/t12.ts", "src/t12.test.ts"])]);
    const next = committed(base, request("T12", ["T1"]));
    const hold = dispatchHoldOf(next, new Set(), byId(next, "T12"));
    expect(hold).toEqual({ kind: "dependency", blockers: [{ id: "T1", escalated: true }] });
    expect(dispatchHoldMessage("T12", hold!)).toBe(
      "T12 is blocked by escalated dependency T1; remediate it (helper orchestration remediate) before T12 can run",
    );
    const window = classifyImplementationWindow(next, graphObservedAt(Date.parse("2026-11-17T09:00:00.000Z")), [], SPAWN_WIDTH["claude-code"]);
    expect(window).toMatchObject({ kind: "window", recovery: { kind: "escalate-wave-implementation" } });
    if (window.kind === "window") expect(window.message).toContain("Blocked behind an escalated dependency: T12 (by T1)");
  });

  it("does not hold on an earlier-Wave dependency (registration requires it completed)", () => {
    const next = committed(graph(), request("T12", ["T1"]));
    expect(dispatchHoldOf(next, new Set(), byId(next, "T12"))).toBeNull();
  });
});
