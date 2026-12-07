import { describe, expect, it } from "vitest";
import fc from "fast-check";
import {
  parseSymbolRemovals,
  referenceFamilyOf,
  renderSymbolRemovalProblem,
  spellsSymbol,
  symbolRemovalFamilies,
  symbolRemovalProblems,
  type RemovalTaskView,
  type SymbolRemoval,
} from "../../src/core/symbol-removals";

const errorsOf = (parse: ReturnType<typeof parseSymbolRemovals>): readonly string[] => (parse.ok ? [] : parse.errors);

const removal = (symbol: string, path: string, waivers: SymbolRemoval["waivers"] = []): SymbolRemoval => ({ symbol, path, waivers });

const task = (id: string, fileList: readonly string[], removals: readonly SymbolRemoval[] = [], dependsOn: readonly string[] = []): RemovalTaskView =>
  ({ id, dependsOn, fileList, removals });

/** alert-bridge Wave 10, T39: the catalogue rename that left every caller of the old names out of scope. */
const CATALOGUE = new Map([
  ["src/catalogue/ids.ts", "export type IncidentEventId = string & { readonly brand: unique symbol };\n"],
  ["src/catalogue/hysteresis.ts", "export function hysteresis(window: number): number { return window; }\n"],
  ["src/alerts/router.ts", "import { hysteresis } from '../catalogue/hysteresis';\nexport const route = () => hysteresis(3);\n"],
  ["src/alerts/router.test.ts", "import { hysteresis } from '../catalogue/hysteresis';\nit('h', () => hysteresis(1));\n"],
  ["src/alerts/feed.ts", "import type { IncidentEventId } from '../catalogue/ids';\nexport const feed: IncidentEventId[] = [];\n"],
  ["src/alerts/flags.ts", "export const hysteresisEnabled = true;\n"],
  ["docs/adr/ADR-0007-hysteresis.md", "We keep `hysteresis` until the stateless cutover.\n"],
]);

describe("parseSymbolRemovals", () => {
  const files = ["src/catalogue/hysteresis.ts", "src/alerts/router.ts"];

  it("reads each removal of a declared file, with its waivers", () => {
    const raw = [{ symbol: "hysteresis", path: "src/catalogue/hysteresis.ts", waivers: [{ path: "src/legacy/window.ts", reason: "its local hysteresis shadows the import" }] }];
    expect(parseSymbolRemovals(raw, "Task T39", files)).toEqual({ ok: true, value: raw });
    expect(parseSymbolRemovals([], "Task T39", files)).toEqual({ ok: true, value: [] });
  });

  it("refuses an omitted field, never reading it as none", () => {
    expect(errorsOf(parseSymbolRemovals(undefined, "Task T39", files))).toEqual([
      "Task T39: missing required 'removed_symbols' (use [] when the Task removes or renames no symbol)",
    ]);
  });

  it("names every defect of an entry", () => {
    expect(errorsOf(parseSymbolRemovals("hysteresis", "Task T39", files))).toEqual([
      "Task T39: 'removed_symbols' must be an array of {symbol, path, waivers}",
    ]);
    expect(errorsOf(parseSymbolRemovals([
      "hysteresis",
      { symbol: "hysteresis", path: "src/catalogue/hysteresis.ts" },
      { symbol: "hysteresis()", path: "src/other.ts", waivers: [] },
      { symbol: "hysteresis", path: "src/catalogue/hysteresis.ts", waivers: [], kind: "rename" },
      { symbol: "x", path: "src/alerts/router.ts", waivers: [{ path: "src/alerts/router.ts", reason: "self" }] },
      { symbol: "x", path: "src/catalogue/hysteresis.ts", waivers: [{ path: "src/a.ts", reason: " padded" }, { path: "src/b.ts", reason: "ok", extra: 1 }] },
    ], "Task T39", files))).toEqual([
      "Task T39: removed_symbols[0] must be an object {symbol, path, waivers}, got \"hysteresis\"",
      "Task T39: removed_symbols[1].waivers must be an array of {path, reason} (use [] when no reference is waived)",
      "Task T39: removed_symbols[2].symbol must be one identifier (the name callers spell; for a rename, the old name), got \"hysteresis()\"",
      "Task T39: removed_symbols[2].path 'src/other.ts' is not in this Task's file_list; a Task removes a symbol only from a file it declares",
      "Task T39: removed_symbols[3] carries exactly symbol, path and waivers; found 'kind'",
      "Task T39: removed_symbols[4].waivers[0].path 'src/alerts/router.ts' is the file the symbol leaves; it is in the Task's own file_list, so remove the waiver",
      "Task T39: removed_symbols[5].waivers[0].reason must be a non-empty trimmed sentence saying why the change cannot break the file",
      "Task T39: removed_symbols[5].waivers[1] carries exactly path and reason; found 'extra'",
    ]);
  });

  it("refuses a pair twice and a waiver twice", () => {
    const twice = { symbol: "hysteresis", path: "src/catalogue/hysteresis.ts", waivers: [] };
    expect(errorsOf(parseSymbolRemovals([twice, twice], "Task T39", files))).toEqual([
      "Task T39: removed_symbols repeats 'hysteresis' in 'src/catalogue/hysteresis.ts'",
    ]);
    const waiver = { path: "src/legacy/window.ts", reason: "shadowed" };
    expect(errorsOf(parseSymbolRemovals([{ ...twice, waivers: [waiver, waiver] }], "Task T39", files))).toEqual([
      "Task T39: removed_symbols[0].waivers repeats 'src/legacy/window.ts'",
    ]);
  });
});

