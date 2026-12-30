import { describe, expect, it } from "vitest";
import fc from "fast-check";
import {
  fileRemovals,
  isRemovalSource,
  parseRemovedSymbols,
  readScopeCovers,
  readScopeWith,
  referenceFamilyOf,
  removalProblems,
  removalQuestion,
  removalReadScope,
  removalSources,
  renderRemovalProblem,
  spellsSymbol,
  unreadRemovalImports,
  type NamedRemoval,
  type ReferenceWaiver,
  type Removal,
  type RemovalReadScope,
  type RemovalSources,
  type RemovalTaskView,
  type TaskProgress,
} from "../../src/core/removals";

const errorsOf = (parse: ReturnType<typeof parseRemovedSymbols>): readonly string[] => (parse.ok ? [] : parse.errors);

const removal = (symbol: string, path: string, waivers: readonly ReferenceWaiver[] = []): NamedRemoval =>
  ({ kind: "symbol", symbol, path, waivers });
const literal = (text: string, path: string, waivers: readonly ReferenceWaiver[] = []): NamedRemoval =>
  ({ kind: "literal", literal: text, path, waivers });
const deletion = (path: string): Removal => ({ kind: "file", path });

const task = (
  id: string,
  fileList: readonly string[],
  removals: readonly Removal[] = [],
  dependsOn: readonly string[] = [],
  wave = 1,
  progress: TaskProgress = "pending",
): RemovalTaskView => ({ id, wave, progress, dependsOn, fileList, removals });

/** Every text file read, as a roster with a Declared Deletion owes. */
const read = (texts: ReadonlyMap<string, string>): RemovalSources => removalSources({ kind: "every-text-file" }, texts);

/** alert-bridge Wave 10, T39: the catalogue rename that left every caller of the old names out of scope. */
const CATALOGUE = read(new Map([
  ["src/catalogue/ids.ts", "export type IncidentEventId = string & { readonly brand: unique symbol };\n"],
  ["src/catalogue/hysteresis.ts", "export function hysteresis(window: number): number { return window; }\n"],
  ["src/alerts/router.ts", "import { hysteresis } from '../catalogue/hysteresis';\nexport const route = () => hysteresis(3);\n"],
  ["src/alerts/router.test.ts", "import { hysteresis } from '../catalogue/hysteresis';\nit('h', () => hysteresis(1));\n"],
  ["src/alerts/feed.ts", "import type { IncidentEventId } from '../catalogue/ids';\nexport const feed: IncidentEventId[] = [];\n"],
  ["src/alerts/flags.ts", "export const hysteresisEnabled = true;\n"],
  ["docs/adr/ADR-0007-hysteresis.md", "We keep `hysteresis` until the stateless cutover.\n"],
]));

