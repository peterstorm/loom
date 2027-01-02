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
import { guardScope, guardStateFileDecision } from "../../src/core/guard-state-file";
import {
  expandBraces as expandBracesWithin,
  readingBudget,
  referencesPattern,
  wordViews as wordViewsWithin,
  type ReadingBudget,
} from "../../src/core/shell-match-views";
import { braceExpansion } from "../../src/core/shell-brace-expansion";
import { plainReading } from "../../src/core/shell-line-lexer";
import { normalizeShellSpan } from "../../src/core/shell-normalize";
import { literalFields } from "../../src/core/shell-word-parts";
import { decideSubagentAuthority, gitInvocations, securityAuditVerifyInvocations } from "../../src/core/subagent-authority";
import { PROTECTED_DIR_CONTEXT } from "../fixtures/authority-context";
import { LOCATIONS } from "../fixtures/guard-differential/verdicts";
import { DROPS_RANGE_BRACES, MODERN_BASH } from "../fixtures/modern-bash";
import { isUnspelled, plainTextOf as spelled } from "../fixtures/plain-text";

const stateDecision = (command: string): string => guardStateFileDecision(command, LOCATIONS).kind;

/** Each reading on a whole budget of its own: what spends one is `guard-work-budget.test.ts`'s. */
const expandBraces = (text: string) => expandBracesWithin(text, readingBudget());
const wordViews = (word: string) => wordViewsWithin(word, readingBudget());

/** The words bash makes of each text, from one shell. */
const bashWords = (texts: readonly string[]): readonly (readonly string[])[] =>
  execFileSync(MODERN_BASH ?? "bash", ["-c", texts.map((text) => `printf '%s\\001' ${text}; printf '\\002'`).join("\n")],
    { encoding: "utf-8", env: { ...process.env, LC_ALL: "C" } })
    .split("\u0002").slice(0, texts.length)
    .map((words) => words.split("\u0001").slice(0, -1));

/** The places of the braces, commas and dots of `word` that neither quotes nor a backslash make text. */
const unquotedSyntax = (word: string): ReadonlySet<number> =>
  new Set([...word.matchAll(/\\[^]|'[^']*'|"[^"]*"|[{},.]/g)].filter(({ 0: piece }) => piece.length === 1).map(({ index }) => index));

const names = (text: string, name: string, dirs: readonly (readonly string[])[] = [], budget: ReadingBudget = readingBudget()): boolean =>
  referencesPattern(text, new RegExp(name.replace(/\./g, "\\.")), dirs, "explicit-only", budget);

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
  }, 120_000);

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
  }, 120_000);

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
  }, 120_000);
});

