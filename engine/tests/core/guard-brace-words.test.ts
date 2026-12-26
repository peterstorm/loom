/**
 * core/shell-match-views — the guards read brace expansion one word at a time, as bash does (ADR-0199).
 *
 * Read over a whole line, the groups of unrelated words multiplied: a `node -e` script with a few object literals went
 * past the bound and was refused as a reference to guarded state. And a group inside a `{…}` that is no group itself was
 * never expanded, so `{ rm -rf .claude/sta{te,x}; }` was allowed. The properties take bash as the judge of what a line
 * can name.
 */
import { execFileSync } from "node:child_process";
import { posix } from "node:path";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { expandBraces, readingBudget, referencesPattern, wordViews } from "../../src/core/shell-match-views";
import { guardDecisions } from "../fixtures/guard-differential/verdicts";
import { MODERN_BASH } from "../fixtures/modern-bash";

const stateDecision = (command: string): string => guardDecisions(command).state.kind;

/** The words bash makes of each text, from one shell. */
const bashWords = (texts: readonly string[]): readonly (readonly string[])[] =>
  execFileSync(MODERN_BASH ?? "bash", ["-c", texts.map((text) => `printf '%s\\001' ${text}; printf '\\002'`).join("\n")],
    { encoding: "utf-8", env: { ...process.env, LC_ALL: "C" } })
    .split("\u0002").slice(0, texts.length)
    .map((words) => words.split("\u0001").slice(0, -1));

const names = (text: string, name: string, dirs: readonly (readonly string[])[] = []): boolean =>
  referencesPattern(text, new RegExp(name.replace(/\./g, "\\.")), dirs, "explicit-only", readingBudget());

describe.skipIf(MODERN_BASH === null)("what bash makes of braces, the guard finds", () => {
  const PIECE = fc.constantFrom("{", "{", "{", "}", "}", ",", ",", "a", "b", "c", "..", "1", "3", " ", " ",
    "' '", "'{'", "'}'", "','", "\\{", "\\}", '"{"', "'a b'");
  const LINE = fc.array(PIECE, { minLength: 3, maxLength: 16 }).map((pieces) => pieces.join(""))
    // A number of three digits may begin a range too long to count through, which is read as a glob and pinned below.
    .filter((line) => line.trim() !== "" && !/\d{3}/.test(line));

  it("property: every name in a word bash makes of a line, braces balanced, quoted or not, is found in the line", () => {
    fc.assert(fc.property(fc.array(LINE, { minLength: 50, maxLength: 200 }), (lines) => {
      const missed = bashWords(lines).flatMap((words, index) => {
        const line = lines[index] as string;
        // A guarded name holds no brace, comma or blank.
        const runs = new Set(words.flatMap((word) => word.split(/[{},\s]+/)).filter((run) => run !== ""));
        return [...runs].filter((run) => !names(line, run)).map((run) => ({ line, run }));
      });
      expect(missed).toEqual([]);
    }), { numRuns: 40 });
  });

  /** `.loom` with some of its characters quoted or offered by a group, between pieces that quote, fold, open and close. */
  const SPELLED = fc.tuple(...[...".loom"].map((c) => fc.oneof({ weight: 3, arbitrary: fc.constant(c) }, fc.constantFrom(
    `{${c},x}`, `{x,${c}}`, `{'{',${c}}`, `{${c},'}'}`, `'${c}'`, `{q{b},${c}}`, `{${c}}`, `{x,{${c},y}}`)))).map((parts) => parts.join(""));
  const AROUND = fc.array(fc.constantFrom("{", "{", "}", "}", ",", ",", "{x,", ",y}", "{}", "..", "'{'", "'}'", "\\{", "\\}", "','", "' '", " ", "a",
    "/a,b/..", "/a/..", "[", "{1..3}", "{a..c}"), { maxLength: 4 }).map((pieces) => pieces.join(""));

  it("property: a command is blocked when a word bash makes of it reaches a guarded directory", () => {
    fc.assert(fc.property(fc.array(fc.tuple(AROUND, SPELLED, AROUND).map((parts) => parts.join("")), { minLength: 50, maxLength: 200 }), (lines) => {
      const missed = bashWords(lines).flatMap((words, index) =>
        words.some((word) => posix.normalize(word).split("/").includes(".loom")) && stateDecision(`rm -rf ${lines[index]}`) !== "block"
          ? [{ line: lines[index], words }]
          : []);
      expect(missed).toEqual([]);
    }), { numRuns: 15 });
  });

  /** Text with groups in groups, each a list, a sequence, or braces around text that is neither. */
  const { text: NESTED } = fc.letrec<{ text: string; group: string }>((tie) => ({
    text: fc.array(fc.oneof({ depthSize: "small" }, fc.constantFrom("a", "b", "/", "x."), tie("group")), { minLength: 1, maxLength: 3 })
      .map((parts) => parts.join("")),
    group: fc.oneof({ depthSize: "small", withCrossShrink: true },
      fc.constantFrom("{1..3}", "{a..c}", "{3..1}", "{a}"),
      fc.tuple(fc.constant("{"), tie("text"), fc.constant("}")).map((parts) => parts.join("")),
      fc.array(fc.oneof(fc.constant(""), tie("text")), { minLength: 2, maxLength: 3 }).map((options) => `{${options.join(",")}}`)),
  }));

  it("property: of one word with nested groups it reads exactly the words bash does", () => {
    fc.assert(fc.property(fc.array(NESTED, { minLength: 20, maxLength: 60 }), (texts) => {
      bashWords(texts).forEach((words, index) => {
        const text = texts[index] as string;
        const read = expandBraces(text);
        // Null is the bound; bash drops a word that is empty.
        if (read !== null) expect(new Set(read.filter((word) => word !== "")), text).toEqual(new Set(words.filter((word) => word !== "")));
      });
    }), { numRuns: 40 });
  });
});

