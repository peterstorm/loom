/**
 * The one spawn-mode selection of a Pi `subagent` input (`selectPiSpawnMode`):
 * the admission's parse and every reader of a batch's items (the graph
 * observation, the marker expansions, the task writer, the launch slot) see
 * the mode Pi dispatches. Before it was shared, `{ agent, task, tasks: [] }`
 * parsed as a single spawn while the batch readers saw an empty parallel one,
 * so a marker in that top-level task was never expanded.
 *
 * The selection is a read view, frozen whatever the mode; the one handle on
 * Pi's live argument object is `livePiSpawnEntry`, reached only through an
 * entry address the selection minted.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { classifyPiSpawnItems, livePiSpawnEntry, selectPiSpawnMode, type PiSpawnMode } from "../../src/core/pi-spawn-input";

const item = (task: string) => ({ agent: "code-reviewer", task });

/** The selected mode, failing the test when the input selects none. */
const selected = (raw: unknown): PiSpawnMode => {
  const mode = selectPiSpawnMode(raw);
  if (mode === null) throw new Error(`no spawn mode selected from ${JSON.stringify(raw)}`);
  return mode;
};

describe("selectPiSpawnMode", () => {
  it("selects the populated mode and ignores the schema's empty echoes", () => {
    const single = { agent: "code-reviewer", task: "Review.", tasks: [], chain: [] };
    expect(selectPiSpawnMode(single)).toEqual({
      kind: "single", input: single, entries: [{ address: { mode: "single", index: 0 }, value: single }],
    });
    const parallel = { agent: "", task: "", tasks: [item("a"), item("b")] };
    expect(selectPiSpawnMode(parallel)).toEqual({ kind: "parallel", input: parallel, entries: [
      { address: { mode: "parallel", index: 0 }, value: parallel.tasks[0] },
      { address: { mode: "parallel", index: 1 }, value: parallel.tasks[1] },
    ] });
    const chain = { tasks: [], chain: [item("a")] };
    expect(selectPiSpawnMode(chain)).toEqual({
      kind: "chain", input: chain, entries: [{ address: { mode: "chain", index: 0 }, value: chain.chain[0] }],
    });
  });

  it("selects nothing when the input is not an object, or populates no mode or several", () => {
    expect(selectPiSpawnMode({ tasks: [], chain: [] })).toBeNull();
    expect(selectPiSpawnMode({ agent: "code-reviewer", task: "Review.", tasks: [item("a")] })).toBeNull();
    expect(selectPiSpawnMode({ tasks: [item("a")], chain: [item("b")] })).toBeNull();
    expect(selectPiSpawnMode([item("a")])).toBeNull();
    expect(selectPiSpawnMode("subagent")).toBeNull();
    expect(selectPiSpawnMode(null)).toBeNull();
  });

  it("is a frozen read view in every mode, never an alias of the payload's own arrays", () => {
    for (const raw of [{ agent: "code-reviewer", task: "Review." }, { tasks: [item("a")] }, { chain: [item("a")] }]) {
      const mode = selected(raw);
      expect(Object.isFrozen(mode)).toBe(true);
      expect(Object.isFrozen(mode.entries)).toBe(true);
      for (const entry of mode.entries) {
        expect(Object.isFrozen(entry)).toBe(true);
        expect(Object.isFrozen(entry.address)).toBe(true);
      }
    }
    const parallel = { tasks: [item("a")] };
    expect(selected(parallel).entries).not.toBe(parallel.tasks);
  });
});

describe("livePiSpawnEntry", () => {
  it("is the payload's own entry at a selected address, so a writer reaches what Pi dispatches", () => {
    for (const raw of [{ agent: "code-reviewer", task: "Review." }, { tasks: [item("a"), item("b")] }, { chain: [item("a")] }]) {
      const address = selected(raw).entries.at(-1)!.address;
      const live = livePiSpawnEntry(raw, address);
      if (live === null) throw new Error("a selected address resolved to no live entry");
      live.task = "rewritten";
      expect(selected(raw).entries.at(-1)!.value).toMatchObject({ task: "rewritten" });
    }
  });

  it("resolves nothing once the payload no longer selects the address's mode or entry", () => {
    const parallel = { tasks: [item("a"), item("b")] };
    const second = selected(parallel).entries[1]!.address;
    expect(livePiSpawnEntry({ chain: [item("a"), item("b")] }, second)).toBeNull();
    expect(livePiSpawnEntry({ tasks: [item("a")] }, second)).toBeNull();
    expect(livePiSpawnEntry({ tasks: [item("a"), "not an entry"] }, second)).toBeNull();
    expect(livePiSpawnEntry("subagent", second)).toBeNull();
  });
});

describe("the selection is the mode the admission parses", () => {
  const field = fc.oneof(fc.constant(undefined), fc.constant(""), fc.constant("code-reviewer"), fc.constant("Review T1."));
  const list = fc.oneof(fc.constant(undefined), fc.constant([]), fc.array(fc.record({ agent: field, task: field }), { minLength: 1, maxLength: 3 }));
  const input = fc.record({ agent: field, task: field, tasks: list, chain: list }, { requiredKeys: [] });

  it("whenever a batch parses, its items are the selected entries in order, each addressed by its own index and live", () => {
    fc.assert(fc.property(input, (raw) => {
      const parsed = classifyPiSpawnItems(raw);
      const mode = selectPiSpawnMode(raw);
      if (parsed.ok) {
        expect(mode?.entries.map(({ value }) => (value as { task: unknown }).task)).toEqual(parsed.value.items.map(({ task }) => task));
      }
      for (const [index, { address, value }] of (mode?.entries ?? []).entries()) {
        expect(address).toEqual({ mode: mode!.kind, index });
        expect(livePiSpawnEntry(raw, address)).toBe(value);
      }
    }));
  });
});