describe.skipIf(MODERN_BASH === null)("the plain spelling writes a brace word as the words bash makes of it", () => {
  const QUOTED_PIECES = ["{", "{", "{", "}", "}", "}", ",", ",", ",", "a", "b", "#", "..", "1", "3", "{}", "' '", "'{'", "\\}", '"x,y"', "\\,", "{1..3}", "{c..a}"];
  const wordOf = (pieces: readonly string[]) => fc.array(fc.constantFrom(...pieces), { minLength: 3, maxLength: 12 }).map((all) => `a${all.join("")}`);
  const WORD = wordOf([...QUOTED_PIECES, "$'\\x2c'", "$'\\x2e.'", "$'\\\\,'", "$(echo {d,e})", "${x:-f,g}", "`echo {h,i}`", "\\\n"]);

  const plainOf = (text: string): string => spelled(`x ${text}`).slice(2);
  /** The words of `word` as this bash has them, where bash versions make different ones too. */
  const wordsHere = (word: string): string => {
    const expansion = braceExpansion(word, unquotedSyntax(word), 16_384);
    // One that was cut is the property of `guard-unspelled-words.test.ts`.
    if (expansion === null || expansion.isCut) return word;
    return ((DROPS_RANGE_BRACES ? expansion.olderWords : null) ?? expansion.words).join(" ");
  };
  /** Those of `texts` of which bash makes other words than of what `spell` writes for them. */
  const spelledWrong = (texts: readonly string[], spell: (text: string) => string) => {
    // Each spelling runs beside its text: bash says what both are, so a brace left alive would show.
    const plain = texts.map(spell);
    const [written, spelled] = [bashWords(texts), bashWords(plain)];
    return texts.flatMap((text, index) => String(written[index]) === String(spelled[index]) ? [] : [{ text, plain: plain[index] }]);
  };

  it("the same words where a range that is none stands round a group", () => {
    const [starts, middles, ends] = [["3", "-3", "+3", "33", "x", "xy", "-", "3'", "3..4..", "x..y..", "3..", "x.."], ["{b,c}", "{1..3}", "{a..c}", "{b}"], ["..4", "..x", "..\\}", "..-", "", "..x..{d,e}", "'..'4"]];
    const texts = starts.flatMap((start) => middles.flatMap((middle) => ends.flatMap((end) => [`a{${start}${middle}${end}}`, `{b,{${start}${middle}${end}}}{{{`])))
      // A quote that nothing closes would take in the next text.
      .filter((text) => (text.match(/'/g) ?? []).length % 2 === 0);
    expect(texts.length).toBeGreaterThan(400);
    expect(spelledWrong(texts, wordsHere)).toEqual([]);
  });

  it("property: the same words, in the same order, with no group left to expand, in each version of bash", () => {
    fc.assert(fc.property(fc.array(wordOf(QUOTED_PIECES), { minLength: 50, maxLength: 150 }), (texts) => {
      expect(spelledWrong(texts, wordsHere)).toEqual([]);
    }), { numRuns: 40 });
  }, 120_000);

  it("property: the same in the plain spelling, or no spelling where bash versions make different words", () => {
    fc.assert(fc.property(fc.array(WORD, { minLength: 50, maxLength: 150 }), (texts) => {
      const known = texts.filter((text) => !isUnspelled(`x ${text}`));
      expect(known.length).toBeGreaterThan(texts.length / 2);
      expect(spelledWrong(known, plainOf)).toEqual([]);
    }), { numRuns: 40 });
  }, 120_000);

  it("property: the words of a line are each spelled as they are alone, and all of them are known or none", () => {
    fc.assert(fc.property(fc.array(WORD, { minLength: 2, maxLength: 4 }), (words) => {
      const line = words.join(" ");
      expect(isUnspelled(`x ${line}`)).toBe(words.some((word) => isUnspelled(`x ${word}`)));
      if (!isUnspelled(`x ${line}`)) expect(plainOf(line)).toBe(words.map(plainOf).join(" "));
    }), { numRuns: 500 });
  });
});

describe("the plain spelling of a brace word", () => {
  it.each([
    ["the words of a command, its name included", "{rm,-rf,a{b,c}} x{1..3}", "rm -rf ab ac x1 x2 x3"],
    ["a command in a substitution, in a group and behind an assignment", "{ x=1 a{b,c}; }; echo $(a{b,c})", "{ x=1 ab ac; }; echo $(ab ac)"],
    ["a command in a substitution of a here-document", "a <<E\nx {b,c} $(d {e,f})\nE", "a <<E\nx {b,c} $(d e f)\nE"],
    ["the words of an array, and of a loop's body", "for i in a; do {b,c}; done; x=({a,b})", "for i in a; do b c; done; x=(a b)"],
    ["a word behind a variable that may be a name", "$a/b {$c,d} $e{f,g} {$h/i,j}", "$a/b $c d $ef $eg $h/i j"],
    ["a path behind a variable where a command may be named", "$b/{c,d} e; x=1 $b/{c,d}; >f $b/{c,d}; a | $b/{c,d}", "$b/c $b/d e; x=1 $b/c $b/d; >f $b/c $b/d; a | $b/c $b/d"],
    ["one behind a wrapper, or behind a name that may be one", "/bin/env -i $b/{c,d}; s'u'do $b/{c,d}; $a $b/{c,d}; {a,b} $b/{c,d}", "/bin/env -i $b/c $b/d; s'u'do $b/c $b/d; $a $b/c $b/d; a b $b/c $b/d"],
    ["a path behind text the shell completes in another way", "a ${b%/*}{c,d} $(e /){f,g}", "a ${b%/*}c ${b%/*}d $(e /)f $(e /)g"],
    ["an empty word is none", "a {,b}", "a b"],
    ["a brace that stays is text, whatever the group beside it makes of it", "a{xy..zz}{b,c}", "a\\{xy..zz\\}b a\\{xy..zz\\}c"],
    ["a group of numbers without dots is a group, at the start of a word too", "{3,4}x a{3,4} {3{b,c}}", "3x 4x a3 a4 \\{3b\\} \\{3c\\}"],
    ["a group in what begins as a range of numbers and is none is text","a{3{1..3}..\\}}{{{", "a\\{3\\{1..3\\}..\\}\\}\\{\\{\\{"],
    ["one in a list is an option of it", "a {b,{3{1..3}..x}}", "a b \\{3\\{1..3\\}..x\\}"],
    ["a word that begins with # opens no comment", "a {#,b}; c", "a \\# b; c"],
    ["a number before a redirect is a word", "a {1,2}>f", "a 1 2 >f"],
    ["a character of a sequence that is syntax is text", "a {Z..a}", "a Z \\[ \\] \\^ \\_ \\` a"],
    ["a {} that begins an option is text", "a {z,{},x}}", "a z\\} \\{\\}\\} x\\}"],
    ["a {} behind a group in an option is text", "a {z,{a,b}{},x}}", "a z\\} a\\{\\}\\} b\\{\\}\\} x\\}"],
  ])("%s", (_name, line, plain) => expect(spelled(line)).toBe(plain));

  it.each([
    ["a range that is none around a list", "a{x..{b,c}}", ["a\\{x..b\\}", "a\\{x..c\\}"], ["ax..b", "ax..c"]],
    ["one that bash 5.3 keeps whole", "{b,a{3{c,d}..4}}", ["b", "a\\{3\\{c,d\\}..4\\}"], ["b", "a3c..4", "a3d..4"]],
    ["one that an older bash keeps whole", "a{x..{1..2}}", ["a\\{x..1\\}", "a\\{x..2\\}"], ["a\\{x..\\{1..2\\}\\}"]],
    ["one with no group beside it, and a comma that is quoted", "a{x..','}", ["a\\{x..','\\}"], ["ax..','"]],
    ["a list in one is text to bash 5.3, and a group behind it is not", "{-3{b,c}..4{d,e}}{f,g}",
      ["\\{-3\\{b,c\\}..4\\{d,e\\}\\}f", "\\{-3\\{b,c\\}..4\\{d,e\\}\\}g"],
      ["-3b..4df", "-3b..4dg", "-3b..4ef", "-3b..4eg", "-3c..4df", "-3c..4dg", "-3c..4ef", "-3c..4eg"]],
    ["a group in what begins as a range of letters and is none is text to it", "{x..y..5{b,c}}", ["\\{x..y..5\\{b,c\\}\\}"], ["x..y..5b", "x..y..5c"]],
    ["a group in what begins as a range with a number only is a group", "{3..x{b,c}}", ["\\{3..xb\\}", "\\{3..xc\\}"], ["3..xb", "3..xc"]],
    ["the same behind the number", "{3{b,x}y..z}", ["\\{3by..z\\}", "\\{3xy..z\\}"], ["3by..z", "3xy..z"]],
    ["the same where only the end is a number", "{xy{b,c}..4}", ["\\{xyb..4\\}", "\\{xyc..4\\}"], ["xyb..4", "xyc..4"]],
    ["dots in quotes are the ones that part a range to bash", "{3'..'{b,c}..5}", ["\\{3'..'b..5\\}", "\\{3'..'c..5\\}"], ["3'..'b..5", "3'..'c..5"]],
  ])("has the words of bash 5.3 and those of an older one, so the line has no spelling: %s", (_name, word, words, olderWords) => {
    expect(braceExpansion(word, unquotedSyntax(word), 4_096)).toMatchObject({ words, olderWords, isCut: false });
    expect(isUnspelled(`a ${word}`)).toBe(true);
  });

  it.each([["", "a{x..$'\\x2c'}"], [", beside a line break too", "a{x..$'\\x2c\\n'}"]])("sees a comma that only decoding shows%s", (_name, word) => {
    expect(isUnspelled(`a ${word}`)).toBe(true);
  });

  it("keeps every word of a list, however long, and has no spelling where groups nest too deep to follow", () => {
    const list = Array.from({ length: 9_000 }, (_, index) => `word${index}`);
    expect(spelled(`a {${list.join(",")}}`)).toBe(`a ${list.join(" ")}`);
    const nested = (levels: number): string => `a ${"{b,".repeat(levels)}c${"}".repeat(levels)}`;
    expect(spelled(nested(200))).toBe(`a ${"b ".repeat(200)}c`);
    expect(isUnspelled(nested(201))).toBe(true);
  });

  it.each([
    ["an assignment", "x={a,b} y={a,b} c"],
    ["quoted braces", "a '{b,c}' \"{b,c}\" \\{b,c} ${x:-{b,c}}"],
    ["braces that are no group", "find . -exec a {} \\; ; { b; }; c {d}"],
    ["a comparison", "[[ a == {b,c} ]]"],
    ["a pattern", "case a in ({b,c}) d;; esac"],
    ["a redirect to several words, which bash refuses", "a > {b,c}"],
    // Neither names what runs, and each is matched in every spelling as one word.
    ["the words a loop goes through", "for i in a/{b,c} {d,e}; do f; done"],
    ["a path behind a variable among the arguments of a command", "a $b/c{d,e} \"$b\"/{d,e} ${b}/{d,e}/f"],
    ["one in an array, or in the command after a wrapper's", "x=($b/{c,d}); env; a $b/{c,d}"],
    ["a range that is none, alone in its word", "a b{xy..zz}"],
    ["the same around a comma that a backslash hides in the word it decodes to", "a {x..$'\\,\\n'}"],
  ])("leaves %s", (_name, line) => expect(spelled(line)).toBe(line));

  it("follows a redirect to one word", () => expect(spelled("a > b{c..c}")).toBe("a > bc"));

  it("writes the words of a line out as far as one room goes, and else none", () => {
    const large = "{1..100}{1..100}";
    expect(spelled(`a ${large}`)).toMatch(/^a 11 12 .* 100100$/);
    for (const line of [`a ${"{1..100}".repeat(4)}; b {c,d}`, `a ${large}; b ${large}`]) expect(isUnspelled(line), line).toBe(true);
    // Words that are empty do not use up what may be spelled.
    expect(spelled(`{${"{,}".repeat(40)},a,b}`)).toBe("a b");
  });

  /** `word` with every brace, comma and dot of it read as syntax, within `room`. */
  const expansionOf = (word: string, room: number) => {
    const expansion = braceExpansion(word, new Set(Array.from(word, (_, at) => at).filter((at) => /[{},.]/.test(word.charAt(at)))), room);
    if (expansion === null) throw new Error(`${word} holds no group`);
    return expansion;
  };

  it("counts a sequence out no further than it has room for, and to its first option always", () => {
    expect(expansionOf("{1..200}", 4_096)).toMatchObject({ isCut: false, words: { length: 200 } });
    // Each option takes its length and the blank behind it.
    expect(expansionOf("{1..200}", 6)).toEqual({ words: ["1", "2", "3"], olderWords: null, isCut: true, joins: 0 });
    expect(expansionOf("{1..200}", 0)).toEqual({ words: ["1"], olderWords: null, isCut: true, joins: 0 });
    expect(expansionOf("{a,b,c}", 0)).toEqual({ words: ["a", "b", "c"], olderWords: null, isCut: false, joins: 0 });
    // Of two readings one may fit and the other not: some words are left out all the same.
    expect(expansionOf("{x..{1..200}}", 60)).toMatchObject({ olderWords: ["\\{x..\\{1..200\\}\\}"], isCut: true });
  });

  it("counts each join of two texts, an empty one too", () => {
    expect(expansionOf("{a,b}{c,d}", 4_096).joins).toBe(4);
    expect(expansionOf("{,}{,}", 4_096).joins).toBe(4);
  });

  it.each<[string, (size: number) => string]>([
    ["two lists of empty options", (size) => `{${",".repeat(size)}}`.repeat(2)],
    ["three of them", (size) => `{${",".repeat(size)}}`.repeat(3)],
    ["one of them beside a list of words", (size) => `{${",".repeat(size)}}{${"a,".repeat(size)}}`],
    ["many short ones", (size) => "{,}".repeat(size)],
    ["lists of empty options in a list", (size) => `{${`{${",".repeat(40)}}{${",".repeat(40)}},`.repeat(size / 40)}}`],
    ["two lists of words", (size) => `{${"a,".repeat(size)}}`.repeat(2)],
  ])("joins no more than it has room for, however long the word: %s", (_name, builder) => {
    const ROOM = 4_096;
    // Empty words take no room, and 64 of them are kept of each product.
    for (const size of [500, 1_000, 2_000]) {
      expect(expansionOf(builder(size), ROOM).joins, `${size}`).toBeLessThanOrEqual(ROOM + 64 * builder(size).split("{").length);
    }
  });
});

describe("a helper operation is known by the words bash makes of its braces", () => {
  const rule = (command: string): string => {
    const decision = decideSubagentAuthority(command, PROTECTED_DIR_CONTEXT);
    return decision.kind === "refuse" ? decision.refusal.rule : "allow";
  };

  it.each([
    ["both names in one word", "loom {helper,security-audit} finalize"],
    ["the helper and its operation in one word", "loom helper {security-audit,finalize}"],
    ["the whole command in one word", "{loom,helper,security-audit,finalize}"],
    ["behind another word of the group", "loom helper security-audit {finalize,--out,/audits/run-1}"],
    ["a name in pieces", "loom helper sec{u..u}rity-audit fin{a..a}lize"],
    ["a program in one word with its shell", "{bash,-c,'loom helper security-audit finalize'}"],
    ["behind a wrapper", "env A=1 {loom,helper} security-audit finalize"],
    ["in a nested text", "bash -c 'loom {helper,security-audit} finalize'"],
    ["a program and its script behind a variable", "$d/{bun,engine/src/cli.ts} helper security-audit finalize"],
    ["a wrapper and a shell behind a variable", "$d/{env,bash} -c 'loom h\"elper\" security-audit finalize'"],
    ["both behind a wrapper and a variable", "x=1 env A=1 $d/{nice,bash} -c 'loom h\"elper\" security-audit finalize'"],
    ["both behind a variable, for xargs to run", "ls | xargs $d/{env,bash} -c 'loom h\"elper\" security-audit finalize'"],
  ])("refuses %s", (_name, command) => expect(rule(command)).toBe("authority-helper-operation"));

  it("refuses a parent-only helper and a read outside bash's own", () => {
    expect(rule("loom {helper,revise-contract} x")).toBe(rule("loom helper revise-contract x"));
    expect(rule("loom {helper,revise-contract} x")).toBe("parent-only-helper");
  });

  it("allows a read-only operation spelled so, and words that name no helper", () => {
    expect(rule("loom helper {security-audit,inspect-ballots}")).toBe(rule("loom helper security-audit inspect-ballots"));
    expect(rule("mkdir -p src/{core,handlers}/{a,b} && for i in {1..300}; do echo $i; done")).toBe("allow");
  });

  it("finds the verification run that such a line holds", () => {
    const found = securityAuditVerifyInvocations("loom helper security-audit {verify,--from,/audits/run-1/b.json}", PROTECTED_DIR_CONTEXT);
    expect(found.length).toBeGreaterThan(0);
  });

  it("finds the Git command that such a line holds", () => {
    const programs = gitInvocations("{git,add,.}", PROTECTED_DIR_CONTEXT);
    expect(programs.map(({ kind }) => kind)).toEqual(gitInvocations("git add .", PROTECTED_DIR_CONTEXT).map(({ kind }) => kind));
  });
});

describe("a brace word of which bash versions make different words is refused", () => {
  const rule = (command: string): string => {
    const decision = decideSubagentAuthority(command, PROTECTED_DIR_CONTEXT);
    return decision.kind === "refuse" ? decision.refusal.rule : "allow";
  };

  it.each([
    ["a wrapper and its shell", (text: string) => `{/bin/../bin/{env,bash}} -c ${text}`],
    ["a shell, for a wrapper", (text: string) => `env A=1 {/bin/../bin/{nice,bash}} -c ${text}`],
    ["a shell and its option", (text: string) => `{/bin/../bin/{env,sh},-c,${text}}`],
  ])("where it may be %s to an older one", (_name, line) => {
    expect(stateDecision(line(`'rm -rf .cl"aude"/state'`))).toBe("block");
    expect(rule(line(`'loom h"elper" security-audit finalize'`))).not.toBe("allow");
    expect(gitInvocations(line("'git st\"as\"h'"), PROTECTED_DIR_CONTEXT)).not.toEqual([]);
  });

  it("where every one of them runs what a guard refuses, and where none does", () => {
    for (const command of [
      "{loom,helper,security-audit,finalize,{a..{b,c}}}", "rm -rf {/protected/../protected/{dir,x}}", "rm -rf {.claude/../.claude/sta{te,x}}",
      "echo {a..{b,c}}", "ls src/{x..','}", "git log --format={a..{1..2}}", "cat < {a..{b,c}}",
    ]) {
      expect([command, stateDecision(command), rule(command)]).toEqual([command, "block", "unspelled-words"]);
    }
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
    ["dots before a closing brace that is text", "rm -rf .claude/sta{x..},te}"],
    ["an open brace of an earlier word", "rm -rf {x .claude/sta{b},te}"],
    ["the same, around a quoted blank", "rm -rf {x .claude/sta{'a b'},te}"],
    ["a {} that begins the word", "rm -rf {}/../.claude/sta{},te/a}"],
    ["a {} within the word, after an earlier word's brace", "rm -rf {x .claude/{{},}sta{b},te}"],
    ["a word that begins at a metacharacter", "{x;rm${IFS}-rf${IFS}.claude/sta{b},te}"],
    ["a bracket class whose comma stands in a command group", "{ rm -rf .claude/s[t,x]ate; }"],
    ["the same in a function body", "f() { rm -rf .loo[m,]; }; f"],
    ["a parent segment that folds a comma away", "{ rm -rf .claude/a,b/../state; }"],
    ["the same, its last dot after a group", "{ rm -rf .claude/a,b/{.,x}./state; }"],
    ["the same, its last dot in a group", "{ rm -rf .claude/a,b/.{.,x}/state; }"],
    ["the same, both dots in a group", "{ rm -rf .claude/a,b/{..,x}/state; }"],
    ["a parent segment over a comma of a plain word", "rm -rf .claude/a,b/../state"],
    ["the same over a quoted metacharacter", "rm -rf .claude/a';'b/../state"],
    ["the same after a metacharacter", "ls;rm -rf .claude/a,b/../state"],
    ["a bracket class with a comma at the start of a name", "rm -rf [.,x]loom/../.claude/[r-t,x]tate"],
    ["the same without a parent segment", "rm -rf .claude/[s,x]tate"],
    ["a parent segment after a metacharacter that an earlier brace seems to hold", "{x;rm${IFS}-rf${IFS}.claude/a,b/../sta{b},te}"],
    ["a bracket class that a brace after the word seems to divide", "rm -rf .claude/s[{t,x]ate }"],
    ["the same after a metacharacter", "f() { rm -rf .claude/s[{t,x]ate;}; f"],
    ["the same with a quoted metacharacter in the class", "f() { rm -rf .claude/s[{t,';'x]ate;}; f"],
    ["a parent segment that a brace after the word seems to divide", "rm -rf .claude/{a/b,c/../../state }"],
    ["a bracket class with a metacharacter", "rm -rf .claude/s[';'t]ate"],
    ["a group on either side of a comma in a dense word", `rm -rf ${"{a,b},".repeat(12)}x/../.claude/sta{te,x}`],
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
    ["the same with blanks that the inner shell reads as text", "bash -c 'rm -rf .claude/sta{te/x\\ y,te/z\\ w}'"],
  ])("blocks %s", (_label, command) => {
    expect(stateDecision(command)).toBe("block");
  });

  it("a word is read with its quoted braces live and as text, and holds no mark of the reading", () => {
    expect(new Set(wordViews("sta{'{',te}"))).toEqual(new Set(["sta{", "sta{te", "state"]));
    expect(wordViews("'{a}'")).toEqual(["{a}"]);
    expect(wordViews("'a b,c'")).toEqual(["a b,c"]);
    expect(wordViews('"a\\"{b"')).toEqual(['a"{b']);
    expect(wordViews("$'a\\x7bb'")).toEqual(["a{b"]);
    expect(wordViews('"${x:-a}{b"')).toEqual(["a{b"]);
  });
});

describe("a bracket class is read as bash reads it, wherever its parts come from", () => {
  // Each of these is `.claude/state` or `.loom` to bash 5.3, in a directory that holds them.
  it.each([
    ".claude/[,s{],x}tate", ".claude/[,{s],x}tate", ".claude/[,s{x,]}tate", ".claude/s[{],x},t]ate", ".claude/s{[,x}t,x]ate",
    ".claude/{Y..a..2}s,x]tate", ".claude/s{Y..a..2}t,x]ate", ".claude/[s,{Y..a..2}tate", ".claude/[!,]tate", ".claude/s[a-z,]ate",
    ".claude/s[]t,]ate", ".claude/s[]t]ate", ".claude/[!],]tate", ".claude/s[^]]ate", ".lo[],o]m", ".loo[],m]",
    ".claude/s[[:alpha:]]ate", ".claude/s[[:alpha:],x]ate", ".claude/s[[.t.],x]ate", ".claude/s[x[:t]ate", ".claude/s[[:t]ate", ".claude/s[t[:]ate",
    ".claude/s[{t,x},]ate", ".claude/s[\\!-u]ate",
    ".claude/s[taxa]ate", ".claude/s[t..]ate", ".claude/s[[axat]ate",
    ".claude/s[x\\],t]ate", ".claude/s[x']',t]ate", ".claude/s[\\!t]ate", ".claude/s[\\^t]ate", ".claude/s[t\\-a]ate",
  ])("blocks rm -rf %s", (word) => {
    expect(stateDecision(`rm -rf ${word}`)).toBe("block");
  });

  it.each([
    "build/s[t,x]ate", ".claude/s[a,b]ate", ".claude/s[!t,]ate", ".claude/s[z-a]ate", ".claude/s[t,x", ".claude/s[t/]ate",
  ])("allows rm -rf %s", (word) => {
    expect(stateDecision(`rm -rf ${word}`)).toBe("allow");
  });

  it("a quoted dash of a name is a dash, in a class and beside one", () => {
    const DIRS = [["tmp", "claude-runs"]];
    expect(names("rm -rf /tmp/claude[\\-x]runs", "guarded", DIRS)).toBe(true);
    expect(names("rm -rf /tmp/claude[\\!\\-]runs", "guarded", DIRS)).toBe(true);
    expect(names("rm -rf /tmp/claude-r[\\!-u]ns", "guarded", DIRS)).toBe(true);
    expect(names("rm -rf /[tx]mp/'claude-'{'{',runs}", "guarded", DIRS)).toBe(true);
    expect(names("rm -rf '/tmp/claude-'{'{',runs}/[xy]", "/tmp/claude-runs")).toBe(true);
    expect(names("rm -rf /[tx]mp/'claude-'{'{',run}", "guarded", DIRS)).toBe(false);
  });

  it("a leading dot is matched by a class that lists it", () => {
    expect(stateDecision("rm -rf [],.]loom")).toBe("block");
    expect(stateDecision("rm -rf [],x]loom")).toBe("allow");
  });
});

describe("braces that bash 5.2 drops and bash 5.3 keeps", () => {
  it.each([
    ["around a deeper group", "rm -rf .claude/sta{te/x..y{,}}"],
    ["that begins the name", "rm -rf .clau{de/state/x..y{,}}"],
    ["around a quoted comma", "rm -rf .l{oom/a..'b,'}"],
    ["around a quoted comma and a quoted brace", "rm -rf .l{oom/a..'b,{'}"],
  ])("blocks a name %s", (_label, command) => {
    expect(stateDecision(command)).toBe("block");
  });

  it("do not keep the group around them from ending", () => {
    expect(stateDecision("rm -rf {,.,{a}..{{b,c}}}loom")).toBe("block");
  });

  it("are read both ways", () => {
    expect(new Set(expandBraces("a{b..{c,d}}e"))).toEqual(new Set(["ab..ce", "ab..de", "a{b..ce", "a{b..de", "ab..c}e", "ab..d}e", "a{b..c}e", "a{b..d}e"]));
    expect(names("a{b..'c,'}d", "ab")).toBe(true);
    expect(names("a{bb..c}d", "ab")).toBe(false);
    expect(names("a{b{c,d}}e", "ab")).toBe(false);
  });
});

describe("a {} is text where bash begins to read", () => {
  it.each([
    ["at the start of a word", "rm -rf {}/../.l{x..},o}?m"],
    ["after a metacharacter", "ls >{}/../.l{x..},o}?m"],
    ["after a group", "rm -rf .claude/{a,b}{}/../sta{x..},t}?"],
    ["but not when a quote stands in it", "rm -rf {''}a,,b}.l*"],
    ["but not after a comma", "rm -rf .claude/s[t,{}1,x],'a b{}''{'[a,b]}ate"],
  ])("%s", (_label, command) => {
    expect(stateDecision(command)).toBe("block");
  });
});

it("a redirect's target is read without a mark for what was quoted", () => {
  expect(normalizeShellSpan("'a{b' c", 0)).toEqual({ value: "a{b", end: 5 });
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

describe("a parent segment with nothing to fold stays", () => {
  const LOOM = [[".loom"]];

  it.each(["rm ../.l*", "rm ../../.l*", "rm /../.l*", "rm x/../../.l*"])("%s names no directory here", (command) => {
    expect(names(command, "guarded", LOOM)).toBe(false);
  });

  it.each(["rm x/../.l*", "rm ./x/../.l*", "rm x/y/../../.l*", "rm .//x/.//../.l*"])("%s names it once folded", (command) => {
    expect(names(command, "guarded", LOOM)).toBe(true);
  });
});

describe("a path is read as written and folded", () => {
  it("names what it passes through, and what it reaches", () => {
    expect(names("rm -rf .claude/state/../../x", ".claude/state")).toBe(true);
    expect(names("rm -rf x/../tmp/./run", "/tmp/run")).toBe(true);
  });
});

describe("the groups of separate words do not multiply", () => {
  const SIMULATION = `
const lamps = [{ id: 'hall', level: 40 }, { id: 'desk', level: 70 }, { id: 'porch', level: 10 }];
const step = ({ id, level }, { evening, away }) => ({ id, level: away ? 0 : evening ? Math.min(level, 30) : level });
const cases = [{ evening: true, away: false }, { evening: false, away: false }, { evening: false, away: true }];
for (const mode of cases) { const next = lamps.map((lamp) => step(lamp, mode)); console.log({ mode, next }); }
`;

  it.each<[string, string]>([
    ["an inline script full of object literals", `node -e "${SIMULATION}"`],
    ["a script of many functions", `node -e "${Array.from({ length: 30 }, (_, index) => `function f${index}() { g({ a: 0, b: 2 }); }`).join(" ")}"`],
    ["the same script from a here-document", `node - <<'EOF'${SIMULATION}EOF`],
    ["minified code", `node -e '${"function f(){g({a:0,b:2},{c:1,d:2})};".repeat(30)}'`],
    ["an array of objects without a blank", `curl -d '${JSON.stringify(Array.from({ length: 40 }, (_, id) => ({ id, tags: [1, 2], meta: {}, on: true })))}' localhost`],
    ["a method call on an array of objects", `node -e 'var r=[${Array.from({ length: 12 }, (_, a) => `{a:${a},b:2}`).join(",")}].map(x=>x.a);'`],
    ["calls with objects after an array", `node -e '${"[1,2].map(f);g({a:0,b:2},{c:1,d:2},{e:1,f:2});".repeat(10)}'`],
    ["a sed script whose comma stands before a pattern", "sed 's,.*/,,' names.txt > bases.txt"],
    ["a sed script whose comma stands after a pattern", "sed -i -E 's/(.*, function)/\\1/' names.txt"],
    // A word that begins at a blank in one object reads on through the next ones, outside the braces that hold them all.
    ["a report of many findings as one line of JSON", `echo '${JSON.stringify({
      findings: Array.from({ length: 12 }, (_, line) => ({ severity: "advisory", file: "src/a.ts", line, claim: "reads f(a) twice", reason: "Say it once." })),
    })}' > report.json`],
    ...["write it as ctx({ panel = { kind = \"file\" }, path = \"a\" }), as in m[a,b] and x[0].", "it reads args[0]", "and so on..."]
      .map((reason): [string, string] => [`the same where a finding ends in ${reason}`, `echo '${JSON.stringify({
        findings: Array.from({ length: 12 }, (_, line) => ({ severity: "advisory", file: "src/a.ts", line, claim: "m[a,b] is read twice", reason })),
      })}' > report.json`]),
    ["a function that takes many objects apart", `node -e "function f(g) { ${"const {a, b} = g(); ".repeat(9)}return [a, b]; }"`],
    ["one line of JSON whose only blank is near its end", `echo '{${Array.from({ length: 9 }, (_, index) => `"k${index}":{"x":1,"y":2},`).join("")} "z":1}' > a.json`],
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
    expect(expandBraces("a/../s[t,x]ate b")).toEqual(["a/../s[t,x]ate b"]);
    expect(names("rm {a,b}".repeat(9), "guarded")).toBe(false);
    expect(names(`rm ${"{a,b},".repeat(9)}`, "guarded")).toBe(false);
    expect(names(`rm ${"{a,b}".repeat(9)}`, "guarded")).toBe(true);
  });

  const pairs = (count: number): string => Array.from({ length: count }, (_, index) => `w${index}{1..16}{1..16}`).join(" ");

  it("a text whose words are too many for the budget counts as a reference", () => {
    const spentOn = (text: string): number => {
      const budget = { charactersLeft: 100_000_000 };
      expect(names(text, "guarded", [], budget)).toBe(false);
      return 100_000_000 - budget.charactersLeft;
    };
    for (const text of ["a line of plain words", "cp {a,b}{c,d} {e f,g}", pairs(3)]) {
      expect(names(text, "guarded", [], { charactersLeft: spentOn(text) }), text).toBe(false);
      expect(names(text, "guarded", [], { charactersLeft: spentOn(text) - 1 }), text).toBe(true);
    }
  });

  it("all that one decision asks spends from one budget", () => {
    const budget = { charactersLeft: 100_000_000 };
    const scope = guardScope(literalFields(LOCATIONS), "explicit-only", budget);
    expect(scope.guardedState(pairs(3))).toBe(false);
    const spent = 100_000_000 - budget.charactersLeft;
    expect(scope.protectedDir(pairs(3))).toBe(false);
    expect(budget.charactersLeft).toBe(100_000_000 - 2 * spent);
    budget.charactersLeft = 0;
    expect(scope.guardedState("ls")).toBe(true);
    expect(scope.protectedDir("ls")).toBe(true);
  });

  it("a text is read once for each of its three substitution views, and twice when it holds a brace", () => {
    const spentOn = (text: string): number => {
      const budget = { charactersLeft: 1_000_000 };
      expect(names(text, "guarded", [], budget)).toBe(false);
      return 1_000_000 - budget.charactersLeft;
    };
    const plain = spentOn("x".repeat(10_000));
    expect(plain).toBeGreaterThan(3 * 4 * 10_000);
    expect(plain).toBeLessThan(8 * 4 * 10_000);
    expect(spentOn(`'{'${"x".repeat(10_000)}`)).toBeGreaterThan(1.9 * plain);
  });

  // A reading that takes cubic time needs more than a minute for these, and the test's own time limit fails it.
  it.each(["/[,a", "[", "[[:", "[:a", "x[a]", "[1,2],", "{},", "/../,", ";a/../b"])(
    "12,000 characters of %s do not keep the guard reading", (piece) => {
      expect(stateDecision(`rm -rf .loom; echo ${piece.repeat(12_000 / piece.length)}`)).toBe("block");
    });

  it("a class that stays open is read on without its length, and none reaches over a slash", () => {
    const enoughForOnePass = { charactersLeft: 20_000_000 };
    expect(names(`echo [${'"ab",'.repeat(4_000)}`, "guarded", [], { ...enoughForOnePass })).toBe(false);
    expect(names(`echo ${'["a/b",'.repeat(4_000)}`, "guarded", [], { ...enoughForOnePass })).toBe(false);
  });

  it("a reading past its budget stops there", () => {
    const nested = `${"{a, ".repeat(50_000)}${"}".repeat(50_000)}`;
    for (const text of [nested, ...["{[,x},", "[,", "{a,[", "{a, ", "{},"].map((piece) => piece.repeat(100_000 / piece.length))]) {
      expect(names(`echo ${text}`, "guarded", [], { charactersLeft: 3_000_000 }), text.slice(0, 12)).toBe(true);
    }
  });

  it("each step of a reading is charged", () => {
    const budget = { charactersLeft: 10_000_000 };
    expect(names(",".repeat(1_000), "guarded", [], budget)).toBe(false);
    expect(10_000_000 - budget.charactersLeft).toBeGreaterThan(1_000 * 128);
  });

  it("a word that ends inside a group counts as a reference when its own groups are too many", () => {
    expect(names(`{a/../${"{b,c},".repeat(9)}d e}`, "guarded")).toBe(true);
    expect(names(`{a/../${"{b,c},".repeat(7)}d e}`, "guarded")).toBe(false);
  });

  it("a word with several {} is read a second time once", () => {
    const text = "{},}".repeat(6);
    const enough = { charactersLeft: 1_000_000 };
    expect(names(text, "guarded", [], enough)).toBe(false);
    expect(1_000_000 - enough.charactersLeft).toBeLessThan(55_000);
  });

  it("one long list is no product", () => {
    expect(names(`cp src/{${Array.from({ length: 1_000 }, (_, index) => `f${index}`).join(",")}}.ts dist`, "guarded")).toBe(false);
  });

  const optional = (count: number): string => Array.from({ length: count }, (_, index) => `${"$"}{v${index}+a}`).join(" ");

  it("optional parameters fail closed past their own bound, and past what the budget affords", () => {
    expect(names(`echo ${optional(8)}`, "guarded")).toBe(false);
    expect(names(`echo ${optional(9)}`, "guarded")).toBe(true);
    expect(names(`echo ${optional(8)}`, "guarded", [], { charactersLeft: 50_000 })).toBe(true);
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

describe("a brace word in text bash may not parse", () => {
  it.each([
    ["a backtick", "ls; echo a/{b,c}`; rm d"], ["a substitution", "ls; echo a/{b,c}$(rm d"], ["a parameter", "ls; echo a/{b,c}${x; rm d"],
  ])("is not written out where it leaves %s open, which it would close by standing twice", (_what, command) => {
    expect(isUnspelled(command)).toBe(true);
  });

  it("does not end where a backtick in its group is left open", () => expect(plainReading("echo {a,`rm d,e}").kind).toBe("unreadable"));
});

describe("a guarded directory whose name holds a blank", () => {
  const DIRS = [["my plans", "state"]];

  it("is found by the text that spells it, and by a group that completes it", () => {
    expect(names("rm -rf 'my plans/state'", "my plans/state", DIRS)).toBe(true);
    expect(names("rm -rf 'my plans'/sta{te,x}", "my plans/state", DIRS)).toBe(true);
    expect(names("rm -rf 'my plans'/sta{'{',te}", "my plans/state", DIRS)).toBe(true);
    expect(names("rm -rf 'my plan'/sta{te,x}", "my plans/state", DIRS)).toBe(false);
  });
});
