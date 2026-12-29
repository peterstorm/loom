/** How the files of a change too large for one review are cut into parts (loom#295, ADR-0217). */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { FileImport } from "../../src/core/change-imports";
import { reviewParts, sizedFile, type SizedFile } from "../../src/core/review-parts";
import { READ_COVERAGE_SCOPE_BUDGET_UNITS as BUDGET } from "../../src/core/standalone-read-coverage";

const HALF = BUDGET / 2;
const fitting = (path: string, units: number): SizedFile => {
  const file = sizedFile(path, units);
  if (file === null) throw new Error(`no part holds ${path}`);
  return file;
};
const sized = (of: Readonly<Record<string, number>>): readonly SizedFile[] => Object.entries(of).map(([path, units]) => fitting(path, units));
const imports = (...pairs: readonly (readonly [string, string])[]): readonly FileImport[] => pairs.map(([from, to]) => ({ from, to }));
const partsOf = (...asked: Parameters<typeof reviewParts>) => reviewParts(...asked).parts;

describe("sizedFile", () => {
  it("is a file some part can hold, exactly the budget too", () => {
    expect(sizedFile("a", BUDGET)).toEqual({ path: "a", units: BUDGET });
    expect(sizedFile("a", BUDGET + 1)).toBeNull();
  });
});

describe("reviewParts", () => {
  it("cuts in the order given where nothing imports anything, full to the last unit", () => {
    expect(reviewParts(sized({ a: BUDGET - 1, b: 1, c: 1, d: BUDGET }), [])).toEqual({ parts: [["a", "b"], ["c"], ["d"]], ended: "settled" });
    expect(reviewParts([], [])).toEqual({ parts: [], ended: "settled" });
  });

  it("keeps files that import each other together although their order parts them", () => {
    const files = sized({ a: HALF, b: HALF, c: HALF, d: HALF });
    expect(partsOf(files, [])).toEqual([["a", "b"], ["c", "d"]]);
    expect(partsOf(files, imports(["a", "c"], ["d", "b"]))).toEqual([["a", "c"], ["b", "d"]]);
  });

  it("moves one file alone where there is room for it, to the last unit", () => {
    expect(partsOf(sized({ a: BUDGET - 10, b: 10, c: BUDGET - 10 }), imports(["b", "c"]))).toEqual([["a"], ["b", "c"]]);
  });

  it("leaves an import across two parts when the budget has no room for both ends", () => {
    expect(partsOf(sized({ a: BUDGET - 10, b: 11 }), imports(["a", "b"]))).toEqual([["a"], ["b"]]);
    // Nor does it trade files where only one of the two parts would still fit.
    expect(partsOf(sized({ a: BUDGET - 10, b: 10, c: BUDGET - 9 }), imports(["b", "c"]))).toEqual([["a", "b"], ["c"]]);
  });

  it("passes over an import of, or by, a file it does not cut", () => {
    const files = sized({ a: HALF, b: HALF, c: HALF });
    expect(partsOf(files, imports(["a", "elsewhere"], ["elsewhere", "c"], ["elsewhere", "other"]))).toEqual([["a", "b"], ["c"]]);
  });

  it("drops a part it emptied", () => {
    expect(partsOf(sized({ a: HALF, b: BUDGET, c: HALF }), imports(["c", "a"]))).toEqual([["a", "c"], ["b"]]);
  });

  it.each([
    ...["ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs"].flatMap((extension) => ["test", "spec"].map((kind) => `.${kind}.${extension}`))
      .map((suffix) => [suffix, (index: number) => `a${index}${suffix}`] as const),
    ["a Java test source", (index: number) => `src/test/java/p/A${index}.java`],
  ] as const)("counts one import between two sources as ten of a test: %s", (_kind, test) => {
    const cut = (tests: number) => {
      const suites = Array.from({ length: tests }, (_, index) => test(index));
      const files = [fitting("m.ts", 1), ...suites.map((path) => fitting(path, 1)), fitting("z.ts", BUDGET - 1)];
      return partsOf(files, imports(["z.ts", "m.ts"], ...suites.map((path) => [path, "m.ts"] as const)));
    };
    expect(cut(9)).toContainEqual(["m.ts", "z.ts"]);
    expect(cut(10)).toContainEqual(["z.ts"]);
  });

  it("stops after the steps it is given, with the cut it has by then, and says whether a step was left", () => {
    const files = sized({ a: HALF, b: HALF, c: HALF, d: HALF, e: HALF, f: HALF, g: HALF, h: HALF });
    const crossed = imports(["a", "c"], ["b", "d"], ["e", "g"], ["f", "h"]);
    const settled = { parts: [["a", "c"], ["b", "d"], ["e", "g"], ["f", "h"]], ended: "settled" };
    expect(reviewParts(files, crossed, 0)).toEqual({ parts: partsOf(files, []), ended: "step-limit" });
    expect(reviewParts(files, crossed, 1)).toEqual({ parts: [["a", "c"], ["b", "d"], ["e", "f"], ["g", "h"]], ended: "step-limit" });
    expect(reviewParts(files, crossed, 2)).toEqual(settled);
    expect(reviewParts(files, crossed)).toEqual(settled);
    expect(reviewParts(files, [], 0).ended).toBe("settled");
  });

  it("joins 150 pairs that need a step each, without being given a limit", () => {
    const pairs = Array.from({ length: 150 }, (_, index) => [`a${index}`, `z${index}`] as const);
    // No trade fits, which would join two pairs at once: a z file is larger than all the room the a files leave.
    const files = [...pairs.map(([path]) => fitting(path, 1)), fitting("filler", BUDGET - pairs.length), ...pairs.map(([, path]) => fitting(path, 1_000))];
    const { parts, ended } = reviewParts(files, imports(...pairs));
    expect(ended).toBe("settled");
    expect(pairs.filter(([from, to]) => !parts.some((part) => part.includes(from) && part.includes(to)))).toEqual([]);
    expect(reviewParts(files, imports(...pairs), pairs.length - 1).ended).toBe("step-limit");
  });
});

