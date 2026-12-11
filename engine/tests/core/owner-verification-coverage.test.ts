/**
 * Sibling coverage (T5, AD-5): specifier resolution, reach, the coverage
 * decision and the walk that drives its own reads through the `ReadModule`
 * port (#133) — all pure.
 */

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  COVERAGE_READ_BOUND,
  coverageOverFiles,
  decideCoverage,
  reachedFiles,
  siblingCoverage,
} from "../../src/core/owner-verification/coverage";
import { resolveSpecifier } from "../../src/core/owner-verification/specifier-resolution";
import { moduleEdges } from "../../src/core/owner-verification/import-graph";
import type { NonEmpty } from "../../src/core/orchestration-contract";
import { failure, success } from "../../src/core/orchestration-contract/identity";
import type { LoadAliases, PathAliases, ReadModule } from "../../src/core/owner-verification/types";

/** The alias port over aliases already resolved. */
const loaded = (aliases: PathAliases): LoadAliases => () => success(aliases);

const OWNER = "src/rules/owner.ts";
const SIBLING_A = "src/rules/sibling-a.ts";
const SIBLING_B = "src/rules/sibling-b.ts";
const MATRIX = "tests/rules.matrix.test.ts";

/** The due family paths coverage must reach, as `duePaths` hands them over: the owner first, then the siblings in declared order. */
const due = (siblings: readonly string[] = [SIBLING_A, SIBLING_B], owner: string = OWNER): NonEmpty<string> => [owner, ...siblings];

const ALIASES: PathAliases = [{ pattern: "@rules/*", targets: ["src/rules/*"] }];
const known = (...paths: string[]): ReadonlySet<string> => new Set(paths);
const importing = (...specifiers: string[]): string => specifiers.map((s, i) => `import * as m${i} from "${s}";`).join("\n") + "\n";

const SOURCES: Readonly<Record<string, string>> = {
  [OWNER]: "export const decide = (age: number) => age >= 18;\n",
  [SIBLING_A]: 'import { decide } from "./owner";\nexport const a = decide;\n',
  [SIBLING_B]: 'import { decide } from "./owner";\nexport const b = decide;\n',
  "src/rules/index.ts": 'export * from "./sibling-b";\n',
};

const over = (matrixText: string, siblings?: readonly string[], aliases: PathAliases = ALIASES) =>
  coverageOverFiles({
    matrixTest: MATRIX,
    due: due(siblings),
    files: new Map(Object.entries({ ...SOURCES, [MATRIX]: matrixText })),
    aliases,
  });

