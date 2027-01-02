/**
 * One decision of a Bash guard reads its command within one budget (ADR-0199): whatever it spells out, matches, places or
 * parses is charged before it is done, and a command that costs more is refused with a reason of its own.
 *
 * Everything here is asserted on the units spent, never on time.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { append } from "../../src/core/append";
import { guardStateFileDecision } from "../../src/core/guard-state-file";
import { decideSharedTreeGit, sharedTreeGitRefusal } from "../../src/core/shared-tree-git";
import { foldedPaths, isSpent, readingBudget, segmentGlobMatches, spellingWithin, wordViews, type ReadingBudget } from "../../src/core/shell-match-views";
import { everyWordPiece, wordPieces } from "../../src/core/shell-path-pieces";
import {
  decideSubagentAuthority,
  decideProtectedPathWrite,
  parseInheritedEnvironment,
  readAuthorityLine,
  renderSubagentAuthorityRefusal,
  type SubagentAuthorityContext,
} from "../../src/core/subagent-authority";
import { PROTECTED, PROTECTED_DIR_CONTEXT } from "../fixtures/authority-context";
import { LOCATIONS } from "../fixtures/guard-differential/verdicts";
import { READABLE_COMMAND, SPENDING_COMMAND } from "../fixtures/spending-command";

const PLENTY = 1_000_000_000;

/** What `read` spends. */
const spentBy = (read: (budget: ReadingBudget) => unknown): number => {
  const budget = { charactersLeft: PLENTY };
  read(budget);
  return PLENTY - budget.charactersLeft;
};

/** A filesystem whose scripts are these, and which counts what it is asked. */
const observing = (scripts: Readonly<Record<string, string>>) => {
  const asked: string[] = [];
  const read: string[] = [];
  const context: SubagentAuthorityContext = {
    ...PROTECTED_DIR_CONTEXT,
    filesystem: {
      canonicalize: (path) => { asked.push(path); return path; },
      readScript: (path) => {
        read.push(path);
        const text = scripts[path];
        return text === undefined ? { kind: "unreadable", reason: "no such file" } : { kind: "text", text };
      },
    },
  };
  return { asked, read, context };
};

const withInherited = (variables: Readonly<Record<string, string>>): SubagentAuthorityContext =>
  ({ ...PROTECTED_DIR_CONTEXT, environment: parseInheritedEnvironment(variables) });

const decision = (command: string, budget: ReadingBudget, context: SubagentAuthorityContext = PROTECTED_DIR_CONTEXT) =>
  readAuthorityLine(command, context, budget).decision();

const READERS: readonly (readonly [string, (command: string, budget: ReadingBudget) => unknown, unknown, unknown])[] = [
  ["the authority guard", (command, budget) => decision(command, budget).kind, "allow", "refuse"],
  ["the State File guard", (command, budget) => guardStateFileDecision(command, LOCATIONS, budget).kind, "allow", "block"],
  ["the Git invocations", (command, budget) => readAuthorityLine(command, PROTECTED_DIR_CONTEXT, budget).gitInvocations().map((found) => found.kind), [], ["unread-line"]],
  ["the verify invocations", (command, budget) => readAuthorityLine(command, PROTECTED_DIR_CONTEXT, budget).verifyInvocations().map((found) => found.kind), [], ["unresolved"]],
];

describe.each(READERS)("%s", (_reader, read, readable, refused) => {
  it("reads a command on exactly what it costs, and refuses it on one unit less", () => {
    const cost = spentBy((budget) => read(READABLE_COMMAND, budget));
    expect(read(READABLE_COMMAND, { charactersLeft: cost })).toEqual(readable);
    expect(read(READABLE_COMMAND, { charactersLeft: cost - 1 })).toEqual(refused);
  });

  it("refuses one small command that costs more than a whole budget", () => {
    expect(SPENDING_COMMAND.length).toBeLessThan(3_000);
    const budget = readingBudget();
    expect(read(SPENDING_COMMAND, budget)).toEqual(refused);
    expect(isSpent(budget)).toBe(true);
  });

  it("stops where its budget ends: ten such commands on one line cost little more than one", () => {
    const spentOver = (count: number): number => {
      const budget = { charactersLeft: 1_000_000 };
      read(Array.from({ length: count }, () => SPENDING_COMMAND).join("; "), budget);
      return 1_000_000 - budget.charactersLeft;
    };
    expect(spentOver(1)).toBeGreaterThan(1_000_000);
    expect(spentOver(10)).toBeLessThan(2_000_000);
  });
});

