/**
 * core/shell-match-views — a bracket expression matches what bash's does.
 *
 * A reversed range (`[t-r]`) once threw in the regex engine, and the guard
 * read the throw as "matches anything": a quoted `sed` script holding
 * `['output-read', false]` was refused as a glob over `/tmp` (#315). A
 * reversed range is an empty range in bash, not a malformed class. The
 * property pins `segmentGlobMatches` to bash's own `case` matching over
 * generated bracket expressions, ranges reversed or not, negated or not.
 */
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { execFileSync } from "node:child_process";
import {
  foldedPaths as foldedPathsWithin,
  readingBudget,
  segmentGlobMatches as segmentGlobMatchesWithin,
  type LeadingDotPolicy,
} from "../../src/core/shell-match-views";
import { OPAQUE_PART, renderWordParts } from "../../src/core/shell-word-parts";
import { MODERN_BASH } from "../fixtures/modern-bash";

const foldedPaths = (path: string) => foldedPathsWithin(path, readingBudget());
const segmentGlobMatches = (glob: string, literal: string, policy: LeadingDotPolicy): boolean =>
  segmentGlobMatchesWithin(glob, literal, policy, readingBudget());

/** Characters a body and a literal are drawn from: none is a quote, `]`, `/` or `.`. */
const MEMBER = fc.constantFrom("a", "b", "r", "s", "t", "-", ",", " ");

/** A bracket body: a member list, optionally negated. A negation is never the
 *  whole body (`[!]` is not a bracket expression in bash; it is the text). */
const BODY = fc.tuple(fc.constantFrom("", "!", "^"), fc.array(MEMBER, { minLength: 1, maxLength: 6 }))
  .map(([negation, members]) => `${negation}${members.join("")}`);

const GLOB = fc.tuple(fc.constantFrom("", "a", "s"), BODY, fc.constantFrom("", "t", "*"))
  .map(([before, body, after]) => `${before}[${body}]${after}`);

const LITERAL = fc.array(fc.constantFrom("a", "b", "r", "s", "t", "-", ",", " "), { minLength: 1, maxLength: 3 })
  .map((characters) => characters.join(""));

/** Bash's verdict on each (glob, literal) pair, from one `case` per pair. */
const bashMatches = (pairs: readonly (readonly [string, string])[]): readonly boolean[] => {
  const script = [
    'm() { case "$1" in $2) echo 1;; *) echo 0;; esac; }',
    ...pairs.map(([glob, literal]) => `m '${literal}' '${glob}'`),
  ].join("\n");
  return execFileSync(MODERN_BASH ?? "bash", ["-c", script], { encoding: "utf-8", env: { ...process.env, LC_ALL: "C" } })
    .trim().split("\n").map((line) => line === "1");
};

describe.skipIf(MODERN_BASH === null)("segmentGlobMatches reads a bracket expression as bash does", () => {
  it("agrees with bash's case matching, reversed ranges included", () => {
    fc.assert(
      fc.property(fc.array(fc.tuple(GLOB, LITERAL), { minLength: 1, maxLength: 40 }), (pairs) => {
        const expected = bashMatches(pairs);
        pairs.forEach(([glob, literal], index) => {
          expect(segmentGlobMatches(glob, literal, "explicit-only"), `${JSON.stringify(literal)} against ${glob}`)
            .toBe(expected[index]);
        });
      }),
      { numRuns: 40 },
    );
  });
});

describe("a reversed range is empty", () => {
  it.each([
    ["the range's endpoints", "[t-r]", ["t", "r", "s"], false],
    ["beside other members", "[at-r]", ["a"], true],
    ["negated, everything else", "[!t-r]", ["t", "r", "s"], true],
    ["the class #315 tripped on", "['output-read', false]", ["tmp", "claude-subagents"], false],
  ] as const)("%s", (_label, glob, literals, matches) => {
    for (const literal of literals) expect(segmentGlobMatches(glob, literal, "explicit-only"), literal).toBe(matches);
  });
});

describe("every path a path may be once its dots are folded", () => {
  const printed = renderWordParts([OPAQUE_PART]);

  it.each<[string, readonly string[]]>([
    ["a/b", ["a/b"]],
    ["a/./b/../c", ["a/c"]],
    ["../a/../../b", ["../../b"]],
    ["a/../b", ["/b"]],
    ["/a/../../b", ["/../b"]],
    ["a//b", ["a/b"]],
    ["./a", ["./a"]],
    ["a/.*/b", ["a/.*/b", "/b"]],
    ["a/*/b", ["a/*/b"]],
  ])("%s", (path, folded) => expect(foldedPaths(path)).toEqual(folded));

  it("a printed segment before a name is itself, or as many parents as there are above it", () => {
    expect(foldedPaths(`/a/b/${printed}/c`)).toEqual([`/a/b/${printed}/c`, "/a/c", "/c"]);
    expect(foldedPaths(`a/.${printed}/c`)).toEqual([`a/.${printed}/c`, "/c"]);
    expect(foldedPaths(`../${printed}/c`)).toEqual([`../${printed}/c`]);
    expect(foldedPaths(`/a/${printed}/../c`)).toEqual(["/a/c", "/../c"]);
  });

  it("one with nothing named after it is only itself", () => {
    for (const path of [`/a/${printed}`, `/a/${printed}/*`, `/a/${printed}/.`, `/a/${printed}x/b`]) expect(foldedPaths(path)).toEqual([path.replace(/\/\.$/, "")]);
  });

  it("fails closed past its bound, and not before", () => {
    const path = (count: number): string => `${`a/${printed}/`.repeat(count)}b`;
    expect(foldedPaths(path(6))).not.toBeNull();
    expect(foldedPaths(path(40))).toBeNull();
  });
});
