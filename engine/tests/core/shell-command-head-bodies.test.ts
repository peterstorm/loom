/**
 * `placeBodies` (core/shell-command-head) says which segment of a line each
 * substitution stands in, so a guard can judge it where that segment runs. The
 * place comes from the walk that found it, never from counting outputs: a text
 * cut from a line may already hold the output of one of the outer line's.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { placeBodies, viewedPipeChains } from "../../src/core/shell-command-head";
import { splitHeredocs } from "../../src/core/shell-heredoc";
import { placeNested } from "../../src/core/shell-nested-programs";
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

describe("the segment a here-document is redirected into (placeNested, core/shell-nested-programs)", () => {
  const documentsOf = (line: string): readonly (readonly (string | null)[])[] => {
    const { stripped, documents } = splitHeredocs(line);
    const views = substitutionViews(stripped);
    return placeNested(viewedPipeChains(views), views.opaque, views, documents).chains.flat().map((segment) => segment.documents.map(({ text }) => text));
  };

  it("is its own for every here-document of a line, whatever stands between, substitutions too", () => {
    const segment = fc.record({
      before: fc.constantFrom("", "$(ls a b) ", "`c` d ", "'q;q' "),
      count: fc.nat({ max: 3 }),
      after: fc.constantFrom("", "  ", "\t", " z", " > $(f)"),
    });
    // A delimiter is read up to a blank; what is glued to one is the plain spelling's to part (core/shell-line-lexer).
    fc.assert(fc.property(fc.array(fc.tuple(segment, fc.constantFrom(" | ", " ; ", " && ", " || ", " & ")), { minLength: 1, maxLength: 6 }), (parts) => {
      const own = parts.map(([{ count }], at) => Array.from({ length: count }, (_, index) => `text ${at} ${index}\n`));
      const line = parts.map(([{ before, after }, join], at) =>
        `x ${before}${own[at].map((_, index) => `<<E${at}_${index}`).join(" ")}${after}${at === parts.length - 1 ? "" : join}`).join("");
      const bodies = own.flatMap((texts, at) => texts.map((text, index) => `${text}E${at}_${index}\n`)).join("");
      expect(documentsOf(`${line}\n${bodies}`), line).toEqual(own);
    }), { numRuns: 500 });
  });

  it("is found on every line of a text, and none is where the text has no segment", () => {
    expect(documentsOf("a <<E | b\none\nE\nc $(d) <<E\ntwo\nE\ne")).toEqual([["one\n"], [], ["two\n"], []]);
    expect(placeNested([], "", { bodies: [], starts: [], resumes: [] }, [{ at: 0, text: "a", substitutions: [] }])).toEqual({ chains: [], unplaced: [] });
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
