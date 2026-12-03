/**
 * The one spawn-mode selection of a Pi `subagent` input (`selectPiSpawnMode`):
 * the admission's parse and every reader of a batch's items (the graph
 * observation, the marker expansions, the task writer, the launch slot) see
 * the mode Pi dispatches. Before it was shared, `{ agent, task, tasks: [] }`
 * parsed as a single spawn while the batch readers saw an empty parallel one,
 * so a marker in that top-level task was never expanded.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { classifyPiSpawnItems, selectPiSpawnMode } from "../../src/core/pi-spawn-input";
import { spawnBatchEntries } from "../../../pi/spawn-graph";

const item = (task: string) => ({ agent: "code-reviewer", task });

describe("selectPiSpawnMode", () => {
  it("selects the populated mode and ignores the schema's empty echoes", () => {
    const single = { agent: "code-reviewer", task: "Review.", tasks: [], chain: [] };
    expect(selectPiSpawnMode(single)).toEqual({ kind: "single", entries: [single] });
    const parallel = { agent: "", task: "", tasks: [item("a"), item("b")] };
    expect(selectPiSpawnMode(parallel)).toEqual({ kind: "parallel", entries: parallel.tasks });
    const chain = { tasks: [], chain: [item("a")] };
    expect(selectPiSpawnMode(chain)).toEqual({ kind: "chain", entries: chain.chain });
  });

  it("selects nothing when no mode or several are populated", () => {
    expect(selectPiSpawnMode({ tasks: [], chain: [] })).toBeNull();
    expect(selectPiSpawnMode({ agent: "code-reviewer", task: "Review.", tasks: [item("a")] })).toBeNull();
    expect(selectPiSpawnMode({ tasks: [item("a")], chain: [item("b")] })).toBeNull();
    expect(selectPiSpawnMode([item("a")])).toBeNull();
    expect(selectPiSpawnMode("subagent")).toBeNull();
  });

  it("returns the live entries, so a writer reaches the payload Pi dispatches", () => {
    const input = { chain: [item("a")] };
    const entry = selectPiSpawnMode(input)?.entries[0] as { task: string };
    entry.task = "rewritten";
    expect(input.chain[0]?.task).toBe("rewritten");
  });

  const field = fc.oneof(fc.constant(undefined), fc.constant(""), fc.constant("code-reviewer"), fc.constant("Review T1."));
  const list = fc.oneof(fc.constant(undefined), fc.constant([]), fc.array(fc.record({ agent: field, task: field }), { minLength: 1, maxLength: 3 }));
  const input = fc.record({ agent: field, task: field, tasks: list, chain: list }, { requiredKeys: [] });

  it("is the mode the admission parses: whenever a batch parses, its items are the selected entries, in order", () => {
    fc.assert(fc.property(input, (raw) => {
      const parsed = classifyPiSpawnItems(raw);
      const mode = selectPiSpawnMode(raw);
      if (parsed.ok) {
        expect(mode?.entries.map((entry) => (entry as { task: unknown }).task)).toEqual(parsed.value.items.map(({ task }) => task));
      }
      // Every batch reader addresses exactly the selected entries, or none.
      expect(spawnBatchEntries(raw)).toEqual(mode === null ? null : mode.entries);
    }));
  });
});
