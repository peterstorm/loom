/**
 * The Spawn Width and its Spawn Chunks (loom#368, ADR-0156): a batch is cut
 * into ordered chunks no parent harness refuses, and nothing is changed,
 * dropped, duplicated or reordered by the cut.
 */

import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { SPAWN_WIDTH, sizedSpawnBatch, spawnChunks, spawnHeadroom, spawnWidth, spawnWidthOf } from "../../src/core/spawn-width";
import type { EmissionParent } from "../../src/core/spawn-emission-gate";

const WIDTH = fc.integer({ min: 1, max: 32 }).map(spawnWidth);
const ITEMS = fc.array(fc.string(), { maxLength: 80 });

describe("spawnChunks", () => {
  it("concatenates back to exactly the batch, in order", () => {
    fc.assert(fc.property(ITEMS, WIDTH, (items, width) => {
      expect(spawnChunks(items, width).flat()).toEqual(items);
    }));
  });

  it("cuts only full chunks before the last, and never an empty or oversized one", () => {
    fc.assert(fc.property(ITEMS, WIDTH, (items, width) => {
      const chunks = spawnChunks(items, width);
      chunks.forEach((chunk, index) => {
        expect(chunk.length).toBeGreaterThan(0);
        expect(chunk.length).toBeLessThanOrEqual(width);
        if (index < chunks.length - 1) expect(chunk.length).toBe(width);
      });
      expect(chunks).toHaveLength(Math.ceil(items.length / width));
    }));
  });

  it("leaves a batch that fits whole, and gives no chunk for no requests", () => {
    expect(spawnChunks(["a", "b"], SPAWN_WIDTH.pi)).toEqual([["a", "b"]]);
    expect(spawnChunks([], SPAWN_WIDTH["claude-code"])).toEqual([]);
  });

  it("splits the 57-request gate of loom#368 as the operator had to by hand: 20, 20, 17", () => {
    const requests = Array.from({ length: 57 }, (_, index) => `request:${index}`);
    expect(spawnChunks(requests, SPAWN_WIDTH["claude-code"]).map((chunk) => chunk.length)).toEqual([20, 20, 17]);
  });
});

describe("sizedSpawnBatch", () => {
  const PARENTS: readonly EmissionParent[] = [
    { harness: "claude-code", sessionId: null },
    { harness: "pi", sessionId: null },
    { harness: "unannounced" },
  ];

  it("keeps the batch whole and chunks its own requests' ids at the parent's width", () => {
    fc.assert(fc.property(fc.uniqueArray(fc.string(), { maxLength: 50 }), fc.constantFrom(...PARENTS), (ids, parent) => {
      const batch = { kind: "spawn-batch", requests: ids.map((id) => ({ id, task: `task for ${id}` })) };
      const sized = sizedSpawnBatch(batch, ({ id }) => id, parent);
      expect(sized).toMatchObject(batch);
      expect(sized.spawnWidth).toBe(spawnWidthOf(parent));
      expect(sized.spawnChunks).toEqual(spawnChunks(ids, spawnWidthOf(parent)));
      expect(Object.isFrozen(sized)).toBe(true);
    }));
  });
});

describe("spawnHeadroom", () => {
  it("is what the active Tasks leave of the width, never below zero", () => {
    fc.assert(fc.property(WIDTH, fc.integer({ min: 0, max: 64 }), (width, active) => {
      const headroom = spawnHeadroom(width, active);
      expect(headroom).toBeGreaterThanOrEqual(0);
      expect(headroom).toBeLessThanOrEqual(width);
      expect(headroom + Math.min(active, width)).toBe(width);
    }));
  });
});

describe("the harness widths", () => {
  it("are Claude Code's twenty and Pi's eight", () => {
    expect(spawnWidthOf({ harness: "claude-code", sessionId: null })).toBe(20);
    expect(spawnWidthOf({ harness: "pi", sessionId: null })).toBe(8);
  });

  it("give an unannounced parent the narrowest, so its batch fits every harness", () => {
    const announced = [SPAWN_WIDTH["claude-code"], SPAWN_WIDTH.pi];
    expect(spawnWidthOf({ harness: "unannounced" })).toBe(Math.min(...announced));
  });

  it("are positive whole numbers by construction", () => {
    for (const invalid of [0, -1, 2.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => spawnWidth(invalid)).toThrow(/positive whole number/);
    }
  });
});