describe("referenceFamilyOf and spellsSymbol", () => {
  it("groups the languages that call each other, and any other file by its extension", () => {
    expect(["a.ts", "b/c.tsx", "d.js", "e.vue", "f.mjs"].map(referenceFamilyOf)).toEqual(Array(5).fill("ecmascript"));
    expect(["A.java", "B.kt", "c.kts", "D.scala"].map(referenceFamilyOf)).toEqual(Array(4).fill("jvm"));
    expect(referenceFamilyOf("src/lib.rs")).toBe("extension:.rs");
    expect(referenceFamilyOf("docs/adr/x.md")).toBe("extension:.md");
    expect(referenceFamilyOf(".bashrc")).toBe("extension:");
    expect(referenceFamilyOf("Makefile")).toBe("extension:");
  });

  it("matches a whole identifier only", () => {
    expect(spellsSymbol("route(hysteresis(3))", "hysteresis")).toBe(true);
    expect(spellsSymbol("hysteresis", "hysteresis")).toBe(true);
    expect(spellsSymbol("x.hysteresis;", "hysteresis")).toBe(true);
    expect(spellsSymbol("hysteresisEnabled", "hysteresis")).toBe(false);
    expect(spellsSymbol("useHysteresis $hysteresis hysteresis_2", "hysteresis")).toBe(false);
    expect(spellsSymbol("$hysteresis hysteresis", "hysteresis")).toBe(true);
  });
});