describe("any cut", () => {
  const units = fc.oneof(fc.integer({ min: 0, max: BUDGET }), fc.integer({ min: 0, max: HALF }), fc.constantFrom(0, 1, HALF, BUDGET));
  /** Up to nine files, every third a test, and imports between some of them. */
  const change = fc.array(units, { minLength: 1, maxLength: 9 }).chain((sizes) => {
    const files = sizes.map((size, index) => fitting(index % 3 === 2 ? `f${index}.test.ts` : `f${index}.ts`, size));
    const path = fc.constantFrom(...files.map((file) => file.path));
    return fc.uniqueArray(fc.record({ from: path, to: path }), { maxLength: 14, selector: ({ from, to }) => `${from} ${to}` })
      .map((all) => ({ files, between: all.filter(({ from, to }) => from !== to) }));
  });
  type Parts = readonly (readonly string[])[];
  const unitsOf = (files: readonly SizedFile[], part: readonly string[]): number =>
    files.reduce((sum, file) => part.includes(file.path) ? sum + file.units : sum, 0);
  const weightOf = (parts: Parts, between: readonly FileImport[]): number =>
    between.filter(({ from, to }) => !parts.some((part) => part.includes(from) && part.includes(to)))
      .reduce((sum, { from, to }) => sum + (`${from}${to}`.includes(".test.") ? 1 : 10), 0);

  it("holds every file once, in order, in parts that fit, no more and no worse crossed than the given order's, wherever it stops", () => {
    fc.assert(fc.property(change, fc.nat({ max: 4 }), ({ files, between }, steps) => {
      const inOrder = partsOf(files, []);
      for (const parts of [partsOf(files, between, steps), partsOf(files, between)]) {
        expect(parts.flat().sort()).toEqual(files.map(({ path }) => path).sort());
        for (const part of parts) {
          expect(unitsOf(files, part)).toBeLessThanOrEqual(BUDGET);
          expect(part).toEqual(files.map(({ path }) => path).filter((path) => part.includes(path)));
        }
        expect(parts.length).toBeLessThanOrEqual(inOrder.length);
        expect(weightOf(parts, between)).toBeLessThanOrEqual(weightOf(inOrder, between));
      }
      expect(weightOf(partsOf(files, between, steps + 1), between)).toBeLessThanOrEqual(weightOf(partsOf(files, between, steps), between));
    }));
  });

  it("reads as settled exactly when one more step would cross no less", () => {
    fc.assert(fc.property(change, fc.nat({ max: 4 }), ({ files, between }, steps) => {
      const { parts, ended } = reviewParts(files, between, steps);
      expect(ended === "settled").toBe(weightOf(partsOf(files, between, steps + 1), between) === weightOf(parts, between));
    }));
  });

  it("leaves no single move and no trade of two files that would fit and cross less", () => {
    fc.assert(fc.property(change, ({ files, between }) => {
      const parts = partsOf(files, between);
      const reached = weightOf(parts, between);
      const at = (path: string): number => parts.findIndex((part) => part.includes(path));
      const without = (part: readonly string[], path: string): readonly string[] => part.filter((each) => each !== path);
      const better = (changed: Parts): boolean => changed.every((part) => unitsOf(files, part) <= BUDGET) && weightOf(changed, between) < reached;
      for (const { path } of files) {
        for (const target of parts.keys()) {
          if (target === at(path)) continue;
          const moved = parts.map((part, index) => index === target ? [...part, path] : without(part, path));
          expect(better(moved), `${path} to ${target}`).toBe(false);
          for (const other of parts[target] ?? []) {
            const traded = parts.map((part, index) => index === target ? [...without(part, other), path] : index === at(path) ? [...without(part, path), other] : part);
            expect(better(traded), `${path} for ${other}`).toBe(false);
          }
        }
      }
    }));
  });
});