describe("resolveSpecifier", () => {
  it("AS-006: resolves relative specifiers through the extension ladder in order", () => {
    expect(resolveSpecifier("tests/a.test.ts", "../src/x", [], known("src/x.ts"))).toBe("src/x.ts");
    expect(resolveSpecifier("tests/a.test.ts", "../src/x", [], known("src/x.tsx"))).toBe("src/x.tsx");
    expect(resolveSpecifier("tests/a.test.ts", "../src/x", [], known("src/x.mts"))).toBe("src/x.mts");
    expect(resolveSpecifier("tests/a.test.ts", "../src/x", [], known("src/x.cts"))).toBe("src/x.cts");
    expect(resolveSpecifier("tests/a.test.ts", "../src/x.ts", [], known("src/x.ts"))).toBe("src/x.ts");
    expect(resolveSpecifier("tests/a.test.ts", "../src/x.js", [], known("src/x.ts"))).toBe("src/x.ts");
    expect(resolveSpecifier("tests/a.test.ts", "../src/x.mjs", [], known("src/x.mts"))).toBe("src/x.mts");
    expect(resolveSpecifier("tests/a.test.ts", "../src/x", [], known("src/x/index.ts"))).toBe("src/x/index.ts");
    // The exact file wins over the directory index; `.ts` wins over `.tsx`.
    expect(resolveSpecifier("tests/a.test.ts", "../src/x", [], known("src/x.ts", "src/x/index.ts", "src/x.tsx"))).toBe("src/x.ts");
  });

  it("resolves an extensionless specifier to a JavaScript module, as an allowJs project imports one", () => {
    expect(resolveSpecifier("tests/a.test.ts", "../src/x", [], known("src/x.js"))).toBe("src/x.js");
    expect(resolveSpecifier("tests/a.test.ts", "../src/x", [], known("src/x.jsx"))).toBe("src/x.jsx");
    expect(resolveSpecifier("tests/a.test.ts", "../src/x", [], known("src/x.mjs"))).toBe("src/x.mjs");
    expect(resolveSpecifier("tests/a.test.ts", "../src/x", [], known("src/x.cjs"))).toBe("src/x.cjs");
    expect(resolveSpecifier("tests/a.test.ts", "../src/x", [], known("src/x/index.js"))).toBe("src/x/index.js");
    expect(resolveSpecifier("t.ts", "@/services/api", [{ pattern: "@/*", targets: ["src/*"] }], known("src/services/api.js")))
      .toBe("src/services/api.js");
  });

  it("prefers a TypeScript source over a JavaScript file, whichever extension the specifier spells", () => {
    expect(resolveSpecifier("tests/a.test.ts", "../src/x", [], known("src/x.js", "src/x.ts"))).toBe("src/x.ts");
    expect(resolveSpecifier("tests/a.test.ts", "../src/x", [], known("src/x.js", "src/x/index.ts"))).toBe("src/x.js");
    expect(resolveSpecifier("tests/a.test.ts", "../src/x.js", [], known("src/x.js", "src/x.ts"))).toBe("src/x.ts");
    expect(resolveSpecifier("tests/a.test.ts", "../src/x.js", [], known("src/x.js"))).toBe("src/x.js");
  });

  it("normalizes `.` and `..` segments, and refuses a path that escapes the repository", () => {
    expect(resolveSpecifier("a/b/c.ts", "./../b/./d", [], known("a/b/d.ts"))).toBe("a/b/d.ts");
    expect(resolveSpecifier("a/b/c.ts", "..", [], known("a/index.ts"))).toBe("a/index.ts");
    expect(resolveSpecifier("a.ts", "../outside", [], known("outside.ts"))).toBeNull();
  });

  it("AS-006: resolves aliases with a single `*`, trying targets in order", () => {
    const aliases: PathAliases = [{ pattern: "@lib/*", targets: ["gen/*", "src/lib/*"] }];
    expect(resolveSpecifier("tests/a.test.ts", "@lib/x", aliases, known("src/lib/x.ts"))).toBe("src/lib/x.ts");
    expect(resolveSpecifier("tests/a.test.ts", "@lib/x", aliases, known("gen/x.ts", "src/lib/x.ts"))).toBe("gen/x.ts");
    expect(resolveSpecifier("tests/a.test.ts", "@lib/deep/x.js", aliases, known("src/lib/deep/x.ts"))).toBe("src/lib/deep/x.ts");
  });

  it("AS-006: an exact alias wins over a wildcard, and the longest wildcard prefix wins", () => {
    const aliases: PathAliases = [
      { pattern: "@/*", targets: ["src/*"] },
      { pattern: "@/rules/*", targets: ["lib/rules/*"] },
      { pattern: "@/rules/owner", targets: ["exact/owner"] },
    ];
    const files = known("src/rules/x.ts", "lib/rules/x.ts", "exact/owner.ts", "lib/rules/owner.ts");
    expect(resolveSpecifier("t.ts", "@/rules/x", aliases, files)).toBe("lib/rules/x.ts");
    expect(resolveSpecifier("t.ts", "@/rules/owner", aliases, files)).toBe("exact/owner.ts");
    expect(resolveSpecifier("t.ts", "@/other", aliases, known("src/other.ts"))).toBe("src/other.ts");
  });

  it("AS-006: bare package and absolute specifiers are external and resolve to nothing", () => {
    expect(resolveSpecifier("tests/a.test.ts", "rules/owner", ALIASES, known("rules/owner.ts"))).toBeNull();
    expect(resolveSpecifier("tests/a.test.ts", "vitest", ALIASES, known("vitest.ts"))).toBeNull();
    expect(resolveSpecifier("tests/a.test.ts", "/src/x", ALIASES, known("src/x.ts"))).toBeNull();
    expect(resolveSpecifier("tests/a.test.ts", "../src/missing", ALIASES, known("src/x.ts"))).toBeNull();
  });
});

