/**
 * The launch slot and the Task Execution mode read a batch's mode through the
 * one spawn-mode selection (`selectPiSpawnMode`), so a schema echo
 * (`chain: []` beside a populated `tasks`) never names a mode Pi does not
 * run. A raw `Array.isArray(raw.chain)` read would label that batch a chain:
 * a `chain` launch slot and a sequential registration of a parallel batch.
 */
import { describe, expect, it } from "vitest";
import { piSubagentLaunchSlot } from "../../../pi/emission-launch-bridge";
import { LOOM_INTERACTIVE_SUBAGENT_TOOL } from "../../../pi/interactive-subagent";
import { piTaskExecutionMode } from "../../../pi/spawn-lifecycle";

const a = { agent: "code-reviewer", task: "Review a." };
const b = { agent: "code-reviewer", task: "Review b." };

describe("piSubagentLaunchSlot", () => {
  it("names the dispatched mode, not an empty schema echo beside it", () => {
    expect(piSubagentLaunchSlot({ tasks: [a, b], chain: [] }, 1)).toEqual({ kind: "parallel", index: 1 });
    expect(piSubagentLaunchSlot({ agent: "", task: "", tasks: [], chain: [a, b] }, 0)).toEqual({ kind: "chain", index: 0 });
    expect(piSubagentLaunchSlot({ ...a, tasks: [], chain: [] }, 0)).toEqual({ kind: "single", index: 0 });
  });

  it("refuses an input that populates no mode or several", () => {
    expect(() => piSubagentLaunchSlot({ tasks: [a], chain: [b] }, 0)).toThrow("Pi subagent input populates no single spawn mode");
    expect(() => piSubagentLaunchSlot({ tasks: [], chain: [] }, 0)).toThrow("Pi subagent input populates no single spawn mode");
  });

  it("refuses a single spawn addressed past its one entry", () => {
    expect(() => piSubagentLaunchSlot(a, 1)).toThrow("single Pi subagent launch cannot address slot 1");
  });
});

describe("piTaskExecutionMode", () => {
  it("registers a parallel batch as parallel, though the schema's empty chain is echoed beside it", () => {
    expect(piTaskExecutionMode("subagent", { tasks: [a, b], chain: [] })).toBe("parallel");
  });

  it("registers a chain, and any interactive spawn, as sequential", () => {
    expect(piTaskExecutionMode("subagent", { tasks: [], chain: [a, b] })).toBe("sequential");
    expect(piTaskExecutionMode(LOOM_INTERACTIVE_SUBAGENT_TOOL, a)).toBe("sequential");
  });

  it("registers a single spawn as parallel", () => {
    expect(piTaskExecutionMode("subagent", { ...a, chain: [] })).toBe("parallel");
  });
});
