/**
 * One walk, two views (loom#286 item 3, ADR-0117 "Item 3").
 *
 * The subagent authority guard reads a line two ways: every substitution as
 * the opaque tag (what every path judgment reads) and every substitution as
 * its output part, a known heredoc word as the known-word tag (what the
 * read-only classifiers read). Both views now come from ONE walk
 * (`substitutionViews`), the line is cut ONCE, on the opaque view, and each
 * segment's known view is the same span of the known text
 * (`viewedPipeChains`, which cuts the views it is given and no other text).
 * There is no second cut to line up, so the old alignment check and its
 * fallback are gone.
 *
 * These pins hold the contract that makes that sound: each substitution is
 * one position in both views, so the two views have the same cut, and they
 * differ only where a known word stands. A known word's body may hold any
 * separator, quote or paren; bash never cuts a line on a substitution's output.
 * Views that would differ in length are never made: minting them throws.
 */
import { describe, expect, it, vi } from "vitest";
import fc from "fast-check";
import { placedPipeChains, viewedPipeChains } from "../../src/core/shell-command-head";
import { outputRendering, renderedOffsets, scanSubstitutions, substitutionViews } from "../../src/core/shell-substitution";
import { KNOWN_WORD_PART, OPAQUE_PART, renderWordParts, wordParts, type WordPart } from "../../src/core/shell-word-parts";
import { heredocWord } from "../fixtures/guard-decision";
import { shellText } from "../fixtures/shell-text-arbitrary";
import { KNOWN, OPAQUE } from "../fixtures/word-tags";

/** Each segment of the line's one cut, as its opaque and its known text. */
const cutViews = (line: string): readonly (readonly Readonly<{ opaque: string; known: string }>[])[] =>
  viewedPipeChains(substitutionViews(line)).map((chain) => chain.map(({ text, known }) => ({ opaque: text, known })));

describe("substitutionViews: one walk, rendered opaque and known", () => {
  it("renders a known word as the known-word tag in the known view and as the opaque tag in the other", () => {
    const views = substitutionViews(`gh issue comment 1 --body ${heredocWord("a; rm -rf x | y && z")}`);
    expect(views.opaque).toBe(`gh issue comment 1 --body "${OPAQUE}"`);
    expect(views.known).toBe(`gh issue comment 1 --body "${KNOWN}"`);
    expect(views.bodies).toEqual(["cat <<'EOF'\na; rm -rf x | y && z\nEOF\n"]);
    expect(views.unclosed).toBe(false);
  });

  it("keeps every other substitution opaque in both views", () => {
    const line = `echo $(a; b) \`c\` <(d) a${heredocWord("x")} ${heredocWord("--web")}`;
    const views = substitutionViews(line);
    expect(views.known).toBe(views.opaque);
    expect(views.opaque).toBe(`echo ${OPAQUE} ${OPAQUE} ${OPAQUE} a"${OPAQUE}" "${OPAQUE}"`);
  });

  it("leaves a typed tag character as written in both views", () => {
    const views = substitutionViews(`echo ${OPAQUE} ${KNOWN} ${heredocWord("x")}`);
    expect(views.opaque).toBe(`echo ${OPAQUE} ${KNOWN} "${OPAQUE}"`);
    expect(views.known).toBe(`echo ${OPAQUE} ${KNOWN} "${KNOWN}"`);
  });

  it("ends both views before an opener that never closes", () => {
    const views = substitutionViews(`gh pr create --body ${heredocWord("x")} && echo $(oops`);
    expect(views).toMatchObject({
      opaque: `gh pr create --body "${OPAQUE}" && echo `,
      known: `gh pr create --body "${KNOWN}" && echo `,
      unclosed: true,
    });
    expect(views.bodies).toHaveLength(1);
  });

  it("each tag is one position of text, which is what keeps the views aligned", () => {
    expect(renderWordParts([OPAQUE_PART])).toHaveLength(1);
    expect(renderWordParts([KNOWN_WORD_PART])).toHaveLength(1);
  });

  it("refuses to make views of different lengths: a tag rendered wider than one code unit throws at the mint", async () => {
    // A codec whose known-word tag renders as two code units: the views it
    // would give a known word could never be cut together.
    vi.resetModules();
    vi.doMock("../../src/core/shell-word-parts", async (importOriginal) => {
      const codec = await importOriginal<typeof import("../../src/core/shell-word-parts")>();
      return {
        ...codec,
        renderWordParts: (parts: readonly WordPart[]): string =>
          parts.map((part) => (part.kind === "known-word" ? KNOWN + KNOWN : codec.renderWordParts([part]))).join(""),
      };
    });
    try {
      const widened = await import("../../src/core/shell-substitution");
      expect(() => widened.substitutionViews(`gh pr comment 1 --body ${heredocWord("x")}`)).toThrow(/not aligned with the opaque view/);
      expect(widened.substitutionViews("echo $(x)").opaque).toBe(`echo ${OPAQUE}`);
    } finally {
      vi.doUnmock("../../src/core/shell-word-parts");
      vi.resetModules();
    }
  });
});