describe("reachedFiles and decideCoverage", () => {
  it("AS-001: a matrix test importing the owner and every sibling covers the Invariant", () => {
    expect(over(importing("../src/rules/owner", "@rules/sibling-a", "../src/rules/sibling-b.js"))).toEqual({ kind: "covered" });
  });

  it("AS-002: a matrix test omitting one sibling names the Invariant's missing sibling path", () => {
    expect(over(importing("../src/rules/owner", "../src/rules/sibling-a"))).toEqual({ kind: "missing", paths: [SIBLING_B] });
  });

  it("AS-001: a JavaScript sibling imported by an extensionless alias is reached", () => {
    const files = new Map(Object.entries({
      "src/confinement.ts": "export const confine = (url: string) => url;\n",
      "src/services/api.js": 'import { confine } from "../confinement";\nexport const api = confine;\n',
      [MATRIX]: importing("@/confinement", "@/services/api"),
    }));
    expect(coverageOverFiles({ matrixTest: MATRIX, due: ["src/confinement.ts", "src/services/api.js"], files, aliases: [{ pattern: "@/*", targets: ["src/*"] }] }))
      .toEqual({ kind: "covered" });
  });

  it("AS-003: with no sibling entry points only the owner must be reached", () => {
    expect(over(importing("../src/rules/owner"), [])).toEqual({ kind: "covered" });
    expect(over(importing("../src/rules/sibling-a"), [])).toEqual({ kind: "missing", paths: [OWNER] });
  });

  it("AS-006: reach is direct imports closed under re-exports only", () => {
    const files = new Map(Object.entries({ ...SOURCES, [MATRIX]: importing("../src/rules/index", "../src/rules/sibling-a") }));
    expect([...reachedFiles(MATRIX, files, [])].sort()).toEqual(["src/rules/index.ts", SIBLING_A, SIBLING_B].sort());
  });

  it("AS-006: the matrix test's own re-exports are direct edges", () => {
    expect(over('export * from "../src/rules/owner";\nexport { a } from "@rules/sibling-a";\nexport * from "../src/rules";\n'))
      .toEqual({ kind: "covered" });
  });

  it("FR-006: decideCoverage names every missing path in declared order, the owner first", () => {
    expect(decideCoverage(new Set(), due([SIBLING_B, SIBLING_A]))).toEqual({ kind: "missing", paths: [OWNER, SIBLING_B, SIBLING_A] });
    expect(decideCoverage(new Set([SIBLING_B]), due([SIBLING_B, SIBLING_A]))).toEqual({ kind: "missing", paths: [OWNER, SIBLING_A] });
    expect(decideCoverage(new Set([OWNER, SIBLING_A, SIBLING_B]), due())).toEqual({ kind: "covered" });
  });

  it("FR-006: a declared path spelled with `./` still matches its reached file, and is reported as declared", () => {
    expect(decideCoverage(new Set([OWNER]), due([], `./${OWNER}`))).toEqual({ kind: "covered" });
    expect(decideCoverage(new Set(), due([], `./${OWNER}`))).toEqual({ kind: "missing", paths: [`./${OWNER}`] });
  });

  it("a missing matrix test reaches nothing", () => {
    expect(coverageOverFiles({ matrixTest: MATRIX, due: due([]), files: new Map(Object.entries(SOURCES)), aliases: [] }))
      .toEqual({ kind: "missing", paths: [OWNER] });
  });

  it("FR-005: a type-only import reaches nothing, since it never loads the module", () => {
    const matrix = 'import type { decide } from "../src/rules/owner";\nimport { type a } from "@rules/sibling-a";\nimport "../src/rules/sibling-b";\n';
    expect(over(matrix)).toEqual({ kind: "missing", paths: [OWNER, SIBLING_A] });
  });

  it("FR-005: a type-only re-export is never followed, by the matrix test or along a re-export chain", () => {
    const files = new Map(Object.entries({
      ...SOURCES,
      "src/rules/types.ts": 'export type * from "./owner";\nexport { type a } from "./sibling-a";\nexport * from "./sibling-b";\n',
      [MATRIX]: 'export type { decide } from "../src/rules/owner";\nimport "../src/rules/types";\n',
    }));
    expect([...reachedFiles(MATRIX, files, ALIASES)].sort()).toEqual(["src/rules/types.ts", SIBLING_B].sort());
  });

  it("FR-005: a module imported both as types and at runtime is reached", () => {
    expect(over('import type { decide } from "../src/rules/owner";\nimport { decide as run } from "../src/rules/owner";\n', [])).toEqual({ kind: "covered" });
  });
});

// ---------------------------------------------------------------------------
// Laws
// ---------------------------------------------------------------------------

/** A chain `c0 → c1 → … → cN = target` of `n` hops from the matrix test, by re-export or plain import. */
const chainFiles = (hops: number, edge: "reexport" | "import"): Record<string, string> => {
  const link = (i: number) => (i === hops ? "src/chain/target.ts" : `src/chain/c${i}.ts`);
  const files: Record<string, string> = { "src/chain/target.ts": "export const target = 1;\n" };
  for (let i = 1; i < hops; i += 1) {
    const next = `./${link(i + 1).slice("src/chain/".length, -3)}`;
    files[link(i)] = edge === "reexport" ? `export * from "${next}";\n` : `import * as n from "${next}";\nexport const v = n;\n`;
  }
  files[MATRIX] = `import * as first from "../src/chain/${link(1).slice("src/chain/".length, -3)}";\n`;
  return files;
};

const targetDue = due([], "src/chain/target.ts");

