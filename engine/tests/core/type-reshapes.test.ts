/** A reshaped type or function travels with the files that depend on it (loom#375, loom#530, ADR-0168). */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { removalSources } from "../../src/core/removals";
import {
  parseReshapes,
  renderReshapeProblem,
  reshapeProblems,
  type Reshape,
  type ReshapeTaskView,
  type ShapeChange,
  type TypeReshape,
} from "../../src/core/type-reshapes";
import { functionReshape } from "../fixtures/function-reshape";

const KIND = "src/main/RoundKind.java";
const TYPES = "src/types.ts";

const reshape = (type: string, path: string, change: ShapeChange, waived: readonly string[] = []): TypeReshape =>
  ({ type, path, change, waivers: waived.map((waivedPath) => ({ path: waivedPath, reason: "it has a default arm" })) });

const calling = (name: string, path: string, waived: readonly string[] = []): Reshape =>
  functionReshape(name, path, waived.map((waivedPath) => ({ path: waivedPath, reason: "it only names it in a comment" })));

const holding = (reshapes: readonly Reshape[], over: Partial<ReshapeTaskView> = {}): ReshapeTaskView =>
  ({ id: "T2", wave: 2, fileList: reshapes.map(({ path }) => path), deletedFiles: [], reshapes, ...over });

const problems = (roster: readonly ReshapeTaskView[], files: Readonly<Record<string, string>>) =>
  reshapeProblems(roster, removalSources({ kind: "every-text-file" }, new Map(Object.entries(files))));

/** The files one reshape leaves broken when its Task owns only the defining file. */
const brokenBy = (declared: Reshape, files: Readonly<Record<string, string>>): readonly string[] =>
  problems([holding([declared])], files).flatMap((problem) => (problem.kind === "references-out-of-scope" ? problem.references : []));
const broken = (change: ShapeChange, type: string, path: string, files: Readonly<Record<string, string>>): readonly string[] =>
  brokenBy(reshape(type, path, change), files);

describe("what depends on a type's shape", () => {
  it.each([
    ["switch (kind) { }"], ["return match(kind)"], ["when (kind) { }"], ["case PING -> 1"], ["kind instanceof Ping"],
    ["{} satisfies Table"], ["assertNever(kind)"], ["Record<string, number>"], ["{ [K in Kinds]: string }"], ["{[ $k  in keyof T]: 1}"],
  ])("a new case: a file that spells the type and covers cases with %s", (construct) => {
    expect(broken("case", "RoundKind", KIND, {
      [KIND]: "enum RoundKind {}",
      "src/main/A.java": `RoundKind kind; ${construct}`,
      "src/main/PassesItOn.java": "RoundKind kind; send(kind); int rematch, $case; for (k in kinds) a[kin]; b[k inside];",
      "src/main/Other.java": `Kind kind; ${construct}`,
    })).toEqual(["src/main/A.java"]);
  });

  it.each([
    ["new Round(1)"], ["new Round<>(1)"], ["new Round<String> (1)"], ["case Round(var id) -> id"], ["map(Round::new)"], ["class Late extends Round {}"],
    ["map(::Round)"], ["map(:: Round)"], ["Round[String](1)"], ["Round [A, B] (1)"], ["class Late extends Outer.Round {}"], ["class Late extends a.b . Round<X> {}"],
  ])("a new component, on the JVM: %s", (use) => {
    expect(broken("construction", "Round", "src/Round.java", {
      "src/Round.java": "record Round(int id) {}",
      "src/A.java": use,
      "src/Reads.java": "Round round; round.id(); List<Round> rounds; Round::id; new RoundTrip(); extends Rounds; ::Rounds; extends Round.Inner {} class B extends Round . Inner {} Round[] all; f(::other)",
    })).toEqual(["src/A.java"]);
  });

  it("a new required field outside the JVM: every file that spells the type, for a literal builds it unnamed", () => {
    expect(broken("construction", "Round", TYPES, {
      [TYPES]: "export type Round = { id: number };",
      "src/a.ts": "const round: Round = { id: 1 };",
      "src/b.ts": "const rounds = 1;",
      "docs/a.md": "A Round has an id.",
    })).toEqual(["src/a.ts"]);
  });

  it("a new required member: every file that spells the type, for a lambda implements it unnamed", () => {
    expect(broken("implementation", "TickRunner", "src/TickRunner.java", {
      "src/TickRunner.java": "interface TickRunner { void tick(); }",
      "test/LoopTest.java": "TickRunner runner = () -> {};",
      "test/Loop.kt": "class Loop : TickRunner",
      "src/Unrelated.java": "class Unrelated {}",
    })).toEqual(["test/Loop.kt", "test/LoopTest.java"]);
  });

  it("reads a `$` in the name as itself", () => {
    expect(broken("construction", "Round$1", "src/Round.java", {
      "src/Round.java": "class Round$1 {}", "src/A.java": "new Round$1()", "src/B.java": "new Round()",
    })).toEqual(["src/A.java"]);
  });

  it("is no file that describes a run", () => {
    expect(broken("implementation", "Plan", TYPES, {
      [TYPES]: "interface Plan {}", ".claude/state/copy.ts": "const plan: Plan;",
    })).toEqual([]);
  });
});

