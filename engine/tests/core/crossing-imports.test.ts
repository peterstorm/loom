/** What a reviewer of one part of a change is told of the imports that leave it (loom#295, ADR-0219). */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { ChangeImports, NamedImport } from "../../src/core/change-imports";
import { CROSSING_IMPORTS_LIMIT_UNITS, partOfChange, renderCrossingImports, type PartOfChange } from "../../src/core/crossing-imports";

const HEAD = "a".repeat(40);
const lists = (committed: readonly string[], unstaged: readonly string[] = [], staged: readonly string[] = []) => ({ committed, unstaged, staged });
const part = (scope: readonly string[], committed: readonly string[], unstaged: readonly string[] = []): PartOfChange => {
  const found = partOfChange(scope, lists(committed, unstaged));
  if (found === null) throw new Error("the scope is no part of this change");
  return found;
};
const imports = (between: readonly NamedImport[], unknown: ChangeImports["unknown"] = []): ChangeImports => ({ between, unknown });
const takes = (from: string, to: string, ...names: readonly string[]): NamedImport => ({ from, to, names });

describe("partOfChange", () => {
  it("is a scope that leaves changed files out, with those files", () => {
    expect(partOfChange(["b.ts", "same.ts"], lists(["a.ts", "b.ts"], ["c.ts"], ["d.ts"])))
      .toEqual({ scope: ["b.ts", "same.ts"], outside: ["a.ts", "c.ts", "d.ts"], uncommitted: ["c.ts", "d.ts"] });
  });

  it("is not a scope that holds the whole change, nor one that holds nothing of it", () => {
    expect(partOfChange(["a.ts", "b.ts", "same.ts"], lists(["a.ts"], ["b.ts"]))).toBeNull();
    expect(partOfChange(["same.ts"], lists(["a.ts"]))).toBeNull();
    expect(partOfChange(["same.ts"], lists([]))).toBeNull();
  });
});