describe("coverage laws", () => {
  it("FR-007: AS-006: a re-export chain of any length reaches its target", () => {
    fc.assert(fc.property(fc.integer({ min: 1, max: 40 }), (hops) => {
      const files = new Map(Object.entries(chainFiles(hops, "reexport")));
      expect(coverageOverFiles({ matrixTest: MATRIX, due: targetDue, files, aliases: [] })).toEqual({ kind: "covered" });
    }));
  });

  it("FR-007: AS-003: a plain import chain longer than one hop never reaches its target", () => {
    fc.assert(fc.property(fc.integer({ min: 2, max: 40 }), (hops) => {
      const files = new Map(Object.entries(chainFiles(hops, "import")));
      expect(coverageOverFiles({ matrixTest: MATRIX, due: targetDue, files, aliases: [] }))
        .toEqual({ kind: "missing", paths: ["src/chain/target.ts"] });
    }));
  });

  const MATRICES = [
    importing("../src/rules/owner", "@rules/sibling-a", "../src/rules/index"),
    importing("../src/rules/sibling-a"),
    importing("./owner", "../src/rules"),
    'export * from "../src/rules/index";\nimport "../src/rules/owner.js";\n',
  ];

  it("FR-007: reach and verdict are invariant under the file map's insertion order", () => {
    fc.assert(fc.property(fc.constantFrom(...MATRICES), fc.integer(), (matrixText, seed) => {
      const entries = Object.entries({ ...SOURCES, [MATRIX]: matrixText });
      const shuffled = fc.sample(fc.shuffledSubarray(entries, { minLength: entries.length, maxLength: entries.length }), { seed, numRuns: 1 })[0]!;
      const input = { matrixTest: MATRIX, due: due(), aliases: ALIASES };
      expect(coverageOverFiles({ ...input, files: new Map(shuffled) })).toEqual(coverageOverFiles({ ...input, files: new Map(entries) }));
      expect([...reachedFiles(MATRIX, new Map(shuffled), ALIASES)].sort()).toEqual([...reachedFiles(MATRIX, new Map(entries), ALIASES)].sort());
    }), { numRuns: 60 });
  });

  it("FR-007: a file nothing imports never changes the verdict, whatever its text", () => {
    fc.assert(fc.property(fc.constantFrom(...MATRICES), fc.stringMatching(/^[a-z]{1,8}$/), fc.string(), (matrixText, name, text) => {
      const input = { matrixTest: MATRIX, due: due(), aliases: ALIASES };
      const base = { ...SOURCES, [MATRIX]: matrixText };
      expect(coverageOverFiles({ ...input, files: new Map(Object.entries({ ...base, [`src/unrelated/${name}.ts`]: text })) }))
        .toEqual(coverageOverFiles({ ...input, files: new Map(Object.entries(base)) }));
    }), { numRuns: 60 });
  });
});

// ---------------------------------------------------------------------------
// The self-driving walk over the ReadModule port (#133)
// ---------------------------------------------------------------------------

/**
 * An independent reference decision over the whole repository: a plain
 * fixed-point reach built only from the exported resolver and edge parser,
 * sharing none of the walk's lazy reads, memoization or bound, so the
 * properties below can fail when the walk does.
 */
const referenceCoverage = (repo: Readonly<Record<string, string>>, declared: NonEmpty<string>, aliases: PathAliases) => {
  const known = new Set(Object.keys(repo));
  const loads = (path: string, kinds: readonly ("import" | "reexport")[]): readonly string[] =>
    moduleEdges(path, repo[path]!).filter((edge) => !edge.typeOnly && kinds.includes(edge.kind)).map((edge) => edge.specifier);
  const reached = new Set<string>();
  if (!known.has(MATRIX)) return decideCoverage(reached, declared);
  const visit = (from: string, specifiers: readonly string[]): void => {
    for (const specifier of specifiers) {
      const target = resolveSpecifier(from, specifier, aliases, known);
      if (target === null || reached.has(target)) continue;
      reached.add(target);
      visit(target, loads(target, ["reexport"]));
    }
  };
  visit(MATRIX, loads(MATRIX, ["import", "reexport"]));
  return decideCoverage(reached, declared);
};

/** An in-memory port over `repo` that records every read, refusing the paths in `refused`. */
const recordingPort = (repo: Readonly<Record<string, string>>, refused: ReadonlySet<string> = new Set()) => {
  const reads: string[] = [];
  const read: ReadModule = (path) => {
    reads.push(path);
    if (refused.has(path)) return { kind: "unreadable", failure: { kind: "repository-file-unreadable", detail: `${path} cannot be read: EACCES` } };
    return path in repo ? { kind: "text", text: repo[path]! } : { kind: "absent" };
  };
  return { read, reads };
};