describe("what depends on a function", () => {
  it.each([
    ["chargeCard(order)"], ["orders.map(chargeCard)"], ["import { chargeCard } from './charge'"], ["// chargeCard retries"],
  ])("a file of its family, tests included, that spells it: %s", (use) => {
    expect(brokenBy(calling("chargeCard", "src/charge.ts"), {
      "src/charge.ts": "export function chargeCard() {}",
      "src/order.ts": use,
      "test/helpers/orders.tsx": use,
      "src/other.ts": "chargeCards(); rechargeCard(); charge.card();",
      "src/Charge.java": use,
      "docs/charge.md": use,
    })).toEqual(["src/order.ts", "test/helpers/orders.tsx"]);
  });

  it.each([["Review.new"], ["Review::new"]])("%s: one that spells both the owner and the name", (name) => {
    expect(brokenBy(calling(name, "lua/review.lua"), {
      "lua/review.lua": "local M = {} function M.new(deps) end return M",
      "tests/helper.lua": "local Review = require('review') return Review.new()",
      "lua/apart.lua": "Review.open(Session.new())",
      "lua/owner.lua": "Review.open()",
      "lua/name.lua": "Session.new()",
      "lua/alias.lua": "local R = require('review') R.new()",
    })).toEqual(["lua/apart.lua", "tests/helper.lua"]);
  });

  it("on the JVM: a caller, and a test in another JVM language that only imports it, but no file of another family", () => {
    expect(brokenBy(calling("Charge.card", "src/main/Charge.java"), {
      "src/main/Charge.java": "final class Charge { static void card(Order order) {} }",
      "src/main/Orders.java": "Charge.card(order);",
      "src/test/OrdersTest.kt": "import shop.Charge.card",
      "web/charge.ts": "Charge.card(order);",
    })).toEqual(["src/main/Orders.java", "src/test/OrdersTest.kt"]);
  });
});

describe("an owner no file of the family spells", () => {
  const LUA = "lua/review.lua";
  const judged = (name: string, files: Readonly<Record<string, string>>, defining = "function M.new(deps) end") =>
    problems([holding([calling(name, LUA)])], { [LUA]: defining, ...files });

  it("is refused when other files of it spell the bare name, and they alone are named", () => {
    const files = { "lua/b.lua": "Review.new()", "lua/a.lua": "R.new()", "lua/other.lua": "Review.open()", "src/a.ts": "Reveiw.new()" };
    const [problem, ...rest] = judged("Reveiw.new", files);
    expect(rest).toEqual([]);
    expect(problem).toMatchObject({ kind: "owner-not-spelled", taskId: "T2", bareNameIn: ["lua/a.lua", "lua/b.lua"] });
    expect(problem === undefined ? "" : renderReshapeProblem(problem)).toBe(
      "Task T2 changes how to call 'Reveiw.new' in 'lua/review.lua', but no file of its language spells the owner 'Reveiw', while these spell 'new': " +
        "lua/a.lua, lua/b.lua. Correct the owner, or, when callers bind it to another name, declare the bare name 'new'",
    );
  });

  it("is the one problem said of the entry, whatever it waives", () => {
    expect(problems([holding([calling("Reveiw.new", LUA, ["lua/a.lua"])])], { [LUA]: "function M.new() end", "lua/a.lua": "R.new()" }))
      .toMatchObject([{ kind: "owner-not-spelled" }]);
  });

  it.each([[5, "f5.lua. Correct"], [7, "f5.lua and 2 more. Correct"]])("names five files at most: of %i", (count, end) => {
    const files = Object.fromEntries(Array.from({ length: count }, (_, index) => [`f${index + 1}.lua`, "R.new()"]));
    expect(judged("Reveiw.new", files).map(renderReshapeProblem)).toEqual([expect.stringContaining(`: f1.lua, f2.lua, f3.lua, f4.lua, ${end}`)]);
  });

  it("is no problem when the defining file spells it, another file does, or none spells the bare name", () => {
    expect(judged("Review.new", { "lua/a.lua": "R.new()" }, "local Review = {} function Review.new() end")).toEqual([]);
    expect(judged("Review.new", { "lua/a.lua": "R.new()", "lua/b.lua": "Review.open()" })).toEqual([]);
    expect(judged("Review.new", { "lua/a.lua": "R.open()" })).toEqual([]);
  });

  it("is never said of a name declared bare, whose callers are asked for", () => {
    expect(judged("new", { "lua/a.lua": "R.new()" })).toMatchObject([{ kind: "references-out-of-scope", references: ["lua/a.lua"] }]);
  });
});