describe("a spent budget refuses wherever it runs out", () => {
  const word = SPENDING_COMMAND.slice("cd ".length);

  it.each([
    ["in a segment that only reads", `cat ${word}`],
    ["behind a command that only reads", `cat a.txt; ls ${word}`],
    ["in a substitution", `echo "$(cat ${word})"`],
    ["in a program handed to a shell", `bash -c 'cat ${word}'`],
    ["in what a trap runs", `trap 'cat ${word}' EXIT`],
    ["in interpreter code", `python3 -c '${word}'`],
  ])("%s", (_where, command) => {
    const budget = { charactersLeft: 2_000_000 };
    expect(decision(command, budget)).toMatchObject({ kind: "refuse", refusal: { rule: "too-much-to-read" } });
  });

  it("in a script file, which is otherwise judged on what it names literally", () => {
    const { context } = observing({ "/repo/run.sh": `cat ${word}\n` });
    expect(decision("bash run.sh", { charactersLeft: 2_000_000 }, context)).toMatchObject({ kind: "refuse", refusal: { rule: "too-much-to-read" } });
  });

  it("a refusal found before that stands", () => {
    expect(decision(`rm -rf ${PROTECTED}; cat ${word}`, { charactersLeft: 2_000_000 })).toMatchObject({ kind: "refuse", refusal: { rule: "authority-path-write" } });
  });
});

describe("the work of a decision is charged", () => {
  it("each directory a line may reach, before the next move doubles them", () => {
    const moves = (count: number): string => `${Array.from({ length: count }, (_, index) => `cd d${index}`).join("; ")}; rm x`;
    const cost = (count: number): number => spentBy((budget) => decision(moves(count), budget));
    expect(cost(10)).toBeGreaterThan(3 * cost(8));
    const { asked, context } = observing({});
    expect(decision(moves(40), { charactersLeft: 1_000_000 }, context)).toMatchObject({ kind: "refuse", refusal: { rule: "too-much-to-read" } });
    expect(asked.length).toBeLessThan(20_000);
  });

  it("each directory at its length: moves that go ever deeper cost the text of every path they lead to", () => {
    const cost = (moves: number): number => spentBy((budget) => decision(`${"cd abcdefgh || ".repeat(moves)}rm x`, budget));
    // Twice the moves lead to twice the directories, each twice as deep, from twice the places.
    expect(cost(200)).toBeGreaterThan(6 * cost(100));
  });

  it.each([
    ["a value set on the line", (value: string, reads: string) => `T=${value}; rm ${reads}`, PROTECTED_DIR_CONTEXT],
    ["one of two values", (value: string, reads: string) => `T=a; T=${value}; rm ${reads}`, PROTECTED_DIR_CONTEXT],
    ["an inherited value", (_value: string, reads: string) => `rm ${reads}`, withInherited({ T: "x".repeat(130_000) })],
  ])("a value for each place it is read in, before it is written there: %s", (_what, command, context) => {
    // Written out, the word would be longer than a string can be.
    const text = command("x".repeat(130_000), "$T".repeat(65_000));
    expect(decision(text, readingBudget(), context)).toMatchObject({ kind: "refuse", refusal: { rule: "too-much-to-read" } });
  });

  it("the names of a line, for each line nested in it that binds one more and for no other", () => {
    const NESTED = 40;
    const names = (count: number): string => Array.from({ length: count }, (_, index) => `A${index}=1`).join("; ");
    const cost = (count: number, nested: string): number => spentBy((budget) => decision(`${names(count)}; ${`bash -c '${nested}'; `.repeat(NESTED)}`, budget));
    const more = (nested: string): number => cost(300, nested) - cost(100, nested);
    expect(more("Z=1") - more("ls ")).toBeGreaterThanOrEqual(200 * NESTED);
  });

  it("each separator a line sets for one command, for the whole line it is searched for in", () => {
    const SETS = 200;
    const line = (value: (index: number) => string): string => Array.from({ length: SETS }, (_, index) => `IFS=${value(index)} read x`).join("; ");
    const cost = (command: string): number => spentBy((budget) => decision(command, budget));
    const distinct = line((index) => String(100 + index));
    expect(cost(distinct) - cost(line(() => "100"))).toBeGreaterThanOrEqual((SETS - 1) * distinct.length / 8);
  });

  it("a list is added to another however many items it holds, where a call would throw for its number of arguments", () => {
    const items = Array.from({ length: 1_000_000 }, (_, index) => index);
    const list = [-1];
    append(list, items);
    expect(list).toHaveLength(items.length + 1);
    expect([list[0], list[1], list.at(-1)]).toEqual([-1, 0, items.length - 1]);
  });

  it("each directory a script is looked for in, before it is read there", () => {
    const { read, context } = observing({});
    const moves = Array.from({ length: 12 }, (_, index) => `cd d${index}`).join("; ");
    expect(decision(`${moves}; bash run.sh`, { charactersLeft: 1_000_000 }, context)).toMatchObject({ kind: "refuse", refusal: { rule: "too-much-to-read" } });
    expect(read).toEqual([]);
  });

  it("a path is resolved once in a decision, however often the line names it", () => {
    const { asked, context } = observing({});
    decision("cp a.txt a.txt; cat a.txt; echo 'a.txt a.txt'", { charactersLeft: PLENTY }, context);
    expect(asked.filter((path) => path === "/repo/a.txt")).toHaveLength(1);
  });

  it("a path is resolved at a price for each of its levels, since the filesystem is asked at each", () => {
    const cost = (path: string): number => spentBy((budget) => decision(`cat ${path}`, budget));
    const levels = 40;
    expect(cost("/a".repeat(levels)) - cost(`/${"a".repeat(2 * levels - 1)}`)).toBeGreaterThanOrEqual(64 * (levels - 1));
  });

  it("a glob matched against a name costs its length, and matches once nothing is left", () => {
    const cost = (glob: string): number => spentBy((budget) => segmentGlobMatches(glob, "x", "wildcards-match", budget));
    expect(cost(`${"a".repeat(100)}*`) - cost("*")).toBe(200);
    expect(segmentGlobMatches("a*", "x", "wildcards-match", { charactersLeft: cost("a*") })).toBe(false);
    expect(segmentGlobMatches("a*", "x", "wildcards-match", { charactersLeft: cost("a*") - 1 })).toBe(true);
  });

  it("the ways a path folds, and the views of a word", () => {
    for (const read of [
      (budget: ReadingBudget) => foldedPaths("/a/.*/b/.*/c", budget),
      (budget: ReadingBudget) => wordViews("{a,b}'c'", budget),
      (budget: ReadingBudget) => spellingWithin(budget)("'a b'"),
    ]) {
      const cost = spentBy(read);
      expect(cost).toBeGreaterThan(0);
      expect(read({ charactersLeft: cost })).not.toBeNull();
      expect(read({ charactersLeft: cost - 1 })).toBeNull();
    }
  });

  it("optional parameters that a budget cannot spell out leave it spent", () => {
    const budget = { charactersLeft: 10_000 };
    expect(wordViews("${x:+a}".repeat(8), readingBudget())).toHaveLength(9);
    expect(wordViews("${x:+a}".repeat(8), budget)).toBeNull();
    expect(isSpent(budget)).toBe(true);
  });

  it.each([
    ["brace groups", "{a,b}".repeat(9)],
    ["optional parameters", "${x:+a}".repeat(40)],
  ])("a text no budget can help is refused for itself, and the rest is left: %s", (_what, text) => {
    const budget = readingBudget();
    expect(wordViews(text, budget)).toBeNull();
    expect(isSpent(budget)).toBe(false);
  });
});

