import { describe, expect, it } from "vitest";
import { coverageTasks } from "../../src/core/wave-review-authority";
import { DECISION_RECORD_AGENT, DISTILL_AGENT } from "../../src/core/model-profiles";
import type { TaskGraph } from "../../src/types";

const graph = {
  tasks: [
    { id: "T13", wave: 8, agent: "code-implementer-agent", spec_anchors: ["FR-001"] },
    { id: "T14", wave: 9, agent: DECISION_RECORD_AGENT, file_list: ["docs/adr/0011.md"] },
    { id: "T15", wave: 9, agent: "code-implementer-agent" },
    { id: "T16", wave: 9, agent: "code-implementer-agent" },
    { id: "T17", wave: 9, agent: DISTILL_AGENT },
  ],
  wave_plan_edits: [
    { schemaVersion: 1, kind: "task-added", wave: 9, taskId: "T16", files: ["src/hardening.ts"], dependsOn: [], dependents: [] },
  ],
} as unknown as TaskGraph;

describe("coverageTasks", () => {
  it("lifts the trace role from the Task's Agent and the audited edit that added it, independent of its Wave", () => {
    expect(coverageTasks(graph, 9).map(({ id, inCurrentWave, traceRole }) => ({ id, inCurrentWave, traceRole })))
      .toEqual([
        { id: "T13", inCurrentWave: false, traceRole: "authored" },
        { id: "T14", inCurrentWave: true, traceRole: "decision-record" },
        { id: "T15", inCurrentWave: true, traceRole: "authored" },
        { id: "T16", inCurrentWave: true, traceRole: "operator-added" },
        { id: "T17", inCurrentWave: true, traceRole: "distill" },
      ]);
  });

  it("lifts completion from the Task's status, so only a passed Wave's claims are compared for drift", () => {
    const statuses = { tasks: [
      { id: "T1", wave: 1, status: "completed" },
      { id: "T2", wave: 2, status: "implemented" },
    ] } as unknown as TaskGraph;
    expect(coverageTasks(statuses, 2).map(({ id, completed }) => ({ id, completed })))
      .toEqual([{ id: "T1", completed: true }, { id: "T2", completed: false }]);
  });
});