describe("who answers a reshape", () => {
  it("of a function: the Task's own file_list, its Wave's deletions or a waiver, and no earlier Task's file_list", () => {
    const files = { "src/charge.ts": "export function chargeCard() {}", "a.ts": "chargeCard()", "b.ts": "chargeCard()", "c.ts": "// chargeCard" };
    const holder = holding([calling("chargeCard", "src/charge.ts", ["c.ts"])], { fileList: ["src/charge.ts", "a.ts"] });
    const other = (wave: number, deletedFiles: readonly string[]): ReshapeTaskView => ({ id: "T9", wave, fileList: ["b.ts"], deletedFiles, reshapes: [] });
    expect(problems([holder, other(2, ["b.ts"])], files)).toEqual([]);
    expect(problems([holder, other(3, ["b.ts"])], files)).toMatchObject([{ kind: "references-out-of-scope", taskId: "T2", wave: 2, references: ["b.ts"] }]);
    expect(problems([other(1, []), holder], files)).toMatchObject([{ kind: "references-out-of-scope", references: ["b.ts"] }]);
  });

  const files = { [KIND]: "enum RoundKind {}", "src/main/A.java": "switch (RoundKind.PING) {}", "src/main/B.java": "switch (RoundKind.PING) {}" };
  const both = ["src/main/A.java", "src/main/B.java"];

  it("the Task's own file_list, or a waiver", () => {
    expect(problems([holding([reshape("RoundKind", KIND, "case")], { fileList: [KIND, ...both] })], files)).toEqual([]);
    expect(problems([holding([reshape("RoundKind", KIND, "case", ["src/main/B.java"])], { fileList: [KIND, "src/main/A.java"] })], files)).toEqual([]);
  });

  it("a file deleted by the Task's Wave, not by a later one", () => {
    const holder = holding([reshape("RoundKind", KIND, "case")], { fileList: [KIND, "src/main/A.java"] });
    const deleting = (wave: number): ReshapeTaskView => ({ id: "T9", wave, fileList: ["src/main/B.java"], deletedFiles: ["src/main/B.java"], reshapes: [] });
    expect(problems([holder, deleting(1)], files)).toEqual([]);
    expect(problems([holder, deleting(2)], files)).toEqual([]);
    expect(problems([holder, deleting(3)], files)).toMatchObject([{ kind: "references-out-of-scope", taskId: "T2", wave: 2, references: ["src/main/B.java"] }]);
  });

  it("no other Task's file_list: an earlier one cannot fit a shape that does not exist yet", () => {
    const earlier: ReshapeTaskView = { id: "T1", wave: 1, fileList: both, deletedFiles: [], reshapes: [] };
    expect(problems([earlier, holding([reshape("RoundKind", KIND, "case")])], files)).toMatchObject([{ references: both }]);
  });

  it("each reshape of each Task for itself, in roster order, then declared order", () => {
    const spelling = { "src/Tick.java": "interface Tick {}", "src/T.java": "Tick tick;" };
    const first = holding([reshape("RoundKind", KIND, "case"), reshape("Tick", "src/Tick.java", "implementation")], { id: "T1", wave: 1, fileList: [KIND, "src/Tick.java", both[1]!] });
    const second = holding([reshape("RoundKind", KIND, "case")], { fileList: [KIND, both[0]!] });
    expect(problems([first, second], { ...files, ...spelling })).toMatchObject([
      { taskId: "T1", wave: 1, reshape: { type: "RoundKind" }, references: [both[0]] },
      { taskId: "T1", wave: 1, reshape: { type: "Tick" }, references: ["src/T.java"] },
      { taskId: "T2", wave: 2, reshape: { type: "RoundKind" }, references: [both[1]] },
    ]);
  });

  it("property: owning, deleting or waiving every named file leaves no problem, and leaving any one out names exactly it", () => {
    const names = fc.uniqueArray(fc.stringMatching(/^[A-Z][a-z]{1,6}$/), { minLength: 1, maxLength: 6 });
    const answered = names.chain((all) => fc.tuple(fc.constant(all), fc.array(fc.constantFrom("own", "delete", "waive"), { minLength: all.length, maxLength: all.length }), fc.nat({ max: all.length - 1 })));
    fc.assert(fc.property(answered, ([all, answers, left]) => {
      const paths = all.map((name) => `test/${name}.java`);
      const by = (answer: string, except: number | null): readonly string[] => paths.filter((_, index) => answers[index] === answer && index !== except);
      const judged = (except: number | null) => problems([
        holding([reshape("Runner", "src/Runner.java", "implementation", by("waive", except))], { fileList: ["src/Runner.java", ...by("own", except)], deletedFiles: by("delete", except) }),
      ], { "src/Runner.java": "interface Runner {}", ...Object.fromEntries(paths.map((path) => [path, "Runner runner;"])) });
      expect(judged(null)).toEqual([]);
      expect(judged(left)).toMatchObject([{ kind: "references-out-of-scope", references: [paths[left]] }]);
    }));
  });
});