/**
 * What a few small commands cost. The prices were set by measuring real commands (ADR-0199), so a charge that is dropped,
 * doubled or priced anew changes which commands are refused: measure again before changing a number here.
 */
describe("the price of a reading", () => {
  const { context } = observing({ "/repo/run.sh": "cat a.txt\n" });

  it.each([
    ["a read", "cat a.txt", 1_215],
    ["a read through a variable", "A=/x; B=$A/y; cat $A $B", 5_099],
    ["a pattern", "cat /a/.*/b*", 1_564],
    ["a line with another spelling", "cat $'a b' # c", 3_183],
    ["a script", "bash run.sh", 5_712],
    ["a move", "cd a; cat b", 3_883],
    ["a move and one back", "cd a; cd /repo; cat b", 6_637],
    ["a move nobody can place", "cd a; cd $(x); cat b", 7_839],
  ])("to the authority guard: %s", (_what, command, units) => {
    expect(spentBy((budget) => decision(command, budget, context))).toBe(units);
  });

  it.each([
    ["a read of guarded state", "cat .claude/state/a.json", 4_230],
    ["a read of it in another spelling", "cat $'.claude/state/a.json' # c", 10_313],
    ["a pattern", "cat .claude/st*/a", 3_861],
  ])("to the State File guard: %s", (_what, command, units) => {
    expect(spentBy((budget) => guardStateFileDecision(command, LOCATIONS, budget))).toBe(units);
  });

  it("of one pattern against one name, and of the ways one path folds", () => {
    expect(spentBy((budget) => segmentGlobMatches("a*", "x", "wildcards-match", budget))).toBe(68);
    expect(spentBy((budget) => foldedPaths("/a/.*/b", budget))).toBe(117);
  });
});