describe("a group inside braces that are no group is expanded", () => {
  it.each([
    ["a command group", "{ rm -rf .claude/sta{te,x}; }"],
    ["a function body", "f() { rm -rf .claude/sta{te,x}; }; f"],
    ["a command group in a branch", "if true; then { rm -rf .loo{m,x}; }; fi"],
    ["braces in the word itself", "rm -rf x{y/../../.claude/sta{te,x}/z}"],
    ["a sequence inside a command group", "{ rm -rf .claude/stat{d..f}; }"],
    ["a group in a group", "rm -rf .{clau{de/sta{te,x},y},z}"],
    ["a closing brace that bash reads as text", "rm -rf .claude/sta{x},te}"],
    ["an open brace of an earlier word", "rm -rf {x .claude/sta{b},te}"],
    ["the same, around a quoted blank", "rm -rf {x .claude/sta{'a b'},te}"],
    ["a {} that begins the word", "rm -rf {}/../.claude/sta{},te/a}"],
    ["a {} within the word, after an earlier word's brace", "rm -rf {x .claude/{{},}sta{b},te}"],
    ["a word that begins at a metacharacter", "{x;rm${IFS}-rf${IFS}.claude/sta{b},te}"],
    ["a bracket class whose comma stands in a command group", "{ rm -rf .claude/s[t,x]ate; }"],
    ["the same in a function body", "f() { rm -rf .loo[m,]; }; f"],
    ["a parent segment that folds a comma away", "{ rm -rf .claude/a,b/../state; }"],
    ["the same, its dots from a group", "{ rm -rf .claude/a,b/{.,x}./state; }"],
  ])("blocks %s", (_label, command) => {
    expect(stateDecision(command)).toBe("block");
  });

  it.each([
    ["a command group over other files", "{ rm -rf build/sta{te,x}; }"],
    ["a function over other files", "f() { rm -rf dist/{a,b}; }; f"],
  ])("allows %s", (_label, command) => {
    expect(stateDecision(command)).toBe("allow");
  });
});

describe("a quoted character is text to bash", () => {
  it.each([
    ["a quoted opening brace", "rm -rf .claude/sta{'{',te}"],
    ["an escaped opening brace", "rm -rf .loo{\\{,m}"],
    ["a quoted closing brace", "rm -rf .claude/sta{x,'}',te}"],
    ["an escaped closing brace", "rm -rf .claude/sta{x,\\},te}"],
    ["an ANSI-C quoted brace", "rm -rf .claude/sta{$'{',te}"],
    ["a quoted blank in a bracket class", "rm -rf .claude/s[' 't]ate"],
    ["a quoted list, which an inner shell expands", "bash -c 'rm -rf .claude/sta{te,x}'"],
  ])("blocks %s", (_label, command) => {
    expect(stateDecision(command)).toBe("block");
  });

  it("a word is read with its quoted braces live and as text, and holds no mark of the reading", () => {
    expect(new Set(wordViews("sta{'{',te}"))).toEqual(new Set(["sta{", "sta{te", "state"]));
    expect(wordViews("'{a}'")).toEqual(["{a}"]);
    expect(wordViews("'a b,c'")).toEqual(["a b,c"]);
  });
});

describe("other spellings of a guarded name in one word", () => {
  it.each([
    ["a letter sequence that passes a backslash", "rm -rf .claude/sta{Y..b..3}te"],
    ["a bracket class that holds an opening bracket", "rm -rf .claude/s[x[t]ate"],
    ["parent segments that fold", "rm -rf .claude/a/b/../.././state"],
  ])("blocks %s", (_label, command) => {
    expect(stateDecision(command)).toBe("block");
  });
});

