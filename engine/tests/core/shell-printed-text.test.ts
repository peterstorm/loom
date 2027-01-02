/**
 * core/shell-printed-text: what `echo` and `printf` print of their words. The properties take bash as the judge: a text
 * the module gives is the one bash prints, and what it cannot tell it calls unread.
 */
import { execFileSync } from "node:child_process";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { readingBudget } from "../../src/core/shell-match-views";
import { printedBy } from "../../src/core/shell-printed-text";
import { quoteShellArgument } from "../../src/core/shell-quoting";
import { MODERN_BASH } from "../fixtures/modern-bash";

const printed = (head: string, words: readonly string[]) => printedBy(head, words, readingBudget());
const texts = (head: string, ...words: readonly string[]): readonly string[] =>
  printed(head, words).map((one) => (one.kind === "text" ? one.text : `UNREAD ${one.reason}`));
const isUnread = (head: string, ...words: readonly string[]): boolean => printed(head, words).some(({ kind }) => kind === "unread");

/** What bash prints for each command, from one shell. */
const bashPrints = (commands: readonly string[]): readonly string[] =>
  execFileSync(MODERN_BASH ?? "bash", ["-c", commands.map((command) => `${command} 2>/dev/null; builtin printf '\\001'`).join("\n")],
    { encoding: "utf-8", env: { ...process.env, LC_ALL: "C.UTF-8" } })
    // `%c` prints a NUL for an empty word, and the shell that reads it drops it.
    .replaceAll("\u0000", "").split("\u0001").slice(0, commands.length);

describe.skipIf(MODERN_BASH === null)("a text it gives is what bash prints", () => {
  const FORMAT = fc.array(fc.constantFrom("%s", "%s", "%b", "%c", "%d", "%i", "%%", "%5s", "%-4s", "%.2s", "%6.1s", "%x", "%o", "%u", "%e", "%+d", "%05d",
    "%*s", "%z", "%", "\\n", "\\t", "\\\\", "\\x41", "\\101", "\\0101", "\\u42", "\\\"", "\\'", "\\?", "\\c", "\\z", " ", "rm", "-", "/a"), { minLength: 1, maxLength: 6 })
    .map((parts) => parts.join("")).filter((format) => !format.startsWith("-"));
  const WORD = fc.array(fc.constantFrom("a", "b c", "7", "-3", "010", "0x1f", "\\n", "\\0101", "\\101", "\\x42", "\\c", "\\\"", "\\'", "\\q", "\\\\", "'", '"', "%s", "", "/x", "."), { maxLength: 3 })
    .map((parts) => parts.join(""));
  /** A format and its words. A `*` takes a word for its width, and bash prints that many blanks: a number of four digits,
   *  joined of small ones, would outgrow the buffer the test reads from (`a wide width from a word` has one). */
  const CASE = fc.tuple(FORMAT, fc.array(WORD, { maxLength: 5 }))
    .filter(([format, words]) => !format.includes("*") || !words.some((word) => /\d{4}|0x[\da-f]{4}/.test(word)));

  it("property: printf, for any format and any number of words", () => {
    let told = 0;
    fc.assert(fc.property(fc.array(CASE, { minLength: 40, maxLength: 80 }), (cases) => {
      const words = cases.map(([format, args]) => [format, ...args].map(quoteShellArgument));
      const bash = bashPrints(words.map((all) => `builtin printf ${all.join(" ")}`));
      words.forEach((all, index) => {
        const given = printed("printf", all);
        if (given.some(({ kind }) => kind === "unread")) return;
        told++;
        expect(given.map((one) => (one.kind === "text" ? one.text : "")), all.join(" ")).toEqual([bash[index]]);
      });
    }), { numRuns: 30 });
    // Most formats are told, so the property is not held by calling everything unread.
    expect(told).toBeGreaterThan(400);
  });

  it("property: what %q prints is the word again to a shell", () => {
    fc.assert(fc.property(fc.array(WORD, { minLength: 20, maxLength: 40 }), (words) => {
      const quoted = words.map((word) => texts("printf", "%q", quoteShellArgument(word))[0]);
      expect(bashPrints(quoted.map((word) => `builtin printf %s ${word}`))).toEqual(words);
    }), { numRuns: 15 });
  });

  it("property: echo prints one of the texts, whatever options it is given", () => {
    const OPTION = fc.constantFrom("-n", "-e", "-E", "-ne", "-nE", "-eE", "-x");
    fc.assert(fc.property(fc.array(fc.tuple(fc.array(OPTION, { maxLength: 2 }), fc.array(WORD, { maxLength: 4 })), { minLength: 40, maxLength: 80 }), (cases) => {
      const words = cases.map(([options, args]) => [...options, ...args].map(quoteShellArgument));
      const bash = bashPrints(words.map((all) => `builtin echo ${all.join(" ")}`));
      // The line's end that `echo` prints after its words is not part of what is given.
      words.forEach((all, index) => expect(texts("echo", ...all).flatMap((text) => [text, `${text}\n`]), all.join(" ")).toContain(bash[index]));
    }), { numRuns: 30 });
  });
});

describe("what printf puts in a variable is its format and words, behind its options", () => {
  const OPTIONS: readonly (readonly string[])[] = [["-v", "x"], ["-vx"], ["'-vx'"], ['"-v"', "x"], ["-v", "x", "--"], ["-vx", "--"], ["-vy", "-v", "x"], ["-v", "y", "-vx"]];

  it.each(OPTIONS.map((options) => [options.join(" "), options] as const))("printf %s", (_name, options) => {
    expect(texts("printf", ...options, "'rm %s;'", "a", "b")).toEqual(["rm a;rm b;"]);
  });

  it.skipIf(MODERN_BASH === null)("as bash has it", () => {
    expect(bashPrints(OPTIONS.map((options) => `x=; builtin printf ${options.join(" ")} 'rm %s;' a b; builtin printf %s "$x"`))).toEqual(OPTIONS.map(() => "rm a;rm b;"));
  });
});