// Random repositories over every resolution path the walk must read
// ahead of the decision: single- and multi-target tsconfig aliases, `.tsx` and
// `.mts` fallbacks, JavaScript modules (an allowJs project), `.js`/`.mjs`
// specifiers naming TypeScript sources,
// directory indexes, and layouts where an earlier ladder candidate (`m.ts`
// before `m/index.ts`, `gen/*` before `src/*`) exists beside a later one.

const SLOTS = ["m0", "m1", "m2"] as const;
type Slot = (typeof SLOTS)[number];

const LAYOUTS = ["ts", "tsx", "mts", "js", "ts-and-js", "index", "js-index", "ts-and-index", "tsx-and-index", "gen-and-src", "absent"] as const;
type Layout = (typeof LAYOUTS)[number];

/** The repository files a slot's layout holds, in ladder order. */
const filesOf = (slot: Slot, layout: Layout): readonly string[] => ({
  ts: [`src/${slot}.ts`],
  tsx: [`src/${slot}.tsx`],
  mts: [`src/${slot}.mts`],
  js: [`src/${slot}.js`],
  "ts-and-js": [`src/${slot}.ts`, `src/${slot}.js`],
  index: [`src/${slot}/index.ts`],
  "js-index": [`src/${slot}/index.js`],
  "ts-and-index": [`src/${slot}.ts`, `src/${slot}/index.ts`],
  "tsx-and-index": [`src/${slot}.tsx`, `src/${slot}/index.ts`],
  "gen-and-src": [`gen/${slot}.ts`, `src/${slot}.ts`],
  absent: [],
})[layout];

const STYLES = ["relative", "relative-js", "relative-mjs", "alias", "multi-alias"] as const;
type Style = (typeof STYLES)[number];

const LAYOUT_ALIASES: PathAliases = [
  { pattern: "@a/*", targets: ["src/*"] },
  { pattern: "@m/*", targets: ["gen/*", "src/*"] },
];

/** A relative specifier from a file's directory to `src/<slot>`. */
const relativeTo = (from: string, slot: Slot): string => {
  const fromDir = from.split("/").slice(0, -1);
  const target = ["src", slot];
  let common = 0;
  while (common < fromDir.length && common < target.length && fromDir[common] === target[common]) common += 1;
  const up = fromDir.length - common;
  const down = target.slice(common).join("/");
  return `${up === 0 ? "./" : "../".repeat(up)}${down === "" ? "." : down}`;
};

const specifierOf = (from: string, slot: Slot, style: Style): string =>
  ({
    relative: relativeTo(from, slot),
    "relative-js": `${relativeTo(from, slot)}.js`,
    "relative-mjs": `${relativeTo(from, slot)}.mjs`,
    alias: `@a/${slot}`,
    "multi-alias": `@m/${slot}`,
  })[style];

type LayoutEdge = Readonly<{ slot: Slot; style: Style; kind: "import" | "reexport"; typeOnly: boolean }>;

const layoutEdge: fc.Arbitrary<LayoutEdge> = fc.record({
  slot: fc.constantFrom(...SLOTS),
  style: fc.constantFrom(...STYLES),
  kind: fc.constantFrom<"import" | "reexport">("import", "reexport"),
  typeOnly: fc.boolean(),
});

const textOf = (from: string, edges: readonly LayoutEdge[]): string =>
  edges.map(({ slot, style, kind, typeOnly }, index) => {
    const specifier = specifierOf(from, slot, style);
    const type = typeOnly ? "type " : "";
    return kind === "reexport" ? `export ${type}* from "${specifier}";` : `import ${type}* as e${index} from "${specifier}";`;
  }).join("\n") + "\n";

/** A repository of the slots plus the matrix test, and the due paths over them: m0 the owner, m1 and m2 its siblings. */
const layoutRepository = fc.record({
  layouts: fc.tuple(...SLOTS.map(() => fc.constantFrom(...LAYOUTS))),
  edges: fc.tuple(...SLOTS.map(() => fc.array(layoutEdge, { maxLength: 3 }))),
  matrix: fc.array(layoutEdge, { minLength: 1, maxLength: 4 }),
}).map(({ layouts, edges, matrix }) => {
  const repo: Record<string, string> = { [MATRIX]: textOf(MATRIX, matrix) };
  SLOTS.forEach((slot, index) => {
    for (const file of filesOf(slot, layouts[index]!)) repo[file] = textOf(file, edges[index]!);
  });
  const declaredPath = (index: number): string => filesOf(SLOTS[index]!, layouts[index]!)[0] ?? `src/${SLOTS[index]!}.ts`;
  return { repo, due: due([declaredPath(1), declaredPath(2)], declaredPath(0)) };
});

