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
