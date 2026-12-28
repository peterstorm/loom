/** How the files of a change too large for one review are cut into parts (loom#295, ADR-0217). */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { FileImport } from "../../src/core/change-imports";
import { CUT_STEP_LIMIT, reviewParts, type SizedFile } from "../../src/core/review-parts";
import { READ_COVERAGE_SCOPE_BUDGET_UNITS as BUDGET } from "../../src/core/standalone-read-coverage";

const HALF = BUDGET / 2;
const sized = (of: Readonly<Record<string, number>>): readonly SizedFile[] => Object.entries(of).map(([path, units]) => ({ path, units }));
const imports = (...pairs: readonly (readonly [string, string])[]): readonly FileImport[] => pairs.map(([from, to]) => ({ from, to }));

describe("reviewParts", () => {
  it("cuts in path order where nothing imports anything, full to the last unit", () => {
    expect(reviewParts(sized({ a: BUDGET - 1, b: 1, c: 1, d: BUDGET }), [])).toEqual([["a", "b"], ["c"], ["d"]]);
    expect(reviewParts([], [])).toEqual([]);
  });

  it("keeps files that import each other together although path order parts them", () => {
    const files = sized({ a: HALF, b: HALF, c: HALF, d: HALF });
    expect(reviewParts(files, [])).toEqual([["a", "b"], ["c", "d"]]);
    expect(reviewParts(files, imports(["a", "c"], ["d", "b"]))).toEqual([["a", "c"], ["b", "d"]]);
  });

  it("moves one file alone where there is room for it, to the last unit", () => {
    expect(reviewParts(sized({ a: BUDGET - 10, b: 10, c: BUDGET - 10 }), imports(["b", "c"]))).toEqual([["a"], ["b", "c"]]);
  });

  it("leaves an import across two parts when the budget has no room for both ends", () => {
    expect(reviewParts(sized({ a: BUDGET - 10, b: 11 }), imports(["a", "b"]))).toEqual([["a"], ["b"]]);
    // Nor does it trade files where only one of the two parts would still fit.
    expect(reviewParts(sized({ a: BUDGET - 10, b: 10, c: BUDGET - 9 }), imports(["b", "c"]))).toEqual([["a", "b"], ["c"]]);
  });

  it("passes over an import of, or by, a file it does not cut", () => {
    const files = sized({ a: HALF, b: HALF, c: HALF });
    expect(reviewParts(files, imports(["a", "elsewhere"], ["elsewhere", "c"], ["elsewhere", "other"]))).toEqual([["a", "b"], ["c"]]);
  });

  it("drops a part it emptied", () => {
    expect(reviewParts(sized({ a: HALF, b: BUDGET, c: HALF }), imports(["c", "a"]))).toEqual([["a", "c"], ["b"]]);
  });

  it.each([
    ["a TypeScript suite", (index: number) => `a${index}.test.ts`],
    ["a Java test source", (index: number) => `src/test/java/p/A${index}.java`],
  ])("counts one import between two sources as ten of %s", (_kind, test) => {
    const cut = (tests: number) => {
      const suites = Array.from({ length: tests }, (_, index) => test(index));
      const files = [{ path: "m.ts", units: 1 }, ...suites.map((path) => ({ path, units: 1 })), { path: "z.ts", units: BUDGET - 1 }];
      return reviewParts(files, imports(["z.ts", "m.ts"], ...suites.map((path) => [path, "m.ts"] as const)));
    };
    expect(cut(9)).toContainEqual(["m.ts", "z.ts"]);
    expect(cut(10)).toContainEqual(["z.ts"]);
  });

  it("stops after the steps it is given, with the cut it has by then", () => {
    const files = sized({ a: HALF, b: HALF, c: HALF, d: HALF, e: HALF, f: HALF, g: HALF, h: HALF });
    const crossed = imports(["a", "c"], ["b", "d"], ["e", "g"], ["f", "h"]);
    expect(reviewParts(files, crossed, 0)).toEqual(reviewParts(files, []));
    expect(reviewParts(files, crossed, 1)).toEqual([["a", "c"], ["b", "d"], ["e", "f"], ["g", "h"]]);
    expect(reviewParts(files, crossed)).toEqual([["a", "c"], ["b", "d"], ["e", "g"], ["f", "h"]]);
    expect(CUT_STEP_LIMIT).toBeGreaterThan(2);
  });
});

describe("any cut", () => {
  const units = fc.oneof(fc.integer({ min: 0, max: BUDGET }), fc.integer({ min: 0, max: HALF }), fc.constantFrom(0, 1, HALF, BUDGET));
  /** Up to nine files, every third a test, and imports between some of them. */
  const change = fc.array(units, { minLength: 1, maxLength: 9 }).chain((sizes) => {
    const files = sizes.map((size, index): SizedFile => ({ path: index % 3 === 2 ? `f${index}.test.ts` : `f${index}.ts`, units: size }));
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

  it("holds every file once, in order, in parts that fit, no more and no worse crossed than path order's, wherever it stops", () => {
    fc.assert(fc.property(change, fc.nat({ max: 4 }), ({ files, between }, steps) => {
      const inOrder = reviewParts(files, []);
      for (const parts of [reviewParts(files, between, steps), reviewParts(files, between)]) {
        expect(parts.flat().sort()).toEqual(files.map(({ path }) => path).sort());
        for (const part of parts) {
          expect(unitsOf(files, part)).toBeLessThanOrEqual(BUDGET);
          expect(part).toEqual(files.map(({ path }) => path).filter((path) => part.includes(path)));
        }
        expect(parts.length).toBeLessThanOrEqual(inOrder.length);
        expect(weightOf(parts, between)).toBeLessThanOrEqual(weightOf(inOrder, between));
      }
      expect(weightOf(reviewParts(files, between, steps + 1), between)).toBeLessThanOrEqual(weightOf(reviewParts(files, between, steps), between));
    }));
  });

  it("leaves no single move and no trade of two files that would fit and cross less", () => {
    fc.assert(fc.property(change, ({ files, between }) => {
      const parts = reviewParts(files, between);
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
