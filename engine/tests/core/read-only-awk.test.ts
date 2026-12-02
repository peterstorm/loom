/**
 * `isReadOnlyAwkInvocation` (loom#282): an awk program reads unless its text
 * can write a file or run a program. The classifier judges the program text
 * with no awk parser, so it refuses every program holding a character or name
 * that some write form needs (`>`, a lone `|`, `@`, `system`), and every
 * option or operand shape that could put a program it never saw in front of
 * awk (`-f`, `-i inplace`, `--source`, `-W`, an operand the shell completes
 * at runtime). Each refusal is pinned in the spellings awk accepts.
 */
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { awkProgramMayWrite, isReadOnlyAwkInvocation } from "../../src/core/read-only-awk";

/** Words given as their literal spellings; `null` stands for a word with a runtime part. */
const reads = (...words: readonly (string | null)[]): boolean => isReadOnlyAwkInvocation(words);

describe("isReadOnlyAwkInvocation — admissions", () => {
  it.each<readonly [string, readonly string[]]>([
    ["the issue's sum", ["awk", "-F\"", "{t+=$2} END {print t}"]],
    ["the issue's column", ["awk", "{print $1}"]],
    ["gawk", ["gawk", "{print $1}"]],
    ["mawk and nawk", ["mawk", "{print NF}"]],
    ["a fused field separator", ["awk", "-F:", "{print $1}", "/etc/passwd"]],
    ["a separate field separator", ["awk", "-F", ",", "{print $2}", "a.csv", "b.csv"]],
    ["an assignment option", ["awk", "-v", "n=3", "NR<=n"]],
    ["a fused assignment option", ["awk", "-vn=3", "NR<=n"]],
    ["the end of options", ["awk", "--", "{print}", "f"]],
    ["operand assignments and stdin", ["awk", "{print x}", "x=1", "-"]],
    ["logical or", ["awk", "$1 == \"a\" || $2 == \"b\""]],
    ["comparison operators other than >", ["awk", "$1 < 5 && $2 != 3 && $3 <= 4"]],
    ["getline from a file", ["awk", "BEGIN { while ((getline line < \"f\") == 1) n++; print n }"]],
    ["printf to stdout", ["awk", "{printf \"%s\\n\", $1}"]],
    ["an identifier that only contains system", ["awk", "{ subsystem = $1; system_x = 2; print subsystem }"]],
  ])("reads: %s", (_label, words) => {
    expect(reads(...words)).toBe(true);
  });
});

describe("isReadOnlyAwkInvocation — the program text may write", () => {
  it.each([
    ["print > file", "{print > \"f\"}"],
    ["print >> file", "{print >> \"f\"}"],
    ["printf > file", "{printf \"%s\", $0 > \"/dev/stderr\"}"],
    ["a comparison spelled with > (refused: awk reads `print $1 > 5` as a redirect)", "$1 > 5"],
    ["system()", "{system(\"rm x\")}"],
    ["system with a space before (", "BEGIN { system (\"rm x\") }"],
    ["system named in a string (an indirect call target)", "BEGIN { f = \"system\"; print f }"],
    ["an indirect call", "BEGIN { f = \"sys\" \"tem\"; @f(\"rm x\") }"],
    ["@include", "@include \"inplace\"\n{print}"],
    ["@load", "@load \"filefuncs\"\nBEGIN {print}"],
    ["a pipe to a command", "{print | \"sh\"}"],
    ["a command piped into getline", "BEGIN { \"date\" | getline d; print d }"],
    ["a gawk coprocess", "BEGIN { print \"x\" |& \"cat\" }"],
    ["a triple bar", "$1 ||| $2"],
  ])("refuses: %s", (_label, program) => {
    expect(awkProgramMayWrite(program)).toBe(true);
    expect(reads("awk", program)).toBe(false);
    expect(reads("gawk", program, "f")).toBe(false);
  });
});