describe("viewedPipeChains: the known view of a segment is its span of the known text", () => {
  it("cuts the views it is given, and carries each segment's place in the line", () => {
    const views = substitutionViews(`echo a && gh pr comment 1 --body ${heredocWord("x")} | cat`);
    expect(viewedPipeChains(views)).toEqual([
      [{ text: "echo a", start: 0, opBefore: null, opAfter: "&&", known: "echo a" }],
      [
        { text: `gh pr comment 1 --body "${OPAQUE}"`, start: 10, opBefore: "&&", opAfter: "|", known: `gh pr comment 1 --body "${KNOWN}"` },
        { text: "cat", start: 39, opBefore: "|", opAfter: null, known: "cat" },
      ],
    ]);
  });

  it("a known word whose body holds every separator stays inside its one segment", () => {
    const line = `gh issue comment 1 --body ${heredocWord("a; b && c || d | e & f\ng")} && echo done`;
    expect(cutViews(line)).toEqual([
      [{ opaque: `gh issue comment 1 --body "${OPAQUE}"`, known: `gh issue comment 1 --body "${KNOWN}"` }],
      [{ opaque: "echo done", known: "echo done" }],
    ]);
  });

  it("a body holding quotes, parens, backticks and a comment character changes no cut", () => {
    const line = `git grep -n ${heredocWord("(a) 'b' \"c\" $(d) `e` # f")} -- machines | head -1`;
    expect(cutViews(line)).toEqual([[
      { opaque: `git grep -n "${OPAQUE}" -- machines`, known: `git grep -n "${KNOWN}" -- machines` },
      { opaque: "head -1", known: "head -1" },
    ]]);
  });

  it("each segment's known view holds its own known words, in a line of several", () => {
    const line = `gh pr comment 1 --body ${heredocWord("x;y")} | tee /dev/null; gh issue comment 2 --body ${heredocWord("p|q")}`;
    expect(cutViews(line)).toEqual([
      [
        { opaque: `gh pr comment 1 --body "${OPAQUE}"`, known: `gh pr comment 1 --body "${KNOWN}"` },
        { opaque: "tee /dev/null", known: "tee /dev/null" },
      ],
      [{ opaque: `gh issue comment 2 --body "${OPAQUE}"`, known: `gh issue comment 2 --body "${KNOWN}"` }],
    ]);
  });

  it("corresponds by position, not by counting tags: a typed opaque tag before a known word stays opaque", () => {
    const line = `  echo ${OPAQUE} $(x) ${heredocWord("k")} ${OPAQUE}  # note`;
    expect(cutViews(line)).toEqual([[{
      opaque: `echo ${OPAQUE} ${OPAQUE} "${OPAQUE}" ${OPAQUE}`,
      known: `echo ${OPAQUE} ${OPAQUE} "${KNOWN}" ${OPAQUE}`,
    }]]);
  });
});

// ── Properties ────────────────────────────────────────────────────────────

/** Body text for a quoted `cat` heredoc: separators, quotes, parens and
 *  substitution openers, which the guard must never read as structure. No
 *  piece is the delimiter, so every generated body is one body. */
const BODY_PIECES = ["a", "x y", " ", ";", "&&", "||", "|", "&", "\n", "(", ")", "'", "\"", "`", "$(", "#", "<<", ">", OPAQUE, KNOWN];
const body = fc.tuple(fc.constantFrom("", "-", "--"), fc.array(fc.constantFrom(...BODY_PIECES), { maxLength: 10 }))
  .map(([lead, pieces]) => lead + pieces.join(""));

/** A segment whose substitutions are all known to the generator: whether a
 *  known word stands in it, and how many. */
type GeneratedSegment = Readonly<{ text: string; knownWords: number }>;