describe("a declaration that does not hold", () => {
  const said = (roster: readonly ReshapeTaskView[], files: Readonly<Record<string, string>>) => problems(roster, files).map(renderReshapeProblem);

  it("names a type its file does not define, or a file that is not there", () => {
    expect(said([holding([reshape("RoundKind", KIND, "case")])], {})).toEqual([
      expect.stringMatching(/^Task T2 adds a case to 'RoundKind' in 'src\/main\/RoundKind\.java', but .* does not exist; .*or drop the entry for a type this Task creates$/u),
    ]);
    expect(said([holding([reshape("RoundKinds", KIND, "case")])], { [KIND]: "enum RoundKind {}" })).toEqual([
      expect.stringMatching(/does not spell 'RoundKinds'; name the type as other files spell it/u),
    ]);
  });

  it("reshapes a type in a file the same Task deletes", () => {
    expect(said([holding([reshape("RoundKind", KIND, "case")], { deletedFiles: [KIND] })], { [KIND]: "enum RoundKind {}" })).toEqual([
      "Task T2 adds a case to 'RoundKind' in 'src/main/RoundKind.java', but deletes 'src/main/RoundKind.java' too; drop one, or, for a type that moves, declare the deletion alone",
    ]);
  });

  it("waives a file that does not depend on the change, or one already answered", () => {
    const files = { [KIND]: "enum RoundKind {}", "src/main/A.java": "RoundKind kind;", "src/main/B.java": "switch (RoundKind.PING) {}" };
    expect(said([holding([reshape("RoundKind", KIND, "case", ["src/main/A.java", "src/main/B.java"])], { fileList: [KIND, "src/main/B.java"] })], files)).toEqual([
      "Task T2 waives 'src/main/A.java' for 'RoundKind', but 'src/main/A.java' does not depend on that change of 'RoundKind' (or does not exist); remove the waiver",
      "Task T2 waives 'src/main/B.java' for 'RoundKind', but 'src/main/B.java' is already in T2's scope; remove the waiver",
    ]);
  });

  it.each<[ShapeChange, string, string]>([
    ["case", "adds a case to", "may have to cover the new case"],
    ["construction", "changes how to construct", "may construct it the old way"],
    ["implementation", "adds a required member to", "may implement it without the new member"],
  ])("names every file a %s change leaves out, and both remedies", (change, does, depends) => {
    const [message] = said([holding([reshape("Round", TYPES, change)])], { [TYPES]: "type Round = {}", "b.ts": "switch(x as Round){}", "a.ts": "switch(x as Round){}" });
    expect(message).toContain(`Task T2 ${does} 'Round' in 'src/types.ts'`);
    expect(message).toContain(`a Task of Wave 2 or earlier, ${depends}: a.ts, b.ts. Add each to T2's file_list`);
    expect(message).toContain("(a Task it depends on cannot fit a shape that does not exist yet)");
    expect(message).toContain(`waive it in that reshaped_types entry's waivers`);
  });

  it("says function of a function, in every problem", () => {
    const declared = calling("Charge.card", "src/charge.ts", ["gone.ts", "held.ts"]);
    const does = "Task T2 changes how to call 'Charge.card' in 'src/charge.ts'";
    expect(said([holding([declared])], {})).toEqual([
      `${does}, but 'src/charge.ts' does not exist; reshaped_types names a function the repository already holds, so name the file that defines it, or drop the entry for a function this Task creates`,
    ]);
    expect(said([holding([declared], { deletedFiles: ["src/charge.ts"] })], { "src/charge.ts": "card" })).toEqual([
      `${does}, but deletes 'src/charge.ts' too; drop one, or, for a function that moves, declare the deletion alone`,
    ]);
    expect(said([holding([declared])], { "src/charge.ts": "class Charge { cards() {} }" })).toEqual([
      `${does}, but 'src/charge.ts' does not spell 'card'; name the function as other files spell it and the file that defines it`,
    ]);
    expect(said([holding([declared], { fileList: ["src/charge.ts", "held.ts"] })], {
      "src/charge.ts": "export const card = 1", "held.ts": "Charge.card()", "a.ts": "Charge.card()",
    })).toEqual([
      `${does}, and these files, in neither T2's file_list nor the deleted_files of a Task of Wave 2 or earlier, may call it the old way: a.ts. ` +
        "Add each to T2's file_list (a Task it depends on cannot fit a signature that does not exist yet), or, for a file the change cannot break, " +
        "waive it in that reshaped_types entry's waivers as {\"path\":\"<file>\",\"reason\":\"<why it still compiles and stays correct>\"}",
      "Task T2 waives 'gone.ts' for 'Charge.card', but 'gone.ts' does not depend on that change of 'Charge.card' (or does not exist); remove the waiver",
      "Task T2 waives 'held.ts' for 'Charge.card', but 'held.ts' is already in T2's scope; remove the waiver",
    ]);
  });
});

