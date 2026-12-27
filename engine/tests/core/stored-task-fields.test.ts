/**
 * The State File's list of stored Task fields and the Task's own fields are
 * one list: a field the loader does not know is refused, so a Task the engine
 * wrote with it could never be loaded again.
 */
import { describe, expect, it } from "vitest";
import { JOINED_TASK_FIELDS } from "../../src/core/task-graph-population";
import { parseTaskGraph } from "../../src/state-file-wire";
import { sealedWaveGraph } from "../fixtures/sealed-wave";

/**
 * Why the loader refuses the scenario with the key `field` present on T4 and
 * its value as it was (undefined when T4 has none, which every field reads as
 * absent), or "" when it loads: only the name can be refused.
 */
const refusalOf = (field: string): string => {
  const graph = sealedWaveGraph();
  const parsed = parseTaskGraph({
    ...graph,
    tasks: graph.tasks.map((task) => (task.id === "T4" ? { ...task, [field]: Object.entries(task).find(([key]) => key === field)?.[1] } : task)),
  });
  return parsed.ok ? "" : parsed.error;
};

describe("the stored Task fields", () => {
  it.each(Object.keys(JOINED_TASK_FIELDS))("knows %s", (field) => {
    expect(refusalOf(field)).toBe("");
  });

  it("refuses a field no Task has, by name", () => {
    expect(refusalOf("implementation_attestaton")).toContain('unknown Task field "implementation_attestaton"');
  });
});