describe("symbolRemovalProblems", () => {
  it("refuses T39's shape: a rename whose callers are in no file_list (#346)", () => {
    const roster = [task("T39", ["src/catalogue/ids.ts", "src/catalogue/hysteresis.ts"], [
      removal("IncidentEventId", "src/catalogue/ids.ts"),
      removal("hysteresis", "src/catalogue/hysteresis.ts"),
    ])];
    const problems = symbolRemovalProblems(roster, CATALOGUE);
    expect(problems).toEqual([
      { kind: "references-out-of-scope", taskId: "T39", symbol: "IncidentEventId", path: "src/catalogue/ids.ts", references: ["src/alerts/feed.ts"] },
      { kind: "references-out-of-scope", taskId: "T39", symbol: "hysteresis", path: "src/catalogue/hysteresis.ts", references: ["src/alerts/router.test.ts", "src/alerts/router.ts"] },
    ]);
    expect(renderSymbolRemovalProblem(problems[1]!)).toBe(
      "Task T39 removes 'hysteresis' from 'src/catalogue/hysteresis.ts', but src/alerts/router.test.ts, src/alerts/router.ts " +
        "spell it and are in no file_list of T39 or a Task it depends on: the Task would leave those callers broken outside its " +
        "scope. Add each to T39's file_list (or to a Task T39 depends on), or, for a file the change cannot break, waive it in " +
        "that removed_symbols entry's waivers as {\"path\":\"<file>\",\"reason\":\"<why it stays correct>\"}",
    );
  });

  it("admits the removal once every caller is in the Task, or in a Task it depends on, transitively", () => {
    const removing = removal("hysteresis", "src/catalogue/hysteresis.ts");
    expect(symbolRemovalProblems([task("T39", ["src/catalogue/hysteresis.ts", "src/alerts/router.ts", "src/alerts/router.test.ts"], [removing])], CATALOGUE)).toEqual([]);
    expect(symbolRemovalProblems([
      task("T10", ["src/alerts/router.ts"]),
      task("T20", ["src/alerts/router.test.ts"], [], ["T10"]),
      task("T39", ["src/catalogue/hysteresis.ts"], [removing], ["T20"]),
    ], CATALOGUE)).toEqual([]);
  });

  it("never counts a sibling the Task does not depend on: its edit may land after the removal", () => {
    expect(symbolRemovalProblems([
      task("T38", ["src/alerts/router.ts", "src/alerts/router.test.ts"]),
      task("T39", ["src/catalogue/hysteresis.ts"], [removal("hysteresis", "src/catalogue/hysteresis.ts")]),
    ], CATALOGUE)).toEqual([
      expect.objectContaining({ kind: "references-out-of-scope", references: ["src/alerts/router.test.ts", "src/alerts/router.ts"] }),
    ]);
  });

  it("reads a document, a longer identifier and another language as no reference", () => {
    const sources = new Map([...CATALOGUE, ["src/Legacy.java", "class Legacy { int hysteresis; }"]]);
    const problems = symbolRemovalProblems([task("T39", ["src/catalogue/hysteresis.ts", "src/alerts/router.ts", "src/alerts/router.test.ts"], [removal("hysteresis", "src/catalogue/hysteresis.ts")])], sources);
    expect(problems).toEqual([]);
  });

  it("answers a reference with a waiver, and refuses a waiver that answers nothing", () => {
    const waived = removal("hysteresis", "src/catalogue/hysteresis.ts", [
      { path: "src/alerts/router.ts", reason: "T39 rewrites the import in place" },
      { path: "src/alerts/router.test.ts", reason: "the test is deleted with the cutover" },
      { path: "src/alerts/flags.ts", reason: "only a longer name" },
      { path: "src/catalogue/hysteresis.test.ts", reason: "no such file" },
    ]);
    const problems = symbolRemovalProblems([task("T39", ["src/catalogue/hysteresis.ts", "src/alerts/router.test.ts"], [waived])], CATALOGUE);
    expect(problems).toEqual([
      { kind: "waiver-moot", taskId: "T39", symbol: "hysteresis", path: "src/catalogue/hysteresis.ts", waived: "src/alerts/router.test.ts" },
      { kind: "waiver-not-referencing", taskId: "T39", symbol: "hysteresis", path: "src/catalogue/hysteresis.ts", waived: "src/alerts/flags.ts" },
      { kind: "waiver-not-referencing", taskId: "T39", symbol: "hysteresis", path: "src/catalogue/hysteresis.ts", waived: "src/catalogue/hysteresis.test.ts" },
    ]);
    expect(problems.map(renderSymbolRemovalProblem)).toEqual([
      "Task T39 waives 'src/alerts/router.test.ts' for 'hysteresis', but 'src/alerts/router.test.ts' is already in T39's scope; remove the waiver",
      "Task T39 waives 'src/alerts/flags.ts' for 'hysteresis', but 'src/alerts/flags.ts' does not spell 'hysteresis' in the defining file's language (or does not exist); remove the waiver",
      "Task T39 waives 'src/catalogue/hysteresis.test.ts' for 'hysteresis', but 'src/catalogue/hysteresis.test.ts' does not spell 'hysteresis' in the defining file's language (or does not exist); remove the waiver",
    ]);
  });

  it("refuses a waiver for a caller a depended-on Task already holds, transitively", () => {
    const waived = removal("hysteresis", "src/catalogue/hysteresis.ts", [
      { path: "src/alerts/router.ts", reason: "T10 rewrites the import" },
      { path: "src/alerts/router.test.ts", reason: "T20 rewrites the test" },
    ]);
    expect(symbolRemovalProblems([
      task("T10", ["src/alerts/router.ts"]),
      task("T20", ["src/alerts/router.test.ts"], [], ["T10"]),
      task("T39", ["src/catalogue/hysteresis.ts"], [waived], ["T20"]),
    ], CATALOGUE)).toEqual([
      { kind: "waiver-moot", taskId: "T39", symbol: "hysteresis", path: "src/catalogue/hysteresis.ts", waived: "src/alerts/router.ts" },
      { kind: "waiver-moot", taskId: "T39", symbol: "hysteresis", path: "src/catalogue/hysteresis.ts", waived: "src/alerts/router.test.ts" },
    ]);
  });

  it("refuses a declaration that names an absent file or a symbol its file does not spell", () => {
    const problems = symbolRemovalProblems([task("T39", ["src/catalogue/gone.ts", "src/catalogue/ids.ts"], [
      removal("hysteresis", "src/catalogue/gone.ts"),
      removal("IncidentId", "src/catalogue/ids.ts"),
    ])], CATALOGUE);
    expect(problems.map(renderSymbolRemovalProblem)).toEqual([
      "Task T39 removes 'hysteresis' from 'src/catalogue/gone.ts', but 'src/catalogue/gone.ts' does not exist; a Task removes a " +
        "symbol only from a file the repository holds, so name the file that defines it or drop the entry",
      "Task T39 removes 'IncidentId' from 'src/catalogue/ids.ts', but 'src/catalogue/ids.ts' does not spell 'IncidentId'; name " +
        "the symbol as callers spell it (for a rename, the old name) and the file that defines it",
    ]);
  });

  it("ends the dependency walk at a cycle (refused elsewhere) instead of looping", () => {
    const roster = [
      task("T1", ["src/alerts/router.ts"], [], ["T2"]),
      task("T2", ["src/catalogue/hysteresis.ts", "src/alerts/router.test.ts"], [removal("hysteresis", "src/catalogue/hysteresis.ts")], ["T1"]),
    ];
    expect(symbolRemovalProblems(roster, CATALOGUE)).toEqual([]);
  });

  it("names the families the shell must read: one per defining file's language", () => {
    expect(symbolRemovalFamilies([task("T1", [], [removal("a", "src/a.ts"), removal("b", "src/b.tsx"), removal("C", "src/C.kt")])]))
      .toEqual(new Set(["ecmascript", "jvm"]));
    expect(symbolRemovalFamilies([task("T1", [])])).toEqual(new Set());
  });
});