describe("renderCrossingImports", () => {
  it("lists both directions by the file to open, sources before tests, and no import that stays on one side", () => {
    const text = renderCrossingImports(part(["in.ts", "in.test.ts"], ["in.ts", "in.test.ts", "z.ts", "y.ts", "y.test.ts"]), HEAD, imports([
      takes("in.ts", "z.ts", "open", "close"), takes("in.test.ts", "in.ts", "stays"), takes("in.test.ts", "y.ts", "fake"),
      takes("z.ts", "in.ts", "Lease"), takes("y.ts", "z.ts", "stays"), takes("y.ts", "in.ts"), takes("y.test.ts", "in.ts", "default"),
    ]));
    expect(text.slice(text.indexOf("###"))).toBe([
      "### Between sources",
      "- `y.ts`\n  - imports `in.ts`\n- `z.ts`\n  - imported by `in.ts`: open, close\n  - imports `in.ts`: Lease",
      "### With a test at one end",
      "- `y.test.ts`\n  - imports `in.ts`: default\n- `y.ts`\n  - imported by `in.test.ts`: fake",
    ].join("\n\n") + "\n");
  });

  it("says where the other side is read, what to ask of it, and that nothing is owed", () => {
    const text = renderCrossingImports(part(["in.ts"], ["in.ts", "out.ts"]), HEAD, imports([takes("in.ts", "out.ts", "x")]));
    expect(text).toContain(`\`git show ${HEAD}:PATH\``);
    expect(text).toContain("who invalidates a value that is kept, whether a value taken as parsed was parsed, who bounds a wait");
    expect(text).toContain("You owe no answer for each import, and a finding still names a file in this scope.");
    expect(text).not.toMatch(/Left out|May import more|uncommitted/);
  });

  it("says that nothing crosses, and asks nothing then", () => {
    const text = renderCrossingImports(part(["in.ts"], ["in.ts", "out.ts"]), HEAD, imports([takes("in.ts", "in.ts")]));
    expect(text).toContain("Loom found no import between");
    expect(text).not.toMatch(/###|git show|You owe/);
  });

  it("counts the files whose imports are not known, and the ones whose uncommitted changes it does not see", () => {
    const scope = part(["in.ts"], ["in.ts", "a.md", "b.md", "c.ts"], ["d.ts"]);
    const of = (unknown: ChangeImports["unknown"]) => renderCrossingImports(scope, HEAD, imports([], unknown)).split("\n\n").slice(2);
    expect(of([{ kind: "no-reader", path: "a.md" }, { kind: "no-reader", path: "b.md" }, { kind: "not-read", path: "c.ts", why: "it does not parse" }])).toEqual([
      "May import more than is known here: 1 file Loom could not read in full, 2 files of kinds it reads no imports of.",
      "Not seen here: the uncommitted changes to 1 file outside this scope.\n",
    ]);
    expect(of([{ kind: "no-reader", path: "a.md" }])[0]).toBe("May import more than is known here: 1 file of kinds it reads no imports of.");
    expect(of([])).toEqual(["Not seen here: the uncommitted changes to 1 file outside this scope.\n"]);
  });

  it("names eight of the names an import takes, and counts the rest", () => {
    const names = ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"];
    const lineOf = (...taken: readonly string[]) => renderCrossingImports(part(["in.ts"], ["in.ts", "o.ts"]), HEAD, imports([takes("in.ts", "o.ts", ...taken)])).trimEnd().split("\n").at(-1);
    expect(lineOf(...names)).toBe("  - imported by `in.ts`: a, b, c, d, e, f, g, h and 2 more");
    expect(lineOf(...names.slice(0, 8))).toBe("  - imported by `in.ts`: a, b, c, d, e, f, g, h");
  });

  it("fits one page of the reader and accounts for every import, a source's before any test's", () => {
    const crossing = fc.record({ outside: fc.integer({ min: 0, max: 60 }), test: fc.boolean(), inward: fc.boolean(), width: fc.integer({ min: 1, max: 120 }) });
    fc.assert(fc.property(fc.array(crossing, { maxLength: 120 }), (drawn) => {
      const between = drawn.map(({ outside, test, inward, width }, index) => {
        const path = `out/${"d".repeat(width)}/${outside}${test ? ".test" : ""}.ts`;
        return inward ? takes(path, "in.ts", `n${index}`) : takes("in.ts", path, `n${index}`);
      });
      const outside = ["out.ts", ...between.map(({ from, to }) => from === "in.ts" ? to : from)];
      const text = renderCrossingImports(part(["in.ts"], ["in.ts", ...outside]), HEAD, imports(between));
      expect(text.length).toBeLessThanOrEqual(CROSSING_IMPORTS_LIMIT_UNITS);
      const listed = between.map((_, index) => new RegExp(`: n${index}$`, "m").test(text));
      const [, left = "0", sources = "0"] = /^Left out for space: (\d+) more imports?, (\d+) of them between sources\.$/m.exec(text) ?? [];
      expect(listed.filter((shown) => !shown)).toHaveLength(Number(left));
      const sourcesMissing = listed.filter((shown, index) => !shown && !drawn[index].test).length;
      expect(sourcesMissing).toBe(Number(sources));
      if (sourcesMissing > 0) expect(listed.some((shown, index) => shown && drawn[index].test)).toBe(false);
    }));
  });

  it("lists as many as fit: one more would not", () => {
    const outside = Array.from({ length: 200 }, (_, index) => `out/${String(index).padStart(3, "0")}.ts`);
    const text = renderCrossingImports(part(["in.ts"], ["in.ts", ...outside]), HEAD, imports(outside.map((path) => takes("in.ts", path, "x"))));
    const entry = "- `out/000.ts`\n  - imported by `in.ts`: x\n".length;
    expect(text.length).toBeGreaterThan(CROSSING_IMPORTS_LIMIT_UNITS - entry - 1);
  });
});
