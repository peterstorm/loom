/**
 * core/shell-command-head (loom#286, ADR-0120): the head walker reads a
 * segment's head once and cuts its argument words one of two ways
 * (`WordCut`). The cuts differ only where they must — a `${…}` span, a brace
 * expansion or a paren stays one word as bash splits it, and the head
 * judgment keeps no quotes — so these properties hold them together everywhere
 * else: the same head, the same prefix, and the same words once one quote
 * layer is off. A builtin reached through a wrapper (`command -p cd`, `time cd`)
 * reads the same words, in either cut, as the builtin reached directly.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { analyzeCommandHead, resolvedCommand, unquote, type WordCut } from "../../src/core/shell-command-head";
import { commandLine } from "../fixtures/guard-differential/corpus";

const CUTS: readonly WordCut[] = ["head-judgment", "as-bash-splits"];

/** A plain word, or one quoted whole or in part: no brace, paren, `$`, glob or redirect. */
const plainWord = fc.oneof(
  fc.stringMatching(/^[a-z0-9_./-]{1,8}$/),
  fc.stringMatching(/^[a-z0-9_./ -]{0,8}$/).map((text) => `'${text}'`),
  fc.stringMatching(/^[a-z0-9_./ -]{0,8}$/).map((text) => `"${text}"`),
  fc.tuple(fc.stringMatching(/^[a-z0-9_./-]{1,4}$/), fc.stringMatching(/^[a-z0-9_./-]{0,4}$/)).map(([a, b]) => `${a}'${b}'`),
);

/** A head that is no compound keyword, wrapper or interpreter. */
const plainHead = fc.constantFrom("ls", "cat", "rm", "cd", "pushd", "grep", "x");

const plainLine = fc.tuple(fc.option(fc.constantFrom("X=1 ", "Y=a Z=b "), { nil: "" }), plainHead, fc.array(plainWord, { maxLength: 5 }))
  .map(([prefix, head, words]) => `${prefix}${[head, ...words].join(" ")}`);

describe("the two cuts of a command's words", () => {
  it("read the same head and prefix, or no command, on any line", () => {
    fc.assert(fc.property(commandLine, (line) => {
      const [judged, split] = CUTS.map((cut) => analyzeCommandHead(line, cut));
      expect(judged === null).toBe(split === null);
      if (judged === null || judged === undefined || split === null || split === undefined) return;
      expect(judged.head).toBe(split.head);
      expect(judged.prefixed).toBe(split.prefixed);
      expect(judged.cut).toBe("head-judgment");
      expect(split.cut).toBe("as-bash-splits");
    }), { numRuns: 2000 });
  });

  it("agree word for word, one quote layer off, where no word holds a brace, paren or expansion", () => {
    fc.assert(fc.property(plainLine, (line) => {
      const judged = analyzeCommandHead(line, "head-judgment");
      const split = analyzeCommandHead(line, "as-bash-splits");
      expect(judged).not.toBeNull();
      expect(split?.args.map(unquote)).toEqual(judged?.args);
    }), { numRuns: 1000 });
  });

  it("keep a `${…}` span and a brace expansion one word only as bash splits them", () => {
    expect(analyzeCommandHead("cd ${PWD}/x", "as-bash-splits")?.args).toEqual(["${PWD}/x"]);
    expect(analyzeCommandHead("cd {a,b}", "as-bash-splits")?.args).toEqual(["{a,b}"]);
    expect(analyzeCommandHead("cd '/tmp/x'", "as-bash-splits")?.args).toEqual(["'/tmp/x'"]);
    expect(analyzeCommandHead("cd '/tmp/x'", "head-judgment")?.args).toEqual(["/tmp/x"]);
  });

  it.each<[string, string, readonly string[]]>([
    ["bash<f", "bash", []], ["bash<<<'a b' x.sh", "bash", ["x.sh"]], ["bash 3<f x.sh > g", "bash", ["x.sh"]], ["b3<f a", "b3", ["a"]], ["$x<f", "$x", []],
    ["{fd}<f bash a", "bash", ["a"]], ["2>/dev/null bash", "bash", []], ["< f bash", "bash", []],
    ["( bash )", "bash", []], ["( bash a )", "bash", ["a"]], ["{ bash }", "bash", []],
  ])("read past a redirect and the end of a compound: %s", (line, head, args) => {
    for (const cut of CUTS) expect(analyzeCommandHead(line, cut), cut).toMatchObject({ head, args });
  });
});

describe("a builtin reached through a wrapper", () => {
  /** Wrappers that run the builtin (or a program of its name) with the same words. */
  const wrapper = fc.constantFrom("time", "time -p", "command", "command -p", "builtin", "nice", "nice -n 5", "sudo", "env");

  it.each(CUTS)("reads the same %s words as the builtin reached directly", (cut) => {
    fc.assert(fc.property(wrapper, fc.array(plainWord, { maxLength: 4 }), (prefix, words) => {
      const rest = words.join(" ");
      const direct = analyzeCommandHead(`cd ${rest}`, cut);
      const wrapped = analyzeCommandHead(`${prefix} cd ${rest}`, cut);
      const resolved = wrapped === null ? null : resolvedCommand(wrapped);
      expect(resolved?.head).toBe("cd");
      expect(resolved?.cut).toBe(cut);
      expect(resolved?.args).toEqual(direct?.args);
    }), { numRuns: 300 });
  });
});

/**
 * #315: a redirect is a word that opens, after an optional fd number, with an
 * UNQUOTED operator. Both cuts consume it with its target, however its target
 * is quoted (`<<<'a b'`), and keep a quoted `<`/`>` as the word text it is —
 * the program of `perl -e '<STDIN>'` is an argument.
 */
describe("both cuts read a redirect by its unquoted operator", () => {
  it.each<[string, readonly string[]]>([
    ["cat <<<'a b'", []],
    ["cat 2>'/tmp/a b' x", ["x"]],
    ["cat &>'o u t' x", ["x"]],
    ["cat 2>&1 x", ["x"]],
    ["perl -e '<STDIN>'", ["-e", "<STDIN>"]],
    ["node -e \">1\" x", ["-e", ">1", "x"]],
    ["echo a'<'b", ["a'<'b"]],
  ])("%j has the arguments %j", (line, args) => {
    expect(analyzeCommandHead(line, "head-judgment")?.args).toEqual(args);
    expect(analyzeCommandHead(line, "as-bash-splits")?.args.map(unquote)).toEqual(args);
  });

  const target = fc.stringMatching(/^[a-z0-9 ./]{1,8}$/).map((text) => `'${text}'`);
  const operator = fc.constantFrom("<", ">", ">>", "2>", "&>", "<<<", "1>");

  it("drops a fused redirect with any quoted target, and keeps every other word", () => {
    fc.assert(fc.property(fc.array(plainWord, { maxLength: 3 }), operator, target, fc.array(plainWord, { maxLength: 3 }), (before, op, quoted, after) => {
      const plain = analyzeCommandHead(["cat", ...before, ...after].join(" "), "head-judgment")?.args;
      const redirected = analyzeCommandHead(["cat", ...before, `${op}${quoted}`, ...after].join(" "), "head-judgment")?.args;
      expect(redirected).toEqual(plain);
    }), { numRuns: 500 });
  });
});