describe("a line that holds nothing to read finds nothing, and one nested too deeply is unread", () => {
  const nested = Array.from({ length: 40 }).reduce<string>((inner) => `echo $(${inner})`, "git status");

  it.each(["", "  \n "])("%j", (command) => {
    const line = readAuthorityLine(command, PROTECTED_DIR_CONTEXT);
    expect([line.gitInvocations(), line.verifyInvocations(), line.decision().kind]).toEqual([[], [], "allow"]);
  });

  it("nested", () => {
    const line = readAuthorityLine(nested, PROTECTED_DIR_CONTEXT);
    expect(line.gitInvocations()).toMatchObject([{ kind: "unread-line" }]);
    expect(line.gitInvocations()).not.toMatchObject([{ cause: "too-much" }]);
    expect(line.verifyInvocations()).toMatchObject([{ kind: "unresolved" }]);
  });
});

describe("a refused reading says so", () => {
  const ADVICE = "Split it into smaller commands, and write long text with the Write tool.";

  it("to a subagent, without calling the command a change of authority", () => {
    const refused = decideSubagentAuthority(SPENDING_COMMAND, PROTECTED_DIR_CONTEXT);
    if (refused.kind !== "refuse") throw new Error("the command was allowed");
    const text = renderSubagentAuthorityRefusal(refused.refusal, PROTECTED_DIR_CONTEXT);
    expect(text).toContain("Rule: too-much-to-read");
    expect(text).toContain(ADVICE);
    expect(text).toContain('Command: "cd \\"{1..16}');
    expect(text).not.toMatch(/may not change|cannot be parsed|Do not retry/);
    expect(text.length).toBeLessThan(1_000);
  });

  it("from the State File guard, without calling the command a write", () => {
    const refused = guardStateFileDecision(SPENDING_COMMAND, LOCATIONS);
    expect(refused).toMatchObject({ kind: "block", message: expect.stringContaining(ADVICE) });
    expect(refused).not.toMatchObject({ message: expect.stringContaining("must be read-only") });
  });

  // Two decisions, each spending a whole budget: about 8 s on an idle machine.
  it("to an implementation attempt, by the Git rule and by the rule of its scope", { timeout: 45_000 }, () => {
    const { protectedDirectories: _dirs, runs: _runs, ...context } = PROTECTED_DIR_CONTEXT;
    const write = decideSharedTreeGit(SPENDING_COMMAND, context, () => ({ kind: "elsewhere" }));
    if (write === null) throw new Error("the command was allowed");
    expect(write).toMatchObject({ effect: { kind: "unread-line", cause: "too-much" }, repository: null });
    expect(sharedTreeGitRefusal("T1", write)).toContain(ADVICE);
    expect(sharedTreeGitRefusal("T1", write)).not.toContain("it names a Git command");
    expect(decideProtectedPathWrite(SPENDING_COMMAND, context, ["/repo/src/a.ts"])).toMatchObject({ kind: "too-much", segment: expect.stringContaining('cd "{1..16}') });
  });
});

describe("a piece of a word that repeats is judged once", () => {
  const PART = fc.constantFrom("a", "b", "/tmp", "/x*", "=", ",", "{a,b}", "{1..3}", " ", ";", ">", "'", "\"", "--f=", "/");
  const WORD = fc.array(PART, { minLength: 1, maxLength: 12 }).map((parts) => parts.join(""));

  it("whatever a judgment asks of the pieces, the first it finds is the first it finds among all of them", () => {
    fc.assert(fc.property(WORD, fc.constantFrom("globbed-word" as const, "code" as const), fc.func(fc.boolean()), (word, origin, touches) => {
      const all = everyWordPiece(word, origin, readingBudget());
      const distinct = wordPieces(word, origin, readingBudget());
      const first = (pieces: typeof all) => pieces?.find(({ text, expansion }) => touches(text, expansion));
      expect(first(distinct)).toEqual(first(all));
    }), { numRuns: 1_000 });
  });

  it("no piece is left twice, and none is missing", () => {
    fc.assert(fc.property(WORD, (word) => {
      const key = ({ text, expansion }: { text: string; expansion: string }): string => `${expansion}:${text}`;
      const distinct = (wordPieces(word, "globbed-word", readingBudget()) ?? []).map(key);
      expect(distinct).toHaveLength(new Set(distinct).size);
      expect(new Set(distinct)).toEqual(new Set((everyWordPiece(word, "globbed-word", readingBudget()) ?? []).map(key)));
    }), { numRuns: 1_000 });
  });
});
