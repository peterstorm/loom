/**
 * core/shell-word-parts (loom#286): a substitution's output is a tagged word
 * part, rendered into guard text by one codec and read back by it. The tags
 * must round-trip, must be the only characters the codec reads as tags, and
 * must never be shell syntax: a tag inside a word keeps the word one word and
 * the line one segment.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { pipeChains, shellWords } from "../../src/core/shell-command-head";
import { hasRuntimePart, holdsGlob, literalSpelling, staticSpelling } from "../../src/core/shell-match-views";
import { scanSubstitutions, substitutionOutput } from "../../src/core/shell-substitution";
import {
  holdsAnyTag,
  holdsTag,
  KNOWN_WORD_PART,
  literalPart,
  OPAQUE_PART,
  renderWordParts,
  tagAt,
  wordParts,
  type WordPart,
  type WordTag,
} from "../../src/core/shell-word-parts";

const TAGS: readonly WordTag[] = ["opaque", "known-word"];
const partOf = (tag: WordTag): WordPart => (tag === "opaque" ? OPAQUE_PART : KNOWN_WORD_PART);
const tagText = (tag: WordTag): string => renderWordParts([partOf(tag)]);

/** Text holding no tag character. */
const literalText = fc.string({ unit: "binary", maxLength: 12 }).filter((text) => !holdsAnyTag(text));

const parts = fc.array(
  fc.oneof(literalText.map(literalPart), fc.constant(OPAQUE_PART), fc.constant(KNOWN_WORD_PART)),
  { maxLength: 8 },
);

/** The canonical form of a part list: empty literals dropped, adjacent literals joined. */
const canonical = (list: readonly WordPart[]): readonly WordPart[] =>
  list.reduce<WordPart[]>((out, part) => {
    if (part.kind !== "literal") return [...out, part];
    if (part.text === "") return out;
    const last = out[out.length - 1];
    return last?.kind === "literal" ? [...out.slice(0, -1), literalPart(last.text + part.text)] : [...out, part];
  }, []);

describe("word parts codec", () => {
  it("reads back exactly the parts it rendered", () => {
    fc.assert(fc.property(parts, (list) => {
      expect(wordParts(renderWordParts(list))).toEqual(canonical(list));
    }));
  });

  it("reads text holding no tag character as one literal part", () => {
    fc.assert(fc.property(literalText, (text) => {
      expect(wordParts(text)).toEqual(text === "" ? [] : [literalPart(text)]);
      expect(holdsAnyTag(text)).toBe(false);
    }));
  });

  it.each(TAGS)("renders the %s tag as one character it alone decodes to", (tag) => {
    const text = tagText(tag);
    expect([...text]).toHaveLength(1);
    expect(tagAt(text)).toBe(tag);
    expect(holdsTag(`a${text}b`, tag)).toBe(true);
    for (const other of TAGS.filter((t) => t !== tag)) expect(holdsTag(text, other)).toBe(false);
  });

  it("gives the two tags two characters", () => {
    expect(tagText("opaque")).not.toBe(tagText("known-word"));
  });

  it.each(TAGS)("keeps a word holding the %s tag one word and its line one segment", (tag) => {
    const text = tagText(tag);
    expect(shellWords(`cat a${text}b c`)).toEqual(["cat", `a${text}b`, "c"]);
    expect(shellWords(`cat "${text}"`)).toEqual(["cat", `"${text}"`]);
    expect(pipeChains(`cat a${text}b > x${text} && ls`)).toEqual([[`cat a${text}b > x${text}`], ["ls"]]);
    expect(/[\s|&;<>()$`\\"'*?[\]{}~#=!]/.test(text)).toBe(false);
  });
});

describe("what the matching views read from each tag", () => {
  const opaque = tagText("opaque");
  const known = tagText("known-word");

  it("reads the opaque tag as a runtime part, a glob and no value", () => {
    expect(hasRuntimePart(`a${opaque}`)).toBe(true);
    expect(holdsGlob(`a${opaque}`)).toBe(true);
    expect(staticSpelling(`a${opaque}`)).toBeNull();
    expect(literalSpelling(`a${opaque}`)).toBeNull();
  });

  it("reads the known-word tag as a static operand with no literal value", () => {
    expect(hasRuntimePart(known)).toBe(false);
    expect(holdsGlob(known)).toBe(false);
    expect(staticSpelling(known)).toBe(known);
    expect(literalSpelling(known)).toBeNull();
  });
});

describe("substitutionOutput", () => {
  it.each<[string, WordPart]>([
    ["a whole-word quoted cat heredoc", KNOWN_WORD_PART],
    ["one whose literal is an option", OPAQUE_PART],
  ])("stands %s as its part", (_label, expected) => {
    const literal = expected.kind === "known-word" ? "hello" : "--output=x";
    const seen: WordPart[] = [];
    scanSubstitutions(`gh pr create --body "$(cat <<'EOF'\n${literal}\nEOF\n)"`, (_body, context) => {
      seen.push(substitutionOutput(context));
      return [];
    });
    expect(seen).toEqual([expected]);
  });

  it("stands every other substitution as the opaque part", () => {
    const seen: WordPart[] = [];
    scanSubstitutions("a $(b) `c` <(d) \"$(cat <<'E'\nx\nE\n)\"/y", (_body, context) => {
      seen.push(substitutionOutput(context));
      return [];
    });
    expect(seen).toEqual([OPAQUE_PART, OPAQUE_PART, OPAQUE_PART, OPAQUE_PART]);
  });
});