describe("parseReshapes", () => {
  const entry = { type: "RoundKind", path: KIND, change: "case", waivers: [] };
  const parse = (raw: unknown) => parseReshapes(raw, "Task T2", [KIND]);

  it("reads a declaration, and one type changed in two ways", () => {
    const waivers = [{ path: "src/main/A.java", reason: "it has a default arm" }];
    expect(parse([{ ...entry, waivers }, { ...entry, change: "implementation" }])).toEqual({ ok: true, value: [{ ...entry, waivers }, { ...entry, change: "implementation" }] });
    expect(parse([])).toEqual({ ok: true, value: [] });
  });

  it.each<[string, unknown, string]>([
    ["omitted", undefined, "Task T2: missing required 'reshaped_types' (use [] when the Task changes no existing type's shape and breaks no existing function's callers)"],
    ["no list", {}, "Task T2: 'reshaped_types' must be an array of {type, path, change, waivers} or {function, path, waivers}"],
    ["no object", ["RoundKind"], "Task T2: reshaped_types[0] must be an object {type, path, change, waivers} or {function, path, waivers}, got \"RoundKind\""],
    ["another key", [{ ...entry, symbol: "x" }], "Task T2: reshaped_types[0] carries exactly type, path, change and waivers; found 'symbol'"],
    ["no identifier", [{ ...entry, type: "Round Kind" }], "Task T2: reshaped_types[0].type must be one identifier (the type's name as other files spell it), got \"Round Kind\""],
    ["another change", [{ ...entry, change: "rename" }], "Task T2: reshaped_types[0].change must be one of case, construction, implementation, got \"rename\""],
    ["another Task's file", [{ ...entry, path: "src/B.java" }], "Task T2: reshaped_types[0].path 'src/B.java' is not in this Task's file_list; a Task reshapes a type only in a file it declares"],
    ["no waivers", [{ type: "RoundKind", path: KIND, change: "case" }], "Task T2: reshaped_types[0].waivers must be an array of {path, reason} (use [] when no reference is waived)"],
    ["its own file waived", [{ ...entry, waivers: [{ path: KIND, reason: "r" }] }], `Task T2: reshaped_types[0].waivers[0].path '${KIND}' is the file that defines the type; it is in the Task's own file_list, so remove the waiver`],
    ["a repeat", [entry, entry], `Task T2: reshaped_types repeats the case change of 'RoundKind' in '${KIND}'`],
  ])("refuses %s", (_what, raw, error) => {
    expect(parse(raw)).toEqual({ ok: false, errors: [error] });
  });

  it("names every defect of one entry, a path that is none among them", () => {
    const parsed = parse([{ type: 7, path: "../x", change: null, waivers: null }]);
    expect(parsed.ok ? [] : parsed.errors).toEqual([
      expect.stringContaining(".type"), expect.stringContaining(".path"), expect.stringContaining(".change"), expect.stringContaining(".waivers"),
    ]);
  });
});