describe("siblingCoverage: the walk drives its own reads", () => {
  it("reads the matrix test first, then only the files coverage needs, each once", () => {
    const repo = {
      ...SOURCES,
      [MATRIX]: importing("../src/rules/owner", "@rules/sibling-a", "../src/rules/index"),
      "src/unrelated.ts": "export {};\n",
    };
    const port = recordingPort(repo);
    expect(siblingCoverage({ matrixTest: MATRIX, due: due(), aliases: loaded(ALIASES), read: port.read })).toEqual({ kind: "covered" });
    expect(port.reads[0]).toBe(MATRIX);
    expect(new Set(port.reads).size).toBe(port.reads.length);
    expect(port.reads.filter((path) => path in repo).sort()).toEqual([MATRIX, "src/rules/index.ts", OWNER, SIBLING_A, SIBLING_B].sort());
    expect(port.reads).not.toContain("src/unrelated.ts");
  });

  it("FR-007: the self-driven walk decides exactly as an independent whole-repository reach does", () => {
    fc.assert(fc.property(fc.integer({ min: 1, max: 12 }), fc.constantFrom<"reexport" | "import">("reexport", "import"), (hops, edge) => {
      const repo = chainFiles(hops, edge);
      const port = recordingPort(repo);
      expect(siblingCoverage({ matrixTest: MATRIX, due: targetDue, aliases: loaded([]), read: port.read }))
        .toEqual(referenceCoverage(repo, targetDue, []));
      expect(new Set(port.reads).size).toBe(port.reads.length);
    }));
  });

  it("FR-007: the self-driven walk decides exactly as an independent whole-repository reach does, over aliases, fallbacks, indexes and ladder order", () => {
    fc.assert(fc.property(layoutRepository, ({ repo, due: declared }) => {
      const port = recordingPort(repo);
      expect(siblingCoverage({ matrixTest: MATRIX, due: declared, aliases: loaded(LAYOUT_ALIASES), read: port.read }))
        .toEqual(referenceCoverage(repo, declared, LAYOUT_ALIASES));
      expect(new Set(port.reads).size).toBe(port.reads.length);
      expect(port.reads[0]).toBe(MATRIX);
    }), { numRuns: 1000 });
  });

  it("FR-007: a ladder stops at its first present candidate: a later candidate beside it is never read", () => {
    const repo = {
      [MATRIX]: 'import "../src/m0";\n',
      "src/m0.ts": "export const m0 = 0;\n",
      "src/m0/index.ts": "export const later = 0;\n",
    };
    const port = recordingPort(repo);
    siblingCoverage({ matrixTest: MATRIX, due: due([], "src/m0.ts"), aliases: loaded([]), read: port.read });
    expect(port.reads).toEqual([MATRIX, "src/m0", "src/m0.ts"]);
  });

  it("FR-007: an alias met only after its later target was read still resolves to the earlier target", () => {
    const repo = {
      [MATRIX]: 'import "../src/m0";\nimport "../src/m1";\n',
      "src/m0.ts": "export const m0 = 0;\n",
      "gen/m0.ts": "export const m0 = 0;\n",
      "src/m1.ts": 'export * from "@m/m0";\n',
    };
    const port = recordingPort(repo);
    expect(siblingCoverage({ matrixTest: MATRIX, due: due(["src/m1.ts"], "gen/m0.ts"), aliases: loaded(LAYOUT_ALIASES), read: port.read }))
      .toEqual({ kind: "covered" });
    expect(port.reads).toContain("gen/m0.ts");
  });

  it("a missing matrix test reads only the matrix test and reaches nothing", () => {
    const port = recordingPort({});
    expect(siblingCoverage({ matrixTest: MATRIX, due: due([]), aliases: loaded([]), read: port.read })).toEqual({ kind: "missing", paths: [OWNER] });
    expect(port.reads).toEqual([MATRIX]);
  });

  it("a refused read the walk needs is that read's infrastructure failure, never a missing path, and stops the reads", () => {
    const repo = { ...SOURCES, [MATRIX]: importing("../src/rules/owner", "../src/rules/sibling-a", "../src/rules/sibling-b") };
    const port = recordingPort(repo, new Set([SIBLING_A]));
    expect(siblingCoverage({ matrixTest: MATRIX, due: due(), aliases: loaded([]), read: port.read })).toEqual({
      kind: "infrastructure",
      failure: { kind: "repository-file-unreadable", detail: `${SIBLING_A} cannot be read: EACCES` },
    });
    expect(port.reads.at(-1)).toBe(SIBLING_A);
  });

  it("a refused file the walk never needs is never read, so it never fails coverage", () => {
    const repo = { ...SOURCES, [MATRIX]: importing("../src/rules/owner", "../src/rules/sibling-a", "../src/rules/sibling-b"), "src/locked.ts": "" };
    const port = recordingPort(repo, new Set(["src/locked.ts"]));
    expect(siblingCoverage({ matrixTest: MATRIX, due: due(), aliases: loaded([]), read: port.read })).toEqual({ kind: "covered" });
    expect(port.reads).not.toContain("src/locked.ts");
  });

  it("reading past the bound is a coverage-bound-exceeded infrastructure failure, and the walk reads no further", () => {
    const repo = chainFiles(COVERAGE_READ_BOUND + 5, "reexport");
    const port = recordingPort(repo);
    const verdict = siblingCoverage({ matrixTest: MATRIX, due: targetDue, aliases: loaded([]), read: port.read });
    expect(verdict).toMatchObject({ kind: "infrastructure", failure: { kind: "coverage-bound-exceeded" } });
    if (verdict.kind === "infrastructure") expect(verdict.failure.detail).toContain(String(COVERAGE_READ_BOUND));
    expect(port.reads.filter((path) => path in repo)).toHaveLength(COVERAGE_READ_BOUND + 1);
    expect(COVERAGE_READ_BOUND).toBe(512);
  });
});

