/**
 * `placeBodies` (core/shell-command-head) says which segment of a line each
 * substitution stands in, so a guard can judge it where that segment runs. The
 * place comes from the walk that found it, never from counting outputs: a text
 * cut from a line may already hold the output of one of the outer line's.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { placeBodies, viewedPipeChains } from "../../src/core/shell-command-head";
import { substitutionViews } from "../../src/core/shell-substitution";
import { OPAQUE_PART, renderWordParts } from "../../src/core/shell-word-parts";

const placed = (line: string) => {
  const views = substitutionViews(line);
  const { chains, unplaced } = placeBodies(viewedPipeChains(views), views);
  return { chains: chains.map((chain) => chain.map(({ bodies }) => bodies)), unplaced };
};

describe("the segment a substitution stands in", () => {
  it("is found for every form, in chains and in pipes", () => {
    expect(placed("echo $(a) `b` | cat <(c); ls && x \"$(d)\"")).toEqual({ chains: [[["a", "b"], ["c"]], [[]], [["d"]]], unplaced: [] });
  });

  it("is not shifted by an output that the text already holds", () => {
    const output = renderWordParts([OPAQUE_PART]);
    expect(placed(`echo ${output} ${output}; ls $(a); x`)).toEqual({ chains: [[[]], [["a"]], [[]]], unplaced: [] });
  });

  it("is none where the line is empty", () => {
    expect(placed("")).toEqual({ chains: [], unplaced: [] });
  });

  it("is its own for every substitution of a line, whatever the separators and the text between", () => {
    const segment = fc.record({
      before: fc.constantFrom("", "é ", "\u{1F600} ", "'q;q' ", "\"|\" "),
      count: fc.nat({ max: 3 }),
      after: fc.constantFrom("", " z", " \\;"),
    });
    const separator = fc.constantFrom(" | ", "; ", " && ", "\n", " || ", " & ");
    fc.assert(fc.property(fc.array(fc.tuple(segment, separator), { minLength: 1, maxLength: 6 }), (parts) => {
      const own = parts.map(([{ count }], at) => Array.from({ length: count }, (_, index) => `cmd ${at} ${index}`));
      const line = parts.map(([{ before, after }, join], at) =>
        `x ${before}${own[at].map((body) => `$(${body})`).join(" ")}${after}${at === parts.length - 1 ? "" : join}`).join("");
      const { chains, unplaced } = placed(line);
      expect(chains.flat()).toEqual(own);
      expect(unplaced).toEqual([]);
    }), { numRuns: 500 });
  });
});

describe("a substitution that stands in no segment", () => {
  it("is kept beside the chains, wherever it stands", () => {
    const line = (starts: readonly number[]) => placeBodies([[{ text: "ab", start: 2 }], [{ text: "cd", start: 6 }]], { bodies: starts.map(String), starts });
    expect(line([0, 1, 2, 3, 4, 5, 6, 7, 8, 9])).toEqual({
      chains: [[{ text: "ab", start: 2, bodies: ["2", "3"] }], [{ text: "cd", start: 6, bodies: ["6", "7"] }]],
      unplaced: ["0", "1", "4", "5", "8", "9"],
    });
  });
});