describe("parseReshapes: a function", () => {
  const PATH = "src/charge.ts";
  const entry = { function: "chargeCard", path: PATH, waivers: [] };
  const parse = (raw: unknown) => parseReshapes(raw, "Task T2", [PATH]);

  it.each([["chargeCard"], ["Review.new"], ["Dir::glob"], ["$q._run"]])("reads %s as declared", (name) => {
    const waivers = [{ path: "src/a.ts", reason: "only a comment names it" }];
    expect(parse([{ ...entry, function: name, waivers }])).toEqual({ ok: true, value: [{ function: name, path: PATH, waivers }] });
  });

  it("reads it beside a type of the same name, and one name under two owners", () => {
    const both = [{ type: "chargeCard", path: PATH, change: "construction", waivers: [] }, entry, { ...entry, function: "A.run" }, { ...entry, function: "B.run" }, { ...entry, function: "Arun" }];
    expect(parse(both)).toEqual({ ok: true, value: both });
  });

  it.each([[7], [""], ["charge card"], ["a.b.c"], ["a::b.c"], [".new"], ["Review."], ["Review:new"], ["Review:::new"], ["new Review"], ["chargeCard()"]])(
    "refuses the name %j", (name) => {
      expect(parse([{ ...entry, function: name }])).toEqual({
        ok: false,
        errors: [`Task T2: reshaped_types[0].function must be the function's name as callers spell it, one identifier or an owner and a name joined by '.' or '::', got ${JSON.stringify(name)}`],
      });
    });

  it.each<[string, unknown, string]>([
    ["a type's change", [{ ...entry, change: "construction" }], "Task T2: reshaped_types[0] carries exactly function, path and waivers; found 'change'"],
    ["a type too", [{ ...entry, type: "Charge" }], "Task T2: reshaped_types[0] carries exactly function, path and waivers; found 'type'"],
    ["another Task's file", [{ ...entry, path: "src/b.ts" }], "Task T2: reshaped_types[0].path 'src/b.ts' is not in this Task's file_list; a Task reshapes a function only in a file it declares"],
    ["no waivers", [{ function: "chargeCard", path: PATH }], "Task T2: reshaped_types[0].waivers must be an array of {path, reason} (use [] when no reference is waived)"],
    ["its own file waived", [{ ...entry, waivers: [{ path: PATH, reason: "r" }] }], `Task T2: reshaped_types[0].waivers[0].path '${PATH}' is the file that defines the function; it is in the Task's own file_list, so remove the waiver`],
    ["a repeat", [entry, entry], `Task T2: reshaped_types repeats the call change of 'chargeCard' in '${PATH}'`],
    ["a repeat in the other spelling", [{ ...entry, function: "Dir.glob" }, { ...entry, function: "Dir::glob" }], `Task T2: reshaped_types repeats the call change of 'Dir::glob' in '${PATH}'`],
  ])("refuses %s", (_what, raw, error) => {
    expect(parse(raw)).toEqual({ ok: false, errors: [error] });
  });

  it("names every defect of one entry, a path that is none among them", () => {
    const parsed = parse([{ function: null, path: "../x", waivers: null }]);
    expect(parsed.ok ? [] : parsed.errors).toEqual([
      expect.stringContaining(".function"), expect.stringContaining(".path must be canonical and must not contain traversal segments"), expect.stringContaining(".waivers"),
    ]);
  });

  it("makes the only function names there are, and no entry that is a type and a function at once", () => {
    const declared = calling("Review.new", PATH);
    const type = reshape("Review", PATH, "case");
    // @ts-expect-error -- a string becomes a function's name only in the parser
    const unparsed: Reshape = { function: "a b", path: PATH, waivers: [] };
    // @ts-expect-error -- one entry reshapes a type or a function
    const mixed: Reshape = { ...type, function: declared.function };
    expect([unparsed, mixed]).toHaveLength(2);
    expect([declared, type].map((entry) => Object.keys(entry))).toEqual([["function", "path", "waivers"], ["type", "path", "change", "waivers"]]);
  });

  it("reads one function in two files as two", () => {
    const two = [entry, { ...entry, path: "src/b.ts" }];
    expect(parseReshapes(two, "Task T2", [PATH, "src/b.ts"])).toEqual({ ok: true, value: two });
  });
});
