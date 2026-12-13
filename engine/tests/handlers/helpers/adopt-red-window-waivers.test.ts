/**
 * `helper orchestration adopt-red-window-waivers` as a shell, over an injected
 * subagent probe and a real State File: what it refuses before it touches
 * state, that an adoption persists the waiver and re-derived Proof of every
 * owed added Task, and that a repeat changes nothing.
 */

import { readFileSync, rmSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { addTask, parseAddTaskArgs } from "../../../src/core/task-addition";
import { createAdoptRedWindowWaiversOperation } from "../../../src/handlers/helpers/adopt-red-window-waivers";
import { ORCHESTRATION_OPERATIONS } from "../../../src/handlers/helpers/orchestration-operations";
import { StateManager } from "../../../src/state-manager";
import type { TaskGraph } from "../../../src/types";
import { canonicalTempDir } from "../../fixtures/canonical-temp-dir";
import { writeStateFile } from "../../fixtures/contract-status-fixtures";
import { addedBeforeTheRule, failedOnRegression, redWindowGraph, WINDOW_ADD_ARGS, withTask } from "../../fixtures/sealed-wave";
import { appearsUnderTheLock, heldActivity, quiescentActivity } from "../../fixtures/subagent-activity";

const savedStatePath = process.env.LOOM_STATE_PATH;
const temporary: string[] = [];

afterEach(() => {
  for (const directory of temporary.splice(0)) rmSync(directory, { recursive: true, force: true });
  if (savedStatePath === undefined) delete process.env.LOOM_STATE_PATH;
  else process.env.LOOM_STATE_PATH = savedStatePath;
  vi.restoreAllMocks();
});

/** The red-window scenario with T7 added before the rule, dispatched once and failed on its regression run. */
function liveCase(): TaskGraph {
  const request = parseAddTaskArgs(WINDOW_ADD_ARGS);
  if (!request.ok) throw new Error(request.error);
  const added = addTask(redWindowGraph(3), request.value);
  if (!added.ok || added.value.kind !== "added") throw new Error("expected an added Task");
  return withTask(addedBeforeTheRule(added.value.graph, "T7"), "T7", failedOnRegression);
}

/** `graph` as this test's State File; its path is the helper's. */
function stateFile(graph: TaskGraph): string {
  const root = canonicalTempDir("loom-adopt-red-window-");
  temporary.push(root);
  const statePath = writeStateFile(root, JSON.stringify(graph));
  process.env.LOOM_STATE_PATH = statePath;
  return statePath;
}

const stdout = () => vi.spyOn(process.stdout, "write").mockImplementation(() => true);
const written = (spy: ReturnType<typeof stdout>): string => spy.mock.calls.map(([chunk]) => String(chunk)).join("");
const t7 = (statePath: string) => new StateManager(statePath).load().tasks.find(({ id }) => id === "T7");

describe("adopt-red-window-waivers: what it refuses without touching state", () => {
  it("is a parent-only operation that negotiates the runtime", () => {
    expect(ORCHESTRATION_OPERATIONS["adopt-red-window-waivers"]).toEqual({ input: "flags", runtimeSkew: "handshake-required", subagent: "parent-only" });
  });

  it("refuses any argument", async () => {
    const statePath = stateFile(liveCase());
    const before = readFileSync(statePath, "utf8");
    const result = await createAdoptRedWindowWaiversOperation(quiescentActivity)(["--task", "T7"]);
    expect(result).toMatchObject({ kind: "error", message: expect.stringContaining("takes no arguments") });
    expect(readFileSync(statePath, "utf8")).toBe(before);
  });

  it("refuses while a subagent is active for the TaskGraph", async () => {
    const statePath = stateFile(liveCase());
    const before = readFileSync(statePath, "utf8");
    const result = await createAdoptRedWindowWaiversOperation(heldActivity)([]);
    expect(result).toMatchObject({ kind: "error", message: expect.stringContaining("refused while a subagent is active") });
    expect(readFileSync(statePath, "utf8")).toBe(before);
  });

  it("refuses when a subagent becomes active before the commit", async () => {
    const statePath = stateFile(liveCase());
    stdout();
    const result = await createAdoptRedWindowWaiversOperation(appearsUnderTheLock().probe)([]);
    expect(result).toMatchObject({ kind: "error", message: expect.stringContaining("refused without changing state") });
    expect(t7(statePath)?.verification_policy?.regression).toEqual({ kind: "required" });
  });

  it("reports the Wave-reopening refusal by kind and writes nothing", async () => {
    const statePath = stateFile({ ...liveCase(), current_phase: "decompose" });
    const before = readFileSync(statePath, "utf8");
    stdout();
    const result = await createAdoptRedWindowWaiversOperation(quiescentActivity)([]);
    expect(result).toMatchObject({
      kind: "error",
      message: "adopt-red-window-waivers refused without changing state (not-executing): " +
        "adopting the red-window waiver requires the execute Phase (current: decompose)",
    });
    expect(readFileSync(statePath, "utf8")).toBe(before);
  });
});

describe("adopt-red-window-waivers: the adoption", () => {
  it("persists the waiver and the re-derived Proof, names the Tasks, and a repeat changes nothing", async () => {
    const statePath = stateFile(liveCase());
    const out = stdout();
    const adopt = createAdoptRedWindowWaiversOperation(quiescentActivity);
    expect(await adopt([])).toEqual({ kind: "allow" });
    const adopted = t7(statePath);
    expect(adopted?.verification_policy).toEqual({ regression: { kind: "waived", reason: "acceptance-red-window" }, new_tests: { kind: "required" } });
    expect(adopted?.proof.state).toBe("pending");
    expect(adopted?.retry_count).toBe(1);
    expect(written(out)).toContain("T7 now carries the engine-only regression waiver acceptance-red-window");
    const after = readFileSync(statePath, "utf8");
    out.mockClear();
    expect(await adopt([])).toEqual({ kind: "allow" });
    expect(readFileSync(statePath, "utf8")).toBe(after);
    expect(written(out)).toContain("nothing changed");
  });
});