describe("isReadOnlyAwkInvocation — options and operands that hide or replace the program", () => {
  it.each<readonly [string, readonly (string | null)[]]>([
    ["a program file", ["awk", "-f", "script.awk"]],
    ["a fused program file", ["awk", "-fscript.awk"]],
    ["a long program file", ["gawk", "--file=script.awk"]],
    ["in-place editing", ["gawk", "-i", "inplace", "{print}", "f"]],
    ["fused in-place editing", ["gawk", "-iinplace", "{print}", "f"]],
    ["awk -i inplace", ["awk", "-i", "inplace", "{print}", "f"]],
    ["--include", ["gawk", "--include=inplace", "{print}", "f"]],
    ["a gawk source option (mawk would run the next word)", ["gawk", "-e", "{print}"]],
    ["--source", ["gawk", "--source={print}"]],
    ["--exec", ["gawk", "-E", "x.awk"]],
    ["a loaded extension", ["gawk", "-l", "filefuncs", "{print}"]],
    ["pretty-print (writes awkprof.out)", ["gawk", "-o", "{print}"]],
    ["profile (writes awkprof.out)", ["gawk", "--profile", "{print}"]],
    ["dump variables (writes awkvars.out)", ["gawk", "-d", "{print}"]],
    ["the debugger", ["gawk", "-D", "{print}"]],
    ["mawk -W", ["mawk", "-W", "exec", "x.awk"]],
    ["a flag awks disagree on", ["awk", "-b", "{print}"]],
    ["a long alias of -F (mawk reads it as -W)", ["gawk", "--field-separator=:", "{print}"]],
    ["no program", ["awk", "-F:"]],
    ["a program the shell completes at runtime", ["awk", null, "f"]],
    ["a field separator the shell completes at runtime", ["awk", "-F", null, "{print}"]],
    ["an assignment the shell completes at runtime", ["awk", "-v", null, "{print}"]],
    ["an operand the shell completes at runtime (a permuting awk reads it as an option)", ["awk", "{print}", null]],
    ["an option-shaped operand", ["awk", "{print}", "-f"]],
    ["another command", ["sed", "{print}"]],
    ["a path-qualified awk", ["/usr/bin/awk", "{print}"]],
  ])("refuses: %s", (_label, words) => {
    expect(reads(...words)).toBe(false);
  });
});

/** Program text built from characters that can form no write: letters,
 *  digits, field references, arithmetic, comparisons other than `>`, braces,
 *  strings. */
const SAFE_CHARS = fc.constantFrom(
  ..."abcdefghijklmnopqrstuvwxyzNRF0123456789 $+-*/%=<!(){};,\"\n".split(""),
  "||", "&&", "print ", "printf ", "getline ", "END ", "BEGIN ",
);
const SAFE_PROGRAM = fc.array(SAFE_CHARS, { minLength: 1, maxLength: 40 }).map((parts) => parts.join(""));
/** One token some write form needs. */
const WRITE_TOKEN = fc.constantFrom(">", ">>", "|", "|&", "@", "system", " system(", "| getline");

describe("awkProgramMayWrite — properties", () => {
  it("admits every program over the safe alphabet that does not spell system", () => {
    fc.assert(fc.property(SAFE_PROGRAM, (program) => {
      fc.pre(!/\bsystem\b/.test(program));
      expect(awkProgramMayWrite(program)).toBe(false);
    }));
  });

  it("refuses every program holding a write token, wherever it sits", () => {
    fc.assert(fc.property(SAFE_PROGRAM, WRITE_TOKEN, SAFE_PROGRAM, (before, token, after) => {
      // `system` must stand as its own name to be the builtin; pad it.
      const program = `${before} ${token} ${after}`;
      expect(awkProgramMayWrite(program)).toBe(true);
      // After `--`: a program spelled like `-v…` would otherwise be read, as awk reads it, as an option.
      expect(isReadOnlyAwkInvocation(["awk", "--", program, "f"])).toBe(false);
    }));
  });
});