describe("the groups of separate words do not multiply", () => {
  const SIMULATION = `
const lamps = [{ id: 'hall', level: 40 }, { id: 'desk', level: 70 }, { id: 'porch', level: 10 }];
const step = ({ id, level }, { evening, away }) => ({ id, level: away ? 0 : evening ? Math.min(level, 30) : level });
const cases = [{ evening: true, away: false }, { evening: false, away: false }, { evening: false, away: true }];
for (const mode of cases) { const next = lamps.map((lamp) => step(lamp, mode)); console.log({ mode, next }); }
`;

  it.each([
    ["an inline script full of object literals", `node -e "${SIMULATION}"`],
    ["a script of many functions", `node -e "${Array.from({ length: 30 }, (_, index) => `function f${index}() { g({ a: 0, b: 2 }); }`).join(" ")}"`],
    ["the same script from a here-document", `node - <<'EOF'${SIMULATION}EOF`],
    // A word that begins at a blank in one object reads on through the next ones, outside the braces that hold them all.
    ["a report of many findings as one line of JSON", `echo '${JSON.stringify({
      findings: Array.from({ length: 12 }, (_, line) => ({ severity: "advisory", file: "src/a.ts", line, claim: "reads f(a) twice", reason: "Say it once." })),
    })}' > report.json`],
    ["many brace lists, each in its own word", `cp ${Array.from({ length: 40 }, (_, index) => `src/{a,b,c}${index}.ts`).join(" ")} dist/`],
  ])("allows %s", (_label, command) => {
    expect(stateDecision(command)).toBe("allow");
  });

  it("still blocks such a script when it names guarded state", () => {
    expect(stateDecision(`node -e "${SIMULATION} require('fs').rmSync('.claude/state', { recursive: true, force: true })"`)).toBe("block");
    expect(stateDecision(`{ node -e "${SIMULATION}"; rm -rf .claude/sta{te,x}; }`)).toBe("block");
  });
});

describe("a reading past its bounds fails closed", () => {
  it("one word reads up to 256 spellings and no more", () => {
    expect(expandBraces("{a,b}".repeat(8))).toHaveLength(256);
    expect(expandBraces("{a,b}".repeat(9))).toBeNull();
    expect(names("rm {a,b}".repeat(9), "guarded")).toBe(false);
    expect(names(`rm ${"{a,b}".repeat(9)}`, "guarded")).toBe(true);
  });

  const pairs = (count: number): string => Array.from({ length: count }, (_, index) => `w${index}{1..16}{1..16}`).join(" ");

  it("a text whose words are too many to read counts as a reference", () => {
    expect(names(pairs(20), "guarded")).toBe(false);
    expect(names(pairs(40_000), "guarded")).toBe(true);
  });

  it("every text of one decision spends from one budget", () => {
    const budget = readingBudget();
    const found = (text: string): boolean => referencesPattern(text, /guarded/, [], "explicit-only", budget);
    expect(found(pairs(20))).toBe(false);
    const { charactersLeft } = budget;
    expect(found(pairs(20))).toBe(false);
    expect(budget.charactersLeft).toBeLessThan(charactersLeft);
    expect(found(pairs(40_000))).toBe(true);
    expect(found("ls")).toBe(true);
  });

  it("optional parameters do not multiply the reading past the budget", () => {
    const optional = Array.from({ length: 7 }, (_, index) => `${"$"}{v${index}+a}`).join(" ");
    expect(stateDecision(`rm -rf .claude/state; echo ${optional} ${pairs(600)}`)).toBe("block");
  });

  it("a long path of parent segments is folded in one pass", () => {
    expect(names(`echo ${"a/".repeat(50_000)}${"../".repeat(50_000)}`, "guarded")).toBe(false);
  });

  it("a range too long to count through is any number, and nothing else", () => {
    const DIRS = [["tmp", "run-512"]];
    expect(names("rm -rf /tmp/run-{1..100000}", "guarded", DIRS)).toBe(true);
    expect(names("rm -rf /tmp/run-{1..100000}/x", "guarded", [["tmp", "run-abc"]])).toBe(false);
    expect(names("rm -rf /srv/{1..100000}", "guarded", DIRS)).toBe(false);
    expect(expandBraces("{1..256}")).toHaveLength(256);
    expect(expandBraces("{1..257}")).toHaveLength(1);
  });
});

describe("a guarded directory whose name holds a blank", () => {
  const DIRS = [["my plans", "state"]];

  it("is found by the text that spells it, and by a group that completes it", () => {
    expect(names("rm -rf 'my plans/state'", "my plans/state", DIRS)).toBe(true);
    expect(names("rm -rf 'my plans'/sta{te,x}", "my plans/state", DIRS)).toBe(true);
    expect(names("rm -rf 'my plan'/sta{te,x}", "my plans/state", DIRS)).toBe(false);
  });
});