describe("sibling coverage over a Java family (issue #254)", () => {
  const OWNER = "billing/src/main/java/p/q/C.java";
  const SIBLING = "billing/src/main/java/p/q/S.java";
  const MATRIX = "billing/src/test/java/t/Matrix.java";
  const JAVA_SOURCES: ReadonlyMap<string, string> = new Map([
    [OWNER, "package p.q;\n\nfinal class C { static void of() {} }\n"],
    [SIBLING, "package p.q;\n\nfinal class S { static void of() {} }\n"],
  ]);
  const javaCoverage = (matrixText: string, duePaths: NonEmpty<string> = [OWNER, SIBLING], sources = JAVA_SOURCES) =>
    coverageOverFiles({ matrixTest: MATRIX, due: duePaths, files: new Map([...sources, [MATRIX, matrixText]]), aliases: [] });
  const javaTest = (...imports: readonly string[]): string =>
    ["package t;", "", ...imports, "", "final class Matrix {", "  void matrix() { C.of(); S.of(); }", "}", ""].join("\n");

  it("is covered when the matrix test imports the owner and every due sibling", () => {
    expect(javaCoverage(javaTest("import p.q.C;", "import p.q.S;"))).toEqual({ kind: "covered" });
  });

  it("names every due path the test does not reach, in declared order, the owner first", () => {
    expect(javaCoverage(javaTest("import p.q.C;"))).toEqual({ kind: "missing", paths: [SIBLING] });
    expect(javaCoverage(javaTest("import java.util.List;"))).toEqual({ kind: "missing", paths: [OWNER, SIBLING] });
  });

  it("reads the matrix test and each due path once, and decides reach from the test's names alone", () => {
    const reads: string[] = [];
    const read: ReadModule = (path) => {
      reads.push(path);
      const text = path === MATRIX ? javaTest("import p.q.C;", "import p.q.S;") : JAVA_SOURCES.get(path);
      return text === undefined ? { kind: "absent" } : { kind: "text", text };
    };
    expect(siblingCoverage({ matrixTest: MATRIX, due: [OWNER, SIBLING], aliases: loaded([]), read })).toEqual({ kind: "covered" });
    expect(reads).toEqual([MATRIX, OWNER, SIBLING]);
  });

  it("reports a due path the test names but the workspace does not have as missing", () => {
    // The test imports the owner, but the owner is not a file: a name is not coverage.
    const verdict = coverageOverFiles({
      matrixTest: MATRIX,
      due: [OWNER, SIBLING],
      files: new Map([[SIBLING, JAVA_SOURCES.get(SIBLING)!], [MATRIX, javaTest("import p.q.C;", "import p.q.S;")]]),
      aliases: [],
    });
    expect(verdict).toEqual({ kind: "missing", paths: [OWNER] });
  });

  it("keeps a due path the filesystem refuses as that read's infrastructure failure, never a missing path", () => {
    const read: ReadModule = (path) => {
      if (path === MATRIX) return { kind: "text", text: javaTest("import p.q.C;", "import p.q.S;") };
      if (path === OWNER) return { kind: "unreadable", failure: { kind: "repository-file-unreadable", detail: `${OWNER} cannot be read: EACCES` } };
      return { kind: "text", text: JAVA_SOURCES.get(path)! };
    };
    const verdict = siblingCoverage({ matrixTest: MATRIX, due: [OWNER, SIBLING], aliases: loaded([]), read });
    expect(verdict).toMatchObject({ kind: "infrastructure", failure: { kind: "repository-file-unreadable" } });
  });

  it("keeps an unreadable Java matrix test as that read's infrastructure failure", () => {
    const read: ReadModule = (path) => path === MATRIX
      ? { kind: "unreadable", failure: { kind: "repository-file-unreadable", detail: `${MATRIX} cannot be read: EACCES` } }
      : { kind: "text", text: JAVA_SOURCES.get(path)! };
    const verdict = siblingCoverage({ matrixTest: MATRIX, due: [OWNER, SIBLING], aliases: loaded([]), read });
    expect(verdict).toMatchObject({ kind: "infrastructure", failure: { kind: "repository-file-unreadable" } });
  });

  it("refuses a family that mixes languages as unsupported-language, never as a missing path", () => {
    const verdict = javaCoverage(javaTest("import p.q.C;", "import p.q.S;"), [OWNER, "src/rules/sibling-a.ts"]);
    expect(verdict).toMatchObject({ kind: "infrastructure", failure: { kind: "unsupported-language" } });
    if (verdict.kind === "infrastructure") expect(verdict.failure.detail).toContain("src/rules/sibling-a.ts");
  });

  it("refuses a matrix test no reader reads as unsupported-language", () => {
    const kotlin = coverageOverFiles({ matrixTest: "src/test/kotlin/Matrix.kt", due: [OWNER], files: new Map([[OWNER, ""]]), aliases: [] });
    expect(kotlin).toMatchObject({ kind: "infrastructure", failure: { kind: "unsupported-language" } });
  });

  it("reports a Java matrix test that does not parse as owner-unparseable, never as a missing sibling", () => {
    const verdict = javaCoverage("package t;\nfinal class Matrix { void f() { if ( } }\n");
    expect(verdict).toMatchObject({ kind: "infrastructure", failure: { kind: "owner-unparseable" } });
    if (verdict.kind === "infrastructure") expect(verdict.failure.detail).toContain(MATRIX);
  });

  it("an absent Java matrix test reaches nothing, so every due path is missing", () => {
    const verdict = coverageOverFiles({ matrixTest: MATRIX, due: [OWNER, SIBLING], files: new Map(JAVA_SOURCES), aliases: [] });
    expect(verdict).toEqual({ kind: "missing", paths: [OWNER, SIBLING] });
  });

  it("reaches a due path in a package with a contextual-keyword segment the test imports, never a false missing", () => {
    const owner = "billing/src/main/java/p/record/C.java";
    const verdict = coverageOverFiles({
      matrixTest: MATRIX,
      due: [owner],
      files: new Map([[owner, "package p.record;\n\nfinal class C { static void of() {} }\n"], [MATRIX, "package t;\n\nimport p.record.C;\n\nfinal class Matrix { void f() { C.of(); } }\n"]]),
      aliases: [],
    });
    expect(verdict).toEqual({ kind: "covered" });
  });
});

