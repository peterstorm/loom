import { describe, expect, it } from "vitest";
import { fileOwners, repairByAddedTask, repairInWave } from "../../src/core/file-repair";
import type { Task, TaskGraph } from "../../src/types";
import { completedWaveGateFixture, protectedGraphFixture, satisfiedProof, taskFixture } from "../fixtures/task-lifecycle";

const task = (id: string, wave: number, status: "pending" | "implemented" | "completed", file: string): Task => taskFixture({
  id, description: id, agent: "code-implementer-agent", wave, depends_on: [], file_list: [file], spec_anchors: [], spec_contributions: [],
  status, ...(status === "pending" ? {} : { proof: satisfiedProof([file]) }), review_status: status === "completed" ? "passed" : "pending",
});

const graph = (): TaskGraph => protectedGraphFixture({
  spec_trace_version: 2, current_phase: "execute", phase_artifacts: {}, skipped_phases: [], spec_file: null, plan_file: null, current_wave: 2, executing_tasks: [],
  tasks: [
    task("T1", 1, "completed", "src/sealed.ts"), task("T2", 2, "implemented", "src/done.ts"), task("T3", 2, "pending", "src/owed.ts"),
    task("T4", 3, "pending", "src/later.ts"),
  ],
  wave_gates: {}, wave_gate_history: [completedWaveGateFixture({ runId: "run.wave-1", wave: 1 })],
});

describe("fileOwners", () => {
  it("are the Tasks that list the file, however it is spelled", () => {
    expect(fileOwners(graph(), "./src/later.ts").map(({ id }) => id)).toEqual(["T4"]);
    expect(fileOwners(graph(), "src/nobody.ts")).toEqual([]);
  });
});

describe("repairInWave", () => {
  it("reopens an implemented owner and tells a pending one in its brief", () => {
    expect(repairInWave(graph(), 2, "src/done.ts")).toBe("helper orchestration reopen-task --wave 2 --task T2 --reason '<what is wrong in src/done.ts>'");
    expect(repairInWave(graph(), 2, "src/owed.ts")).toBe(
      "T3 lists the file and is not implemented yet: helper orchestration brief --task T3 --note '<what to change in src/owed.ts>'");
  });

  it("says the brief waits when the owner is not dispatched now", () => {
    expect(repairInWave({ ...graph(), executing_tasks: ["T3"] }, 2, "src/owed.ts")).toBe(
      "T3 lists the file and has no dispatch owed now; once status owes it: helper orchestration brief --task T3 --note '<what to change in src/owed.ts>'");
  });

  it("is none for a file only another Wave lists, or a completed Task", () => {
    expect(repairInWave(graph(), 2, "src/later.ts")).toBeNull();
    expect(repairInWave(graph(), 1, "src/sealed.ts")).toBeNull();
  });
});

describe("repairByAddedTask", () => {
  it("names sealed code as sealed, any other file plainly, and says why no Task can take one", () => {
    const rest = "--description '<the change>' --reason '<why>'";
    expect(repairByAddedTask(graph(), 2, "src/sealed.ts")).toBe(`helper orchestration add-task --sealed-file 'src/sealed.ts' ${rest}`);
    expect(repairByAddedTask(graph(), 2, "src/new.ts")).toBe(`helper orchestration add-task --file 'src/new.ts' ${rest}`);
    expect(repairByAddedTask(graph(), 2, "src/done.ts")).toMatch(/^no Task can take the file \(.*T2.*\)$/);
  });
});