describe("parseRemovedSymbols", () => {
  const files = ["src/catalogue/hysteresis.ts", "src/alerts/router.ts"];

  it("reads each removal of a declared file, with its waivers", () => {
    const raw = [{ symbol: "hysteresis", path: "src/catalogue/hysteresis.ts", waivers: [{ path: "src/legacy/window.ts", reason: "its local hysteresis shadows the import" }] }];
    expect(parseRemovedSymbols(raw, "Task T39", files)).toEqual({ ok: true, value: [{ kind: "symbol", ...raw[0] }] });
    expect(parseRemovedSymbols([], "Task T39", files)).toEqual({ ok: true, value: [] });
  });

  it("reads a string-literal member that is not an identifier as a literal removal (loom#365)", () => {
    const raw = [{ literal: "output-read", path: "src/alerts/router.ts", waivers: [] }];
    expect(parseRemovedSymbols(raw, "Task T11", files)).toEqual({ ok: true, value: [{ kind: "literal", ...raw[0] }] });
  });

  it("refuses an omitted field, never reading it as none", () => {
    expect(errorsOf(parseRemovedSymbols(undefined, "Task T39", files))).toEqual([
      "Task T39: missing required 'removed_symbols' (use [] when the Task removes or renames no symbol)",
    ]);
  });

  it("names every defect of an entry", () => {
    expect(errorsOf(parseRemovedSymbols("hysteresis", "Task T39", files))).toEqual([
      "Task T39: 'removed_symbols' must be an array of {symbol, path, waivers} or {literal, path, waivers}",
    ]);
    expect(errorsOf(parseRemovedSymbols([
      "hysteresis",
      { symbol: "hysteresis", path: "src/catalogue/hysteresis.ts" },
      { symbol: "hysteresis()", path: "src/other.ts", waivers: [] },
      { symbol: "hysteresis", path: "src/catalogue/hysteresis.ts", waivers: [], kind: "rename" },
      { symbol: "x", path: "src/alerts/router.ts", waivers: [{ path: "src/alerts/router.ts", reason: "self" }] },
      { symbol: "x", path: "src/catalogue/hysteresis.ts", waivers: [{ path: "src/a.ts", reason: " padded" }, { path: "src/b.ts", reason: "ok", extra: 1 }] },
    ], "Task T39", files))).toEqual([
      "Task T39: removed_symbols[0] must be an object {symbol, path, waivers} or {literal, path, waivers}, got \"hysteresis\"",
      "Task T39: removed_symbols[1].waivers must be an array of {path, reason} (use [] when no reference is waived)",
      "Task T39: removed_symbols[2].symbol must be one identifier (the name callers spell; for a rename, the old name), got \"hysteresis()\"",
      "Task T39: removed_symbols[2].path 'src/other.ts' is not in this Task's file_list; a Task removes a symbol only from a file it declares",
      "Task T39: removed_symbols[3] carries exactly symbol, path and waivers; found 'kind'",
      "Task T39: removed_symbols[4].waivers[0].path 'src/alerts/router.ts' is the file the symbol leaves; it is in the Task's own file_list, so remove the waiver",
      "Task T39: removed_symbols[5].waivers[0].reason must be a non-empty trimmed sentence saying why the change cannot break the file",
      "Task T39: removed_symbols[5].waivers[1] carries exactly path and reason; found 'extra'",
    ]);
  });

  it("names every defect of a literal entry: an identifier, an unquotable text, both shapes at once", () => {
    expect(errorsOf(parseRemovedSymbols([
      { literal: "pending", path: "src/alerts/router.ts", waivers: [] },
      { literal: "it's", path: "src/alerts/router.ts", waivers: [] },
      { literal: " padded", path: "src/alerts/router.ts", waivers: [] },
      { literal: "two\nlines", path: "src/alerts/router.ts", waivers: [] },
      { literal: "output-read", symbol: "outputRead", path: "src/alerts/router.ts", waivers: [] },
      { literal: "output-read", path: "src/other.ts", waivers: [{ path: "src/other.ts", reason: "self" }] },
    ], "Task T11", files))).toEqual([
      "Task T11: removed_symbols[0].literal 'pending' is an identifier, which a use may spell unquoted; declare it as {\"symbol\": \"pending\", ...}, which finds its quoted spellings too",
      "Task T11: removed_symbols[1].literal must be the string-literal member's text, trimmed, on one line, with no quote or backslash, got \"it's\"",
      "Task T11: removed_symbols[2].literal must be the string-literal member's text, trimmed, on one line, with no quote or backslash, got \" padded\"",
      "Task T11: removed_symbols[3].literal must be the string-literal member's text, trimmed, on one line, with no quote or backslash, got \"two\\nlines\"",
      "Task T11: removed_symbols[4] carries exactly literal, path and waivers; found 'symbol'",
      "Task T11: removed_symbols[5].path 'src/other.ts' is not in this Task's file_list; a Task removes a literal only from a file it declares",
      "Task T11: removed_symbols[5].waivers[0].path 'src/other.ts' is the file the literal leaves; it is in the Task's own file_list, so remove the waiver",
    ]);
  });

  it("refuses a pair twice and a waiver twice", () => {
    const twice = { symbol: "hysteresis", path: "src/catalogue/hysteresis.ts", waivers: [] };
    expect(errorsOf(parseRemovedSymbols([twice, twice], "Task T39", files))).toEqual([
      "Task T39: removed_symbols repeats 'hysteresis' in 'src/catalogue/hysteresis.ts'",
    ]);
    const waiver = { path: "src/legacy/window.ts", reason: "shadowed" };
    expect(errorsOf(parseRemovedSymbols([{ ...twice, waivers: [waiver, waiver] }], "Task T39", files))).toEqual([
      "Task T39: removed_symbols[0].waivers repeats 'src/legacy/window.ts'",
    ]);
    const member = { literal: "output-read", path: "src/alerts/router.ts", waivers: [] };
    expect(errorsOf(parseRemovedSymbols([member, member], "Task T11", files))).toEqual([
      "Task T11: removed_symbols repeats the string literal \"output-read\" in 'src/alerts/router.ts'",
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

describe("removalProblems — symbols", () => {
  it("refuses T39's shape: a rename whose callers are in no file_list (#346)", () => {
    const ids = removal("IncidentEventId", "src/catalogue/ids.ts");
    const helper = removal("hysteresis", "src/catalogue/hysteresis.ts");
    const problems = removalProblems([task("T39", ["src/catalogue/ids.ts", "src/catalogue/hysteresis.ts"], [ids, helper])], CATALOGUE);
    expect(problems).toEqual([
      { kind: "references-out-of-scope", taskId: "T39", wave: 1, removal: ids, references: ["src/alerts/feed.ts"] },
      { kind: "references-out-of-scope", taskId: "T39", wave: 1, removal: helper, references: ["src/alerts/router.test.ts", "src/alerts/router.ts"] },
    ]);
    expect(renderRemovalProblem(problems[1]!)).toBe(
      "Task T39 removes 'hysteresis' from 'src/catalogue/hysteresis.ts', but src/alerts/router.test.ts, src/alerts/router.ts " +
        "spell it and are in no file_list of T39 or a Task it depends on: the Task would leave those callers broken outside its " +
        "scope. Add each to T39's file_list (or to a Task T39 depends on), or, for a file the change cannot break, waive it in " +
        "that removed_symbols entry's waivers as {\"path\":\"<file>\",\"reason\":\"<why it stays correct>\"}",
    );
  });

  it("admits the removal once every caller is in the Task, or in a Task it depends on, transitively", () => {
    const removing = removal("hysteresis", "src/catalogue/hysteresis.ts");
    expect(removalProblems([task("T39", ["src/catalogue/hysteresis.ts", "src/alerts/router.ts", "src/alerts/router.test.ts"], [removing])], CATALOGUE)).toEqual([]);
    expect(removalProblems([
      task("T10", ["src/alerts/router.ts"]),
      task("T20", ["src/alerts/router.test.ts"], [], ["T10"]),
      task("T39", ["src/catalogue/hysteresis.ts"], [removing], ["T20"]),
    ], CATALOGUE)).toEqual([]);
  });

  it("never counts a sibling the Task does not depend on: its edit may land after the removal", () => {
    expect(removalProblems([
      task("T38", ["src/alerts/router.ts", "src/alerts/router.test.ts"]),
      task("T39", ["src/catalogue/hysteresis.ts"], [removal("hysteresis", "src/catalogue/hysteresis.ts")]),
    ], CATALOGUE)).toEqual([
      expect.objectContaining({ kind: "references-out-of-scope", references: ["src/alerts/router.test.ts", "src/alerts/router.ts"] }),
    ]);
  });

  it("counts a caller another Task deletes as in scope: it leaves with its removal", () => {
    expect(removalProblems([
      task("T38", ["src/alerts/router.ts", "src/alerts/router.test.ts"], fileRemovals(["src/alerts/router.ts", "src/alerts/router.test.ts"])),
      task("T39", ["src/catalogue/hysteresis.ts"], [removal("hysteresis", "src/catalogue/hysteresis.ts")]),
    ], CATALOGUE).filter(({ taskId }) => taskId === "T39")).toEqual([]);
  });

  it("reads a document, a longer identifier and another language as no reference", () => {
    const sources = read(new Map([...CATALOGUE.texts, ["src/Legacy.java", "class Legacy { int hysteresis; }"]]));
    const problems = removalProblems([task("T39", ["src/catalogue/hysteresis.ts", "src/alerts/router.ts", "src/alerts/router.test.ts"], [removal("hysteresis", "src/catalogue/hysteresis.ts")])], sources);
    expect(problems).toEqual([]);
  });

  it("answers a reference with a waiver, and refuses a waiver that answers nothing", () => {
    const waived = removal("hysteresis", "src/catalogue/hysteresis.ts", [
      { path: "src/alerts/router.ts", reason: "T39 rewrites the import in place" },
      { path: "src/alerts/router.test.ts", reason: "the test is deleted with the cutover" },
      { path: "src/alerts/flags.ts", reason: "only a longer name" },
      { path: "src/catalogue/hysteresis.test.ts", reason: "no such file" },
    ]);
    const problems = removalProblems([task("T39", ["src/catalogue/hysteresis.ts", "src/alerts/router.test.ts"], [waived])], CATALOGUE);
    expect(problems).toEqual([
      { kind: "waiver-moot", taskId: "T39", removal: waived, waived: "src/alerts/router.test.ts" },
      { kind: "waiver-not-referencing", taskId: "T39", removal: waived, waived: "src/alerts/flags.ts" },
      { kind: "waiver-not-referencing", taskId: "T39", removal: waived, waived: "src/catalogue/hysteresis.test.ts" },
    ]);
    expect(problems.map(renderRemovalProblem)).toEqual([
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
    expect(removalProblems([
      task("T10", ["src/alerts/router.ts"]),
      task("T20", ["src/alerts/router.test.ts"], [], ["T10"]),
      task("T39", ["src/catalogue/hysteresis.ts"], [waived], ["T20"]),
    ], CATALOGUE)).toEqual([
      { kind: "waiver-moot", taskId: "T39", removal: waived, waived: "src/alerts/router.ts" },
      { kind: "waiver-moot", taskId: "T39", removal: waived, waived: "src/alerts/router.test.ts" },
    ]);
  });

  it("refuses a declaration that names an absent file or a symbol its file does not spell", () => {
    const problems = removalProblems([task("T39", ["src/catalogue/gone.ts", "src/catalogue/ids.ts"], [
      removal("hysteresis", "src/catalogue/gone.ts"),
      removal("IncidentId", "src/catalogue/ids.ts"),
    ])], CATALOGUE);
    expect(problems.map(renderRemovalProblem)).toEqual([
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
    expect(removalProblems(roster, CATALOGUE)).toEqual([]);
  });
});

/** reclaw-enterprise Wave 4: T11 removed the `output-read` AgentFailure kind that T8's backend-fallback still matched. */
const FAILURES = read(new Map([
  ["src/core/agent-failure.ts", "export type AgentFailure = { kind: 'timeout' } | { kind: 'output-read' };\n"],
  ["src/orchestration/backend-fallback.ts", "switch (failure.kind) {\n  case \"output-read\": return retry();\n}\n"],
  ["src/orchestration/logger.ts", "log(`output-read failed`);\n"],
  ["src/orchestration/outputs.ts", "export const outputReader = readOutput;\n"],
]));

describe("removalProblems — string-literal members (loom#365)", () => {
  it("refuses a removed member another Task's file still matches, quoted any way", () => {
    const member = literal("output-read", "src/core/agent-failure.ts");
    const problems = removalProblems([
      task("T8", ["src/orchestration/backend-fallback.ts"]),
      task("T11", ["src/core/agent-failure.ts"], [member]),
    ], FAILURES);
    expect(problems).toEqual([{ kind: "references-out-of-scope", taskId: "T11", wave: 1, removal: member, references: ["src/orchestration/backend-fallback.ts"] }]);
    expect(renderRemovalProblem(problems[0]!)).toBe(
      "Task T11 removes the string literal \"output-read\" from 'src/core/agent-failure.ts', but src/orchestration/backend-fallback.ts " +
        "spells it and is in no file_list of T11 or a Task it depends on: the Task would leave that caller broken outside its scope. " +
        "Add each to T11's file_list (or to a Task T11 depends on), or, for a file the change cannot break, waive it in that " +
        "removed_symbols entry's waivers as {\"path\":\"<file>\",\"reason\":\"<why it stays correct>\"}",
    );
  });

  it("is answered by a dependency, and refuses a defining file that does not quote the member", () => {
    expect(removalProblems([
      task("T8", ["src/orchestration/backend-fallback.ts"]),
      task("T11", ["src/core/agent-failure.ts"], [literal("output-read", "src/core/agent-failure.ts")], ["T8"]),
    ], FAILURES)).toEqual([]);
    expect(removalProblems([task("T11", ["src/orchestration/outputs.ts"], [literal("output-read", "src/orchestration/outputs.ts")])], FAILURES)
      .map(renderRemovalProblem)).toEqual([
      "Task T11 removes the string literal \"output-read\" from 'src/orchestration/outputs.ts', but 'src/orchestration/outputs.ts' does " +
        "not spell the string literal \"output-read\"; name the literal's text as its uses quote it and the file that defines it",
    ]);
  });
});

/** The reclaw Wave 4 strip: T8 deletes the core module; a kept importer, a fixture and a doc name it. */
const STRIP = read(new Map([
  ["src/core/a.ts", "export const a = 1;\n"],
  ["src/core/a.test.ts", "import { a } from './a.js';\n"],
  ["src/infra/b.ts", "import { a } from '../core/a.js';\nexport const b = a;\n"],
  ["src/infra/c.ts", "import { b } from './b.js';\n"],
  ["docs/architecture.md", "The `src/core/a.ts` module holds the counter.\n"],
  [".claude/plans/2026-12-07-strip.md", "Delete src/core/a.ts and its test.\n"],
  [".claude/state/active_task_graph.json", "{\"file_list\":[\"src/core/a.ts\"]}\n"],
]));

describe("removalProblems — Declared Deletions (loom#365)", () => {
  it("refuses a deletion whose kept importer no Task owns: the reclaw shape", () => {
    const problems = removalProblems([
      task("T8", ["src/core/a.ts", "src/core/a.test.ts", "docs/architecture.md"], fileRemovals(["src/core/a.ts", "src/core/a.test.ts"]), [], 4),
    ], STRIP);
    expect(problems).toEqual([{ kind: "references-out-of-scope", taskId: "T8", wave: 4, removal: deletion("src/core/a.ts"), references: ["src/infra/b.ts"] }]);
    expect(renderRemovalProblem(problems[0]!)).toBe(
      "Task T8 deletes 'src/core/a.ts', but src/infra/b.ts references it and is in no file_list of T8 or a pending Task it depends on, " +
        "and deleted by no Task of Wave 4 or earlier: the Task would leave that file broken outside its scope. Add each to T8's " +
        "file_list (or to a pending Task T8 depends on), or, when it goes too, declare it deleted in the deleted_files of a Task of " +
        "Wave 4 or earlier that lists it",
    );
  });

  it("catches a document that names the deleted path", () => {
    expect(removalProblems([task("T8", ["src/core/a.ts", "src/core/a.test.ts", "src/infra/b.ts"], fileRemovals(["src/core/a.ts", "src/core/a.test.ts"]))], STRIP))
      .toEqual([{ kind: "references-out-of-scope", taskId: "T8", wave: 1, removal: deletion("src/core/a.ts"), references: ["docs/architecture.md"] }]);
  });

  it("admits a deletion set that travels together, and a referencer held by a dependency", () => {
    expect(removalProblems([
      task("T8", ["src/core/a.ts", "src/core/a.test.ts", "src/infra/b.ts", "src/infra/c.ts", "docs/architecture.md"],
        fileRemovals(["src/core/a.ts", "src/core/a.test.ts", "src/infra/b.ts", "src/infra/c.ts"])),
    ], STRIP)).toEqual([]);
    expect(removalProblems([
      task("T7", ["src/infra/b.ts", "docs/architecture.md"]),
      task("T8", ["src/core/a.ts", "src/core/a.test.ts"], fileRemovals(["src/core/a.ts", "src/core/a.test.ts"]), ["T7"]),
    ], STRIP)).toEqual([]);
  });

  it("never counts a referencer a later Wave deletes: it stays broken through every Wave between (T4/T9)", () => {
    const deletingA = (wave: number) =>
      task("T4", ["src/core/a.ts", "src/core/a.test.ts", "docs/architecture.md"], fileRemovals(["src/core/a.ts", "src/core/a.test.ts"]), [], wave);
    const deletingB = (wave: number) => task("T9", ["src/infra/b.ts", "src/infra/c.ts"], fileRemovals(["src/infra/b.ts", "src/infra/c.ts"]), [], wave);
    expect(removalProblems([deletingA(4), deletingB(9)], STRIP)).toEqual([
      { kind: "references-out-of-scope", taskId: "T4", wave: 4, removal: deletion("src/core/a.ts"), references: ["src/infra/b.ts"] },
    ]);
    // The same Wave integrates both at its gate; an earlier Wave's deletion is gone before T4 runs.
    expect(removalProblems([deletingA(4), deletingB(4)], STRIP)).toEqual([]);
    expect(removalProblems([deletingA(9), deletingB(4)], STRIP)).toEqual([]);
  });

  it("counts a referencer another Task of the Wave deletes as in scope, whatever their roster order", () => {
    expect(removalProblems([
      task("T8", ["src/core/a.ts", "src/core/a.test.ts", "docs/architecture.md"], fileRemovals(["src/core/a.ts", "src/core/a.test.ts"])),
      task("T9", ["src/infra/b.ts", "src/infra/c.ts"], fileRemovals(["src/infra/b.ts", "src/infra/c.ts"])),
    ], STRIP)).toEqual([]);
  });

  it("never reads an Orchestration Record or an engine-owned path as a reference", () => {
    expect(isRemovalSource({ kind: "every-text-file" }, ".claude/plans/2026-12-07-strip.md")).toBe(false);
    expect(isRemovalSource({ kind: "every-text-file" }, ".claude/specs/strip/spec.md")).toBe(false);
    expect(isRemovalSource({ kind: "every-text-file" }, ".claude/retros/wave-4.md")).toBe(false);
    expect(isRemovalSource({ kind: "every-text-file" }, ".claude/state/active_task_graph.json")).toBe(false);
    expect(isRemovalSource({ kind: "every-text-file" }, ".pi/state/active_task_graph.json")).toBe(false);
    expect(isRemovalSource({ kind: "every-text-file" }, "docs/architecture.md")).toBe(true);
    expect(isRemovalSource({ kind: "families", families: new Set(["ecmascript"]) }, "docs/architecture.md")).toBe(false);
    expect(isRemovalSource({ kind: "families", families: new Set(["ecmascript"]) }, "src/infra/b.ts")).toBe(true);
    expect(isRemovalSource({ kind: "families", families: new Set(["ecmascript"]) }, ".claude/plans/sample.ts")).toBe(false);
  });
});

describe("removalProblems — a dependency that ran (loom#373)", () => {
  const deleting = (dependsOn: readonly string[]) =>
    task("T8", ["src/core/a.ts", "src/core/a.test.ts"], fileRemovals(["src/core/a.ts", "src/core/a.test.ts"]), dependsOn, 6);

  it("never counts the file_list of a dependency that ran: its files are final", () => {
    const holding = (progress: TaskProgress) => task("T7", ["src/infra/b.ts", "docs/architecture.md"], [], [], 4, progress);
    expect(removalProblems([holding("pending"), deleting(["T7"])], STRIP)).toEqual([]);
    expect(removalProblems([holding("ran"), deleting(["T7"])], STRIP)).toEqual([
      { kind: "references-out-of-scope", taskId: "T8", wave: 6, removal: deletion("src/core/a.ts"), references: ["docs/architecture.md", "src/infra/b.ts"] },
    ]);
  });

  it("walks through a dependency that ran, so a pending Task beyond it still answers", () => {
    const roster = [
      task("T5", ["src/infra/b.ts"], [], [], 4),
      task("T6", ["docs/architecture.md"], [], ["T5"], 5, "ran"),
      deleting(["T6"]),
    ];
    expect(removalProblems(roster, STRIP)).toEqual([
      { kind: "references-out-of-scope", taskId: "T8", wave: 6, removal: deletion("src/core/a.ts"), references: ["docs/architecture.md"] },
    ]);
  });

  it("always counts the holder's own file_list, and a Wave's deletion, whatever their Tasks' progress", () => {
    const holder = task("T8", ["src/core/a.ts", "src/core/a.test.ts", "src/infra/b.ts", "docs/architecture.md"],
      fileRemovals(["src/core/a.ts", "src/core/a.test.ts"]), [], 6, "ran");
    expect(removalProblems([holder], STRIP)).toEqual([]);
    const deleted = ["src/infra/b.ts", "src/infra/c.ts", "docs/architecture.md"];
    const deleter = task("T4", deleted, fileRemovals(deleted), [], 4, "ran");
    expect(removalProblems([deleter, deleting([])], STRIP)).toEqual([]);
  });
});

describe("removalReadScope", () => {
  it("names the families of the defining files, and every text file once a file is removed", () => {
    expect(removalReadScope([task("T1", [], [removal("a", "src/a.ts"), removal("b", "src/b.tsx"), literal("c-d", "src/C.kt")])]))
      .toEqual({ kind: "families", families: new Set(["ecmascript", "jvm"]) });
    expect(removalReadScope([task("T1", [])])).toEqual({ kind: "families", families: new Set() });
    expect(removalReadScope([task("T1", [], [removal("a", "src/a.ts")]), task("T2", [], fileRemovals(["README.md"]))]))
      .toEqual({ kind: "every-text-file" });
  });

  it("widens by the families of further paths, and has nothing to add to every text file", () => {
    const ecmascript = { kind: "families", families: new Set(["ecmascript"] as const) } as const;
    expect(readScopeWith(ecmascript, ["src/B.java", "src/b.ts"])).toEqual({ kind: "families", families: new Set(["ecmascript", "jvm"]) });
    expect(readScopeWith({ kind: "every-text-file" }, ["src/B.java"])).toEqual({ kind: "every-text-file" });
  });

  it("covers a read with a narrower one, never the other way", () => {
    const every = { kind: "every-text-file" } as const;
    const ecmascript = { kind: "families", families: new Set(["ecmascript"] as const) } as const;
    const both = { kind: "families", families: new Set(["ecmascript", "jvm"] as const) } as const;
    expect(readScopeCovers(every, both)).toBe(true);
    expect(readScopeCovers(both, ecmascript)).toBe(true);
    expect(readScopeCovers(ecmascript, both)).toBe(false);
    expect(readScopeCovers(both, every)).toBe(false);
  });

});

describe("removalQuestion", () => {
  const scope: RemovalReadScope = { kind: "families", families: new Set(["ecmascript"]) };
  const PATHS = ["src/a.ts", "src/A.java", ".claude/state/a.ts"];

  it("needs the text of each file its scope names, and nothing when it names none", () => {
    const { need } = removalQuestion(scope);
    expect(need.kind === "files" && { reads: PATHS.filter(need.reads), presence: need.presence }).toEqual({ reads: ["src/a.ts"], presence: [] });
    expect(removalQuestion({ kind: "families", families: new Set() }).need).toEqual({ kind: "nothing" });
  });

  it("answers with its scope and the files in it, never one that only another rule needed", () => {
    const view = { files: PATHS, texts: new Map(PATHS.map((path) => [path, "a"])), present: new Set<string>() };
    const sources = removalQuestion(scope).answer(view);
    expect(sources).toEqual({ scope, texts: new Map([["src/a.ts", "a"]]), scanned: expect.any(Function) });
    expect(sources.scanned().map(({ path }) => path)).toEqual(["src/a.ts"]);
  });
});

describe("unreadRemovalImports", () => {
  const sources = read(new Map([
    ["tsconfig.json", "{ \"extends\": \"@tsconfig/base/tsconfig.json\" }\n"],
    ["src/gone.ts", "export const gone = 1;\n"],
    ["src/user.ts", "import { gone } from \"@app/gone\";\n"],
  ]));

  it("names the imports a config it could not read may resolve, for a deletion and never for a named removal", () => {
    expect(unreadRemovalImports([task("T1", ["src/gone.ts"], [deletion("src/gone.ts")])], sources)).toEqual([
      { reason: expect.stringContaining("@tsconfig/base/tsconfig.json"), path: "src/user.ts", specifier: "@app/gone" },
    ]);
    expect(unreadRemovalImports([task("T1", ["src/gone.ts"], [removal("gone", "src/gone.ts")])], sources)).toEqual([]);
  });

  it("scans one read of the repository once, whatever roster is judged against it", () => {
    const [first] = unreadRemovalImports([task("T1", ["src/gone.ts"], [deletion("src/gone.ts")])], sources);
    const [again] = unreadRemovalImports([task("T2", ["src/user.ts"], [deletion("src/user.ts")])], sources);
    expect(first).toBeDefined();
    expect(again).toBe(first);
  });
});

describe("removalProblems — properties", () => {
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
    const sources = read(new Map<string, string>([
      ["src/defining.ts", `export function ${name}(): void {}\n`],
      ...callerPaths.map((path) => [path, `import { ${name} } from "../defining";\n${name}();\n`] as const),
      ...bystanderPaths.map((path) => [path, path.endsWith(".md") ? `Mentions ${name} in prose.` : `const ${name}Later = 1;`] as const),
    ]));
    return { name, callerPaths: [...callerPaths].sort(), sources };
  });

  const removing = (name: string, waivers: readonly ReferenceWaiver[] = []) => [removal(name, "src/defining.ts", waivers)];

  it("reports exactly the constructed callers when none is in scope", () => {
    fc.assert(fc.property(scenario, ({ name, callerPaths, sources }) => {
      const problems = removalProblems([task("T1", ["src/defining.ts"], removing(name))], sources);
      expect(problems).toEqual(callerPaths.length === 0
        ? []
        : [{ kind: "references-out-of-scope", taskId: "T1", wave: 1, removal: removal(name, "src/defining.ts"), references: callerPaths }]);
    }));
  });

  it("is answered by the remedy it names: the callers in the Task, in a dependency chain, or waived", () => {
    fc.assert(fc.property(scenario, fc.integer({ min: 1, max: 4 }), ({ name, callerPaths, sources }, depth) => {
      expect(removalProblems([task("T1", ["src/defining.ts", ...callerPaths], removing(name))], sources)).toEqual([]);

      const chain = Array.from({ length: depth }, (_, index) =>
        task(`T${index + 1}`, index === 0 ? callerPaths : [], [], index === 0 ? [] : [`T${index}`]));
      const holder = task(`T${depth + 1}`, ["src/defining.ts"], removing(name), [`T${depth}`]);
      expect(removalProblems([...chain, holder], sources)).toEqual([]);

      const waivers = callerPaths.map((path) => ({ path, reason: "rewritten by the same commit" }));
      expect(removalProblems([task("T1", ["src/defining.ts"], removing(name, waivers))], sources)).toEqual([]);
    }));
  });

  it("never reaches a caller through a Task the holder does not depend on", () => {
    fc.assert(fc.property(scenario.filter(({ callerPaths }) => callerPaths.length > 0), ({ name, callerPaths, sources }) => {
      const roster = [task("T1", callerPaths, [], ["T2"]), task("T2", ["src/defining.ts"], removing(name))];
      expect(removalProblems(roster, sources)).toEqual([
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
      expect(byTask(removalProblems([...roster].reverse(), sources))).toEqual(byTask(removalProblems(roster, sources)));
    }));
  });

  /**
   * A deleted module and its referencers, each spelled one of the ways a kept
   * file names it, each placed in scope one of the three ways the rule
   * accepts. Unrelated files spell neither the path nor a resolving import.
   */
  const spellings = [
    (from: string) => `import { gone } from "${from}.js";\n`,
    (from: string) => `import type { Gone } from "${from}";\n`,
    (from: string) => `export * from "${from}.js";\n`,
    (from: string) => `const gone = await import("${from}.js");\n`,
    () => "See `src/core/gone.ts` for the old counter.\n",
  ] as const;
  const placements = ["holder", "dependency", "deleted"] as const;
  const deletionScenario = fc.record({
    referencers: fc.uniqueArray(
      fc.record({ name: fc.stringMatching(/^[a-z]{1,6}$/), spelling: fc.integer({ min: 0, max: spellings.length - 1 }), placement: fc.constantFrom(...placements) }),
      { minLength: 1, maxLength: 6, selector: ({ name }) => name },
    ),
    bystanders: fc.uniqueArray(fc.stringMatching(/^[a-z]{1,6}$/), { maxLength: 4 }),
  }).map(({ referencers, bystanders }) => {
    const placed = referencers.map(({ name, spelling, placement }) => ({ path: `src/kept/${name}.ts`, spelling, placement }));
    const sources = read(new Map<string, string>([
      ["src/core/gone.ts", "export const gone = 0;\n"],
      ...placed.map(({ path, spelling }) => [path, spellings[spelling]!("../core/gone")] as const),
      ...bystanders.map((name) => [`src/other/${name}.ts`, `import { kept } from "../core/kept.js";\n// gone is gone\n`] as const),
    ]));
    return { placed, sources };
  });

  /** The roster that holds each referencer where its placement says, minus the one at `dropped`. */
  const rosterFor = (placed: readonly { path: string; placement: (typeof placements)[number] }[], dropped: string | null) => {
    const held = (placement: (typeof placements)[number]) =>
      placed.filter((referencer) => referencer.placement === placement && referencer.path !== dropped).map(({ path }) => path);
    return [
      task("T1", held("dependency")),
      task("T2", held("deleted"), fileRemovals(held("deleted"))),
      task("T3", ["src/core/gone.ts", ...held("holder")], fileRemovals(["src/core/gone.ts"]), ["T1"]),
    ];
  };

  it("admits any roster in which every referencer is in scope", () => {
    fc.assert(fc.property(deletionScenario, ({ placed, sources }) => {
      expect(removalProblems(rosterFor(placed, null), sources)).toEqual([]);
    }));
  });

  it("names exactly the one referencer taken out of scope, and only it", () => {
    fc.assert(fc.property(deletionScenario, fc.nat(), ({ placed, sources }, pick) => {
      const dropped = placed[pick % placed.length]!.path;
      expect(removalProblems(rosterFor(placed, dropped), sources)).toEqual([
        { kind: "references-out-of-scope", taskId: "T3", wave: 1, removal: deletion("src/core/gone.ts"), references: [dropped] },
      ]);
    }));
  });

  it("answers a reference with a deletion of the holder's Wave or an earlier one, and never with a later Wave's", () => {
    const wave = fc.integer({ min: 1, max: 9 });
    fc.assert(fc.property(deletionScenario, wave, fc.array(wave, { minLength: 6, maxLength: 6 }), ({ placed, sources }, holderWave, waves) => {
      // Each referencer is deleted by a Task of its own, which the holder does not depend on, in a Wave of its own.
      const deleters = placed.map(({ path }, index) => task(`D${index}`, [path], fileRemovals([path]), [], waves[index]!));
      const holder = task("H", ["src/core/gone.ts"], fileRemovals(["src/core/gone.ts"]), [], holderWave);
      const later = placed.filter((_, index) => waves[index]! > holderWave).map(({ path }) => path).sort();
      const [first, ...rest] = later;
      expect(removalProblems([...deleters, holder], sources)).toEqual(first === undefined ? [] : [
        { kind: "references-out-of-scope", taskId: "H", wave: holderWave, removal: deletion("src/core/gone.ts"), references: [first, ...rest] },
      ]);
    }));
  });

  it("is answered by every pending dependency of the chain and by no dependency that ran, wherever it sits (loom#373)", () => {
    const progress = fc.constantFrom<TaskProgress>("pending", "ran");
    fc.assert(fc.property(deletionScenario, fc.array(progress, { minLength: 1, maxLength: 5 }), fc.array(fc.nat()), ({ placed, sources }, chain, links) => {
      // The holder depends on D0, D0 on D1, and so on; each referencer is held by one link of the chain.
      const holderOf = placed.map((_, index) => (links[index] ?? index) % chain.length);
      const dependencies = chain.map((linkProgress, link) => task(`D${link}`,
        placed.filter((_, index) => holderOf[index] === link).map(({ path }) => path),
        [], link + 1 < chain.length ? [`D${link + 1}`] : [], 1, linkProgress));
      const holder = task("H", ["src/core/gone.ts"], fileRemovals(["src/core/gone.ts"]), ["D0"], 2);
      const unanswered = placed.filter((_, index) => chain[holderOf[index]!] === "ran").map(({ path }) => path).sort();
      const [first, ...rest] = unanswered;
      expect(removalProblems([...dependencies, holder], sources)).toEqual(first === undefined ? [] : [
        { kind: "references-out-of-scope", taskId: "H", wave: 2, removal: deletion("src/core/gone.ts"), references: [first, ...rest] },
      ]);
    }));
  });
});