describe("sibling coverage loads aliases only for a TypeScript family", () => {
  const BROKEN: LoadAliases = () => failure({ kind: "alias-config-unresolvable", detail: "the tsconfig does not parse" });
  const JAVA_OWNER = "src/main/java/p/C.java";
  const JAVA_MATRIX = "src/test/java/p/CTest.java";

  it("never asks the alias port for a Java family, so a broken tsconfig cannot block it", () => {
    let asked = 0;
    const counting: LoadAliases = () => {
      asked += 1;
      return BROKEN();
    };
    const read: ReadModule = (path) =>
      path === JAVA_MATRIX ? { kind: "text", text: "package p;\n\nfinal class CTest { void f() { C.of(); } }\n" } : { kind: "text", text: "package p;\n\nfinal class C {}\n" };
    expect(siblingCoverage({ matrixTest: JAVA_MATRIX, due: [JAVA_OWNER], aliases: counting, read })).toEqual({ kind: "covered" });
    expect(asked).toBe(0);
  });

  it("reports a mixed family as unsupported-language before any alias load, so a broken tsconfig cannot mask it", () => {
    const verdict = siblingCoverage({ matrixTest: MATRIX, due: [JAVA_OWNER], aliases: BROKEN, read: () => ({ kind: "absent" }) });
    expect(verdict).toMatchObject({ kind: "infrastructure", failure: { kind: "unsupported-language" } });
  });

  it("reports a TypeScript family's alias failure as that family's infrastructure failure", () => {
    const verdict = siblingCoverage({ matrixTest: MATRIX, due: due(), aliases: BROKEN, read: recordingPort(SOURCES).read });
    expect(verdict).toEqual({ kind: "infrastructure", failure: { kind: "alias-config-unresolvable", detail: "the tsconfig does not parse" } });
  });
});