const segment: fc.Arbitrary<GeneratedSegment> = fc.oneof(
  // A whole double-quoted word: known, unless its literal is option-shaped.
  body.map((text) => ({ text: `gh issue comment 1 --body ${heredocWord(text)}`, knownWords: text.startsWith("-") ? 0 : 1 })),
  body.map((text) => ({ text: `git grep -n ${heredocWord(text)} -- machines`, knownWords: text.startsWith("-") ? 0 : 1 })),
  // Not a whole word (adjacent text): opaque.
  body.map((text) => ({ text: `echo a${heredocWord(text)}`, knownWords: 0 })),
  // Every other substitution: opaque.
  body.map((text) => ({ text: `echo $(printf '%s' x; true) \`b\` ${OPAQUE} ${KNOWN} ${JSON.stringify(text.replace(/[`$\\"]/g, ""))}`, knownWords: 0 })),
);

const SEPARATORS = [" && ", " || ", "; ", " | ", " |& ", " & ", "\n"];

/** A line of generated segments: every known word in it is one the generator placed. */
const cleanLine: fc.Arbitrary<Readonly<{ line: string; knownWords: number }>> = fc
  .array(fc.tuple(segment, fc.constantFrom(...SEPARATORS)), { minLength: 1, maxLength: 5 })
  .map((parts) => ({
    line: parts.map(([{ text }, separator], index) => (index === 0 ? text : separator + text)).join(""),
    knownWords: parts.reduce((sum, [{ knownWords }]) => sum + knownWords, 0),
  }));

/** Generated segments mixed with arbitrary shell text: unbalanced quotes,
 *  stray openers, heredoc openers and comments included. */
const noisyLine: fc.Arbitrary<string> = fc
  .array(fc.oneof(segment.map(({ text }) => text), shellText, fc.constantFrom(...SEPARATORS)), { minLength: 1, maxLength: 6 })
  .map((pieces) => pieces.join(""));

const anyLine: fc.Arbitrary<string> = fc.oneof(cleanLine.map(({ line }) => line), noisyLine, shellText);

/** Marks every substitution's output position: no generated line holds it. */
const MARK = "\u0001";

describe("properties: one walk gives both views the same cut", () => {
  it("each view is what the old second scan rendered, and both carry the walk's bodies and unclosed verdict", () => {
    fc.assert(fc.property(anyLine, (line) => {
      const views = substitutionViews(line);
      const opaque = scanSubstitutions(line, () => [OPAQUE_PART]);
      const known = scanSubstitutions(line, outputRendering);
      expect(views.opaque).toBe(opaque.rebuilt);
      expect(views.known).toBe(known.rebuilt);
      expect(views.bodies).toEqual(opaque.bodies);
      expect(views.unclosed).toBe(opaque.unclosed);
    }), { numRuns: 2000 });
  });

  it("the known view has the opaque view's chain/segment shape, and each segment's span is its re-cut known segment", () => {
    fc.assert(fc.property(anyLine, (line) => {
      const views = substitutionViews(line);
      const opaque = placedPipeChains(views.opaque);
      const known = placedPipeChains(views.known);
      const shape = (chains: typeof opaque) => chains.map((chain) =>
        chain.map(({ start, text, opBefore, opAfter }) => ({ start, length: text.length, opBefore, opAfter })));
      expect(shape(known)).toEqual(shape(opaque));
      // Wherever a second cut lines up — here, always — it reads what the one cut reads.
      expect(viewedPipeChains(views).map((chain) => chain.map((viewed) => viewed.known)))
        .toEqual(known.map((chain) => chain.map(({ text }) => text)));
    }), { numRuns: 2000 });
  });

  it("each known segment differs from its opaque segment only at a substitution's output position", () => {
    fc.assert(fc.property(anyLine, (line) => {
      const views = substitutionViews(line);
      const marked = scanSubstitutions(line, () => wordParts(MARK)).rebuilt;
      expect(views.known).toHaveLength(views.opaque.length);
      expect(marked).toHaveLength(views.opaque.length);
      for (const placed of viewedPipeChains(views).flat()) {
        const { known } = placed;
        expect(known).toHaveLength(placed.text.length);
        [...placed.text].forEach((character, offset) => {
          if (known[offset] === character) return;
          expect(marked[placed.start + offset]).toBe(MARK);
          expect(character).toBe(OPAQUE);
          expect(known[offset]).toBe(KNOWN);
        });
      }
    }), { numRuns: 2000 });
  });

  it("in a line of generated segments, the views differ at exactly the known words the generator placed", () => {
    let linesWithKnownWords = 0;
    fc.assert(fc.property(cleanLine, ({ line, knownWords }) => {
      const views = substitutionViews(line);
      const differing = [...views.opaque].filter((character, index) => views.known[index] !== character);
      expect(differing).toHaveLength(knownWords);
      if (knownWords > 0) linesWithKnownWords++;
    }), { numRuns: 1000 });
    // Not vacuous: most generated lines hold a known word whose body holds separators.
    expect(linesWithKnownWords).toBeGreaterThan(300);
  });

  it("a character outside every substitution is found again where the rendering put it", () => {
    fc.assert(fc.property(fc.array(fc.oneof(fc.constantFrom("$(x y)", "`z`", "<(w)", "$()"), fc.constant(null)), { maxLength: 12 }), (parts) => {
      // Each written character is one of its kind, so finding it is finding its place.
      const line = parts.map((part, at) => part ?? String.fromCharCode(0x4e00 + at)).join("");
      const written = [...line].flatMap((character, at) => (character >= "\u4e00" ? [{ character, at }] : []));
      const views = substitutionViews(line);
      expect(renderedOffsets(views, written.map(({ at }) => at)).map((at) => views.opaque[at])).toEqual(written.map(({ character }) => character));
    }), { numRuns: 500 });
  });

  it("a placed segment's text is the span of the line it starts at", () => {
    fc.assert(fc.property(anyLine, (line) => {
      for (const { text, start } of placedPipeChains(line).flat()) {
        expect(line.slice(start, start + text.length)).toBe(text);
      }
    }), { numRuns: 2000 });
  });
});
