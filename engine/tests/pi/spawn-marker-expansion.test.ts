/**
 * The one marker-expansion stage of Pi's spawn preparation
 * (`expandSpawnMarkers`): it selects the batch's mode once, runs every marker
 * expander over that one selection in order, and either hands back every
 * rewrite (each tagged with the guard of the expander that made it) or the
 * first refusal or crash, attributed to its expander, with no rewrite at all.
 * Pure: the expanders here are plain functions over the selected mode.
 */
import { describe, expect, it, vi } from "vitest";
import { selectPiSpawnMode, type PiSpawnMode } from "../../src/core/pi-spawn-input";
import { expandSpawnMarkers, type MarkerExpander } from "../../../pi/spawn-marker-expansion";

type Guard = "first" | "second";

const batch = { tasks: [{ agent: "a", task: "one" }, { agent: "b", task: "two" }, { agent: "c", task: "three" }] };
const address = (index: number) => selectPiSpawnMode(batch)!.entries[index]!.address;

/** An expander that rewrites `indexes` of whatever mode it is handed. */
const rewriting = (guard: Guard, ...indexes: number[]): MarkerExpander<Guard> => ({
  guard,
  expand: (mode) => ({ ok: true, rewrites: indexes.map((index) => ({ address: mode.entries[index]!.address, task: `${guard}:${index}` })) }),
});
const refusing = (guard: Guard): MarkerExpander<Guard> => ({ guard, expand: () => ({ ok: false, reason: `BLOCKED: ${guard} refused` }) });

describe("expandSpawnMarkers", () => {
  it("hands back every expander's rewrites in expander order, each tagged with its guard", async () => {
    expect(await expandSpawnMarkers(batch, [rewriting("first", 2), rewriting("second", 0, 1)])).toEqual({ ok: true, rewrites: [
      { guard: "first", address: address(2), task: "first:2" },
      { guard: "second", address: address(0), task: "second:0" },
      { guard: "second", address: address(1), task: "second:1" },
    ] });
  });

  it("runs every expander over one selection of the batch", async () => {
    const seen: PiSpawnMode[] = [];
    const recording = (guard: Guard): MarkerExpander<Guard> => ({ guard, expand: (mode) => {
      seen.push(mode);
      return { ok: true, rewrites: [] };
    } });

    await expandSpawnMarkers(batch, [recording("first"), recording("second")]);

    expect(seen).toHaveLength(2);
    expect(seen[0]).toBe(seen[1]);
  });

  it("expands nothing, and asks no expander, when the batch selects no mode", async () => {
    const expand = vi.fn(() => ({ ok: true as const, rewrites: [] }));

    expect(await expandSpawnMarkers({ tasks: [], chain: [] }, [{ guard: "first", expand }])).toEqual({ ok: true, rewrites: [] });
    expect(await expandSpawnMarkers("subagent", [{ guard: "first", expand }])).toEqual({ ok: true, rewrites: [] });
    expect(expand).not.toHaveBeenCalled();
  });

  it("refuses the whole batch with the first refusal, attributed to its expander, and stops deciding", async () => {
    const later = vi.fn(() => ({ ok: true as const, rewrites: [] }));

    expect(await expandSpawnMarkers(batch, [refusing("first"), { guard: "second", expand: later }]))
      .toEqual({ ok: false, kind: "refused", guard: "first", reason: "BLOCKED: first refused" });
    expect(later).not.toHaveBeenCalled();
  });

  it("returns none of an earlier expander's rewrites when a later one refuses", async () => {
    expect(await expandSpawnMarkers(batch, [rewriting("first", 0), refusing("second")]))
      .toEqual({ ok: false, kind: "refused", guard: "second", reason: "BLOCKED: second refused" });
  });

  it("attributes a crashing expander's cause to its own guard", async () => {
    const cause = new Error("run directory unreadable");

    expect(await expandSpawnMarkers(batch, [rewriting("first", 0), { guard: "second", expand: async () => { throw cause; } }]))
      .toEqual({ ok: false, kind: "crashed", guard: "second", cause });
  });

  it("refuses two expanders rewriting one entry, since its task can carry only one marker", async () => {
    expect(await expandSpawnMarkers(batch, [rewriting("first", 1), rewriting("second", 1)])).toEqual({
      ok: false, kind: "refused", guard: "second", reason: "BLOCKED: spawn item 2 is rewritten by both first and second",
    });
  });
});