describe("symbolRemovalProblems — properties", () => {
  // A keyword the constructed texts spell would make a bystander a reference.
  const symbol = fc.stringMatching(/^[a-z][A-Za-z0-9]{0,5}$/).filter((name) => !["const", "import", "from", "export", "function", "void"].includes(name));
  const callerNames = fc.uniqueArray(fc.stringMatching(/^[a-z]{1,6}$/), { maxLength: 5 });

  /**
   * A defining file and two populations constructed independently of the rule:
   * callers spell the symbol as a call, bystanders spell only a longer name or
   * live in a document. The oracle is the callers, by construction.
   */
  const scenario = fc.record({ symbol, callers: callerNames, bystanders: callerNames }).map(({ symbol: name, callers, bystanders }) => {
    const callerPaths = callers.map((caller) => `src/callers/${caller}.ts`);
    const bystanderPaths = bystanders.flatMap((bystander) => [`src/bystanders/${bystander}.tsx`, `docs/${bystander}.md`]);
    const sources = new Map<string, string>([
      ["src/defining.ts", `export function ${name}(): void {}\n`],
      ...callerPaths.map((path) => [path, `import { ${name} } from "../defining";\n${name}();\n`] as const),
      ...bystanderPaths.map((path) => [path, path.endsWith(".md") ? `Mentions ${name} in prose.` : `const ${name}Later = 1;`] as const),
    ]);
    return { name, callerPaths: [...callerPaths].sort(), sources };
  });

  const removing = (name: string, waivers: SymbolRemoval["waivers"] = []) => [removal(name, "src/defining.ts", waivers)];

  it("reports exactly the constructed callers when none is in scope", () => {
    fc.assert(fc.property(scenario, ({ name, callerPaths, sources }) => {
      const problems = symbolRemovalProblems([task("T1", ["src/defining.ts"], removing(name))], sources);
      expect(problems).toEqual(callerPaths.length === 0
        ? []
        : [{ kind: "references-out-of-scope", taskId: "T1", symbol: name, path: "src/defining.ts", references: callerPaths }]);
    }));
  });

  it("is answered by the remedy it names: the callers in the Task, in a dependency chain, or waived", () => {
    fc.assert(fc.property(scenario, fc.integer({ min: 1, max: 4 }), ({ name, callerPaths, sources }, depth) => {
      expect(symbolRemovalProblems([task("T1", ["src/defining.ts", ...callerPaths], removing(name))], sources)).toEqual([]);

      const chain = Array.from({ length: depth }, (_, index) =>
        task(`T${index + 1}`, index === 0 ? callerPaths : [], [], index === 0 ? [] : [`T${index}`]));
      const holder = task(`T${depth + 1}`, ["src/defining.ts"], removing(name), [`T${depth}`]);
      expect(symbolRemovalProblems([...chain, holder], sources)).toEqual([]);

      const waivers = callerPaths.map((path) => ({ path, reason: "rewritten by the same commit" }));
      expect(symbolRemovalProblems([task("T1", ["src/defining.ts"], removing(name, waivers))], sources)).toEqual([]);
    }));
  });

  it("never reaches a caller through a Task the holder does not depend on", () => {
    fc.assert(fc.property(scenario.filter(({ callerPaths }) => callerPaths.length > 0), ({ name, callerPaths, sources }) => {
      const roster = [task("T1", callerPaths, [], ["T2"]), task("T2", ["src/defining.ts"], removing(name))];
      expect(symbolRemovalProblems(roster, sources)).toEqual([
        expect.objectContaining({ kind: "references-out-of-scope", taskId: "T2", references: callerPaths }),
      ]);
    }));
  });

  it("judges each Task alike in any roster order", () => {
    fc.assert(fc.property(scenario, fc.integer({ min: 0, max: 2 }), ({ name, callerPaths, sources }, split) => {
      const roster = [
        task("T1", callerPaths.slice(0, split)),
        task("T2", ["src/defining.ts"], removing(name), ["T1"]),
        task("T3", ["src/defining.ts"], removing(name)),
      ];
      const byTask = (problems: readonly { taskId: string }[]) => [...problems].sort((a, b) => a.taskId.localeCompare(b.taskId));
      expect(byTask(symbolRemovalProblems([...roster].reverse(), sources))).toEqual(byTask(symbolRemovalProblems(roster, sources)));
    }));
  });
});