describe("printf uses its format again until no word is left", () => {
  it.each([
    ["each word on a line of its own", ["'%s\\n'", "true", "'rm a'"], "true\nrm a\n"],
    ["words that a format puts together", ["'%s %s\\n'", "rm", "a", "rm", "b"], "rm a\nrm b\n"],
    ["a last round with a word too few", ["'%s %s;'", "rm", "a", "ls"], "rm a;ls ;"],
    ["text around the words", ["'rm %s\\n'", "a", "b"], "rm a\nrm b\n"],
    ["a format without a place for a word", ["'rm a\\n'", "b", "c"], "rm a\n"],
    ["no word at all", ["'rm %s'"], "rm "],
    ["words with escapes", ["%b", "'rm\\x20a\\nls'"], "rm a\nls"],
    ["a word that ends the output", ["%b", "'rm a\\cb'", "c"], "rm a"],
    ["-- before the format", ["--", "%s", "a"], "a"],
    ["a word the shell completes, as it is written", ["'%s\\n'", '"rm $x"'], "rm $x\n"],
    ["one in the place of a number or of a quoted word", ["'%d;%q;'", '"$x"', '"$y"'], "$x;$y;"],
    ["numbers below nothing", ["'%d %i;'", "-3", "-4"], "-3 -4;"],
    ["quoted words, one after the other", ["'%q;'", "a", "b"], "'a';'b';"],
  ] as const)("%s", (_name, words, text) => expect(texts("printf", ...words)).toEqual([text]));
});

describe("a format that cannot be told is unread", () => {
  it.each([
    ["one the shell completes, with words to print", ['"$format"', "a"]],
    ["one a substitution completes", ['"$(cat f)"', "a"]],
    ["a floating point number", ["%f", "1"]],
    ["a date", ["'%(%Y)T'", "1"]],
    ["a width from a word", ["'%*s'", "3", "a"]],
    ["a wide width from a word", ["'%*s'", "7010010", "a"]],
    ["a number that is none", ["%d", "0x1f"]],
    ["a number with a precision", ["%.3d", "7"]],
    ["a cut through a word the shell completes", ["%.2s", '"$x"']],
    ["one that bash rejects", ["%z", "a"]],
    ["one that prints without end", ["%2000000000s", "a"]],
    ["a byte beyond ASCII", ["'\\xc3\\xa6'"]],
  ] as const)("%s", (_name, words) => expect(isUnread("printf", ...words)).toBe(true));

  it("but not when no word could take part in it, or a quoted $ is text", () => {
    expect(texts("printf", '"rm $x\\n"')).toEqual(["rm $x\n"]);
    expect(texts("printf", "'%s $x\\n'", "a")).toEqual(["a $x\n"]);
    expect(texts("printf")).toEqual([]);
  });
});

describe("what is printed is bounded before it is built", () => {
  const long = "x".repeat(40_000);

  it("a long format for many words is unread, and as many words in a short one are not", () => {
    const words = Array.from({ length: 40_000 }, () => "a");
    expect(isUnread("printf", `'${long}%s'`, ...words)).toBe(true);
    expect(texts("printf", "'%s\\n'", ...words)[0]).toHaveLength(80_000);
    expect(texts("printf", "%s", long, long)[0]).toHaveLength(80_000);
  });

  it("and is paid for, until nothing is left to pay with", () => {
    const budget = { charactersLeft: 100 };
    expect(printedBy("printf", ["%40d", "1"], budget)).toHaveLength(1);
    expect(budget.charactersLeft).toBe(60);
    // Both of what echo may print.
    printedBy("echo", ["'a\\tb'"], budget);
    expect(budget.charactersLeft).toBe(53);
    expect(printedBy("ls", ["a"], budget)).toEqual([]);
    expect(budget.charactersLeft).toBe(53);
    printedBy("printf", ["%60d", "1"], budget);
    expect(printedBy("echo", ["a"], budget)).toEqual([]);
  });
});

describe("echo", () => {
  it("prints none of its options, and both what is written and what the escapes stand for unless told which", () => {
    expect(texts("echo", "'rm a'", "b")).toEqual(["rm a b"]);
    expect(texts("echo", "'rm\\x20a'")).toEqual(["rm\\x20a", "rm a"]);
    expect(texts("echo", "-e", "'rm\\x20a'")).toEqual(["rm a"]);
    expect(texts("echo", "-e", "-E", "'rm\\x20a'")).toEqual(["rm\\x20a"]);
    expect(texts("echo", "-ne", "'rm\\057a\\c'", "b")).toEqual(["rm/a"]);
    expect(texts("echo", "-x", "a", "-n")).toEqual(["-x a -n"]);
    expect(texts("echo", "-n")).toEqual([""]);
  });

  it("tells no byte that is no character: with -e it is all echo prints, without an option only another sh prints it, and with -E nobody does", () => {
    const UNREAD = "UNREAD it prints bytes the guard does not know";
    expect(texts("echo", "-e", "'\\0303'")).toEqual([UNREAD]);
    expect(texts("echo", "'\\0303'")).toEqual(["\\0303", UNREAD]);
    expect(texts("echo", "-E", "'\\0303'")).toEqual(["\\0303"]);
  });
});
