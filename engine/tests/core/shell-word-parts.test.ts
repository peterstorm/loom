/**
 * core/shell-word-parts (loom#286): a substitution's output is a tagged word
 * part, rendered into guard text by one codec and read back by it. The tags
 * must round-trip, must be the only characters the codec reads as tags, and
 * must never be shell syntax: a tag inside a word keeps the word one word and
 * the line one segment. A literal part never holds a tag character: `wordParts`
 * is its only minter, and a part forged elsewhere is refused where it would
 * become guard text. Text from outside the codec (the command line, an
 * operator's LOOM_SUBAGENT_DIR) is read through `literalText` first, so it can
 * never spell a tag (loom#314, ADR-0125), and a refusal shows each tag as its
 * glyph (`displayText`).
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { guardScope, guardStateFileDecision } from "../../src/core/guard-state-file";
import type { GuardedLocations } from "../../src/core/guarded-locations";
import { pipeChains, shellWords } from "../../src/core/shell-command-head";
import {
  hasRuntimePart,
  holdsGlob,
  isWildcardStandIn,
  literalSpelling,
  readingBudget,
  segmentGlobMatches as segmentGlobMatchesWithin,
  staticSpelling,
  type LeadingDotPolicy,
} from "../../src/core/shell-match-views";
import { scanSubstitutions, substitutionOutput } from "../../src/core/shell-substitution";
import {
  displayFields,
  displayText,
  holdsAnyTag,
  holdsRuntimeTag,
  KNOWN_WORD_PART,
  literalFields,
  literalText as readOutsideText,
  OPAQUE_PART,
  renderWordParts,
  tagAt,
  tagMeaning,
  tagMeaningAt,
  wordParts,
  type DisplayText,
  type GuardText,
  type LiteralText,
  type TagMeaning,
  type TagPart,
  type WordPart,
  type WordTag,
} from "../../src/core/shell-word-parts";

/**
 * The part each tag stands for, written here as an INDEPENDENT oracle rather
 * than read from the codec's own table (decided deliberately, loom#286
 * code-simplifier-3): a test that read the table would agree with any table.
 * Typed as a total record, so a new tag does not compile until this oracle
 * names its part too.
 */
const PART_OF_TAG: Readonly<Record<WordTag, TagPart>> = { opaque: OPAQUE_PART, "known-word": KNOWN_WORD_PART };

/**
 * What each tag means, as an independent oracle in the same way (ADR-0117):
 * the opaque output is unknown text that stands in like `*`, may produce a
 * leading `.`, is completed at runtime and splices as what the substitution
 * prints; a known word is one static operand, none of those.
 */
const MEANING_OF_TAG: Readonly<Record<WordTag, TagMeaning>> = {
  opaque: { standsIn: true, leadingDot: true, runtime: true, splices: true },
  "known-word": { standsIn: false, leadingDot: false, runtime: false, splices: false },
};
/** The glyph a refusal shows each tag as, an independent oracle in the same way (ADR-0125). */
const GLYPH_OF_TAG: Readonly<Record<WordTag, string>> = { opaque: "∗", "known-word": "≡" };

/** The block of code units the codec reserves for tags (ADR-0125), and what outside text reads each as. */
const RESERVED_FIRST = 0xfdd0;
const RESERVED_LAST = 0xfdef;
const REPLACEMENT = "\uFFFD";
const RESERVED_UNITS: readonly string[] = Array.from(
  { length: RESERVED_LAST - RESERVED_FIRST + 1 },
  (_, index) => String.fromCharCode(RESERVED_FIRST + index),
);

const TAGS = Object.keys(PART_OF_TAG) as readonly WordTag[];
const tagText = (tag: WordTag): string => renderWordParts([PART_OF_TAG[tag]]);
const OPAQUE = tagText("opaque");
const KNOWN = tagText("known-word");

/** The literal part of non-empty text the test knows holds no tag character,
 *  minted the only way one is: by reading the text. */
const literal = (text: string): WordPart => {
  const [part, ...rest] = wordParts(text);
  if (part?.kind !== "literal" || rest.length > 0) throw new Error(`not one literal part: ${JSON.stringify(text)}`);
  return part;
};

/** Text holding no tag character. */
const literalText = fc.string({ unit: "binary", maxLength: 12 }).filter((text) => !holdsAnyTag(text));

/** Any text, tag characters, other reserved code units, the tags' glyphs and
 *  lone surrogates included: what the command line or the environment may hold. */
const anyText = fc
  .array(fc.oneof(
    fc.string({ unit: "binary", minLength: 1, maxLength: 1 }),
    fc.constantFrom(OPAQUE, KNOWN, ...RESERVED_UNITS, "∗", "≡", "\uDC00", "\uD83D"),
  ), { maxLength: 12 })
  .map((characters) => characters.join(""));

const parts = fc.array(
  fc.oneof(literalText.filter((text) => text !== "").map(literal), fc.constant(OPAQUE_PART), fc.constant(KNOWN_WORD_PART)),
  { maxLength: 8 },
);

/** The canonical form of a part list: adjacent literals joined. */
const canonical = (list: readonly WordPart[]): readonly WordPart[] =>
  list.reduce<WordPart[]>((out, part) => {
    if (part.kind !== "literal") return [...out, part];
    const last = out[out.length - 1];
    return last?.kind === "literal" ? [...out.slice(0, -1), literal(last.text + part.text)] : [...out, part];
  }, []);

describe("word parts codec", () => {
  it("reads back exactly the parts it rendered", () => {
    fc.assert(fc.property(parts, (list) => {
      expect(wordParts(renderWordParts(list))).toEqual(canonical(list));
    }));
  });

  it("renders back exactly the text it read, tag characters included", () => {
    fc.assert(fc.property(anyText, (text) => {
      expect(renderWordParts(wordParts(text))).toBe(text);
    }));
  });

  it("reads text holding no tag character as one literal part", () => {
    fc.assert(fc.property(literalText, (text) => {
      expect(wordParts(text)).toEqual(text === "" ? [] : [literal(text)]);
      expect(holdsAnyTag(text)).toBe(false);
    }));
  });

  it.each(TAGS)("renders the %s tag as one character it alone decodes to", (tag) => {
    const text = tagText(tag);
    expect([...text]).toHaveLength(1);
    expect(text).toHaveLength(1);
    expect(tagAt(text)).toBe(tag);
    expect(wordParts(text)).toEqual([PART_OF_TAG[tag]]);
    expect(wordParts(`a${text}b`)).toContainEqual(PART_OF_TAG[tag]);
  });

  it.each(TAGS)("gives the %s tag one meaning, read the same from its part and from its character", (tag) => {
    expect(tagMeaning(PART_OF_TAG[tag])).toEqual(MEANING_OF_TAG[tag]);
    expect(tagMeaningAt(tagText(tag))).toEqual(MEANING_OF_TAG[tag]);
    expect(holdsRuntimeTag(`a${tagText(tag)}b`)).toBe(MEANING_OF_TAG[tag].runtime);
  });

  it("gives literal text no meaning of a tag", () => {
    fc.assert(fc.property(literalText, (text) => {
      expect([...text].every((character) => tagMeaningAt(character) === null)).toBe(true);
      expect(holdsRuntimeTag(text)).toBe(false);
    }));
    expect(tagMeaningAt(undefined)).toBeNull();
  });

  it("gives the two tags two characters", () => {
    expect(OPAQUE).not.toBe(KNOWN);
  });

  it.each(TAGS)("keeps a word holding the %s tag one word and its line one segment", (tag) => {
    const text = tagText(tag);
    expect(shellWords(`cat a${text}b c`)).toEqual(["cat", `a${text}b`, "c"]);
    expect(shellWords(`cat "${text}"`)).toEqual(["cat", `"${text}"`]);
    expect(pipeChains(`cat a${text}b > x${text} && ls`)).toEqual([[`cat a${text}b > x${text}`], ["ls"]]);
    expect(/[\s|&;<>()$`\\"'*?[\]{}~#=!]/.test(text)).toBe(false);
  });
});

/**
 * loom#314 (ADR-0125): no text from outside the codec can spell a tag. Each
 * tag is a code unit of the reserved noncharacter block, outside text enters
 * guard text only through `literalText`, which reads every code unit of that
 * block as U+FFFD, and a refusal shows each tag as its glyph.
 */
describe("outside text can never spell a tag", () => {
  it.each(TAGS)("gives the %s tag a code unit from the reserved block, never its glyph", (tag) => {
    const code = tagText(tag).charCodeAt(0);
    expect(code).toBeGreaterThanOrEqual(RESERVED_FIRST);
    expect(code).toBeLessThanOrEqual(RESERVED_LAST);
    expect(tagText(tag)).not.toBe(GLYPH_OF_TAG[tag]);
    expect(tagAt(GLYPH_OF_TAG[tag])).toBeNull();
  });

  it("reads outside text with no tag in it, whatever it held", () => {
    fc.assert(fc.property(anyText, (text) => {
      const read = readOutsideText(text);
      expect(holdsAnyTag(read)).toBe(false);
      expect(wordParts(read).every((part) => part.kind === "literal")).toBe(true);
    }));
  });

  it("reads each reserved code unit as U+FFFD and keeps every other code unit, position for position", () => {
    fc.assert(fc.property(anyText, (text) => {
      const read = readOutsideText(text);
      expect(read).toHaveLength(text.length);
      for (let index = 0; index < text.length; index++) {
        const unit = text[index] as string;
        expect(read[index]).toBe(RESERVED_UNITS.includes(unit) ? REPLACEMENT : unit);
      }
    }));
  });

  it("is idempotent", () => {
    fc.assert(fc.property(anyText, (text) => {
      expect(readOutsideText(readOutsideText(text))).toBe(readOutsideText(text));
    }));
  });

  it("keeps the glyphs a refusal shows: a typed `∗` or `≡` is the literal character it is", () => {
    expect(readOutsideText("rm -rf .claude/stat∗ ≡")).toBe("rm -rf .claude/stat∗ ≡");
    expect(holdsAnyTag("∗≡")).toBe(false);
  });

  it.each(TAGS)("shows the %s tag as its glyph", (tag) => {
    expect(displayText(tagText(tag))).toBe(GLYPH_OF_TAG[tag]);
    expect(displayText(`rm a${tagText(tag)}/b`)).toBe(`rm a${GLYPH_OF_TAG[tag]}/b`);
  });

  it("shows every character but a tag as it is", () => {
    fc.assert(fc.property(anyText, (text) => {
      const read = readOutsideText(text);
      expect(displayText(read)).toBe(read);
      const shown = displayText(renderWordParts(wordParts(text)));
      expect(holdsAnyTag(shown)).toBe(false);
    }));
  });
});

/** Every string a structure holds: its fields, items, set entries and map keys and values. */
const textsIn = (value: unknown): readonly string[] => {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(textsIn);
  if (value instanceof Set) return [...value].flatMap(textsIn);
  if (value instanceof Map) return [...value].flatMap(([key, item]) => [...textsIn(key), ...textsIn(item)]);
  if (typeof value === "object" && value !== null) return Object.values(value).flatMap(textsIn);
  return [];
};

/** A structure of the shapes a context or a refusal is made of, any text in any leaf. */
const structure = fc.object({
  key: fc.stringMatching(/^[a-z]{1,6}$/),
  values: [anyText, fc.integer(), fc.boolean(), fc.constant(null)],
  maxDepth: 3,
  withSet: true,
  withMap: true,
});

/**
 * ADR-0125: a structure of outside text (the subagent context, the guarded
 * locations) is read by one walk over every text it holds, and a decision is
 * shown by one walk over every text it holds. A field added to the structure
 * is walked with the rest: no caller lists the fields.
 */
describe("one walk reads or shows every text of a structure", () => {
  it("reads a structure with no reserved code unit left anywhere in it", () => {
    fc.assert(fc.property(structure, (value) => {
      for (const text of textsIn(literalFields(value))) expect(text).not.toMatch(/[\uFDD0-\uFDEF]/);
    }));
  });

  it("is idempotent, and leaves a structure already read as it is", () => {
    fc.assert(fc.property(structure, (value) => {
      const read = literalFields(value);
      expect(literalFields(read)).toEqual(read);
    }));
  });

  it("reads what a function of the structure returns, and passes its arguments as they are", () => {
    const read = literalFields({ echo: (path: string) => `${path}\uFDD0`, nested: { name: () => "a\uFDD1" } });
    expect(read.echo("/p/")).toBe("/p/\uFFFD");
    expect(read.nested.name()).toBe("a\uFFFD");
  });

  it("shows a structure with every tag as its glyph and no reserved code unit left", () => {
    fc.assert(fc.property(structure, (value) => {
      for (const text of textsIn(displayFields(value))) expect(text).not.toMatch(/[\uFDD0-\uFDEF]/);
    }));
    expect(displayFields({ segment: `rm ${OPAQUE}`, path: [KNOWN], none: null })).toEqual({ segment: "rm ∗", path: ["≡"], none: null });
  });

  it("shows a structure read from outside text exactly as it is", () => {
    fc.assert(fc.property(structure, (value) => {
      const read = literalFields(value);
      expect(displayFields(read)).toEqual(read);
    }));
  });

  it("mints each brand only through its own parse", () => {
    const judged = (text: LiteralText): string => text;
    const guard = (text: GuardText): string => text;
    const shown = (text: DisplayText): string => text;
    // @ts-expect-error — a plain string is outside text until it is read
    expect(judged("rm -rf x")).toBe("rm -rf x");
    // @ts-expect-error — display text is never judged again
    expect(guard(displayText(renderWordParts([OPAQUE_PART])))).toBe("∗");
    // @ts-expect-error — guard text is shown only once displayed
    expect(shown(renderWordParts([KNOWN_WORD_PART]))).toBe(KNOWN);
    expect(guard(readOutsideText("x"))).toBe("x");
    expect(guard(renderWordParts([OPAQUE_PART]))).toBe(OPAQUE);
    expect(shown(displayText(OPAQUE))).toBe("∗");
  });
});

describe("a literal part never holds a tag character", () => {
  it("every literal part the reader mints holds no tag character and is never empty", () => {
    fc.assert(fc.property(anyText, (text) => {
      for (const part of wordParts(text)) {
        if (part.kind !== "literal") continue;
        expect(holdsAnyTag(part.text)).toBe(false);
        expect(part.text).not.toBe("");
      }
    }));
  });

  it("is not a shape an object literal can take", () => {
    // @ts-expect-error — the literal part is the codec's own class: no object built elsewhere is one.
    const forged: WordPart = { kind: "literal", text: "/tmp/a" };
    expect(() => renderWordParts([forged])).toThrow(/not a literal part the word-parts codec minted/);
  });

  it.each(TAGS)("refuses to render a forged literal holding the %s tag, whatever it was cast to", (tag) => {
    const forged = { kind: "literal", text: `/tmp/a${tagText(tag)}b` } as unknown as WordPart;
    expect(() => renderWordParts([OPAQUE_PART, forged])).toThrow(/not a literal part the word-parts codec minted/);
  });
});

/**
 * LOOM_SUBAGENT_DIR is operator input, and the state guard's protected
 * placeholder spells it. The guard reads it as it reads the command line,
 * through `literalText` (ADR-0125): a reserved code unit in it is U+FFFD and a
 * glyph is the literal character it is, so the placeholder is one literal part
 * and the output tag, and every verdict is exactly the one the same directory
 * gets spelled with a neutral character instead.
 */
describe("the operator's subagent dir can never spell a tag", () => {
  const locationsWith = (subagentDir: string): GuardedLocations =>
    Object.freeze({ stateDirs: Object.freeze([".claude/state", ".loom"]), subagentDir, machinesDir: "/opt/loom/machines" });
  /** A dir is judged as outside text reads it: a reserved code unit is U+FFFD, a glyph is itself. */
  const DIRS = [...TAGS.map(tagText), ...TAGS.map((tag) => GLYPH_OF_TAG[tag])]
    .flatMap((character) => [`/tmp/claude${character}subagents`, `/tmp/${character}`, `/tmp/sub/x${character}`]);
  const COMMANDS: readonly ((dir: string) => string)[] = [
    (dir) => `rm -rf $(echo ${dir})/x`,
    (dir) => `echo x > "$(printf %s ${dir})/.active"`,
    (dir) => `cp a $(echo ${dir}/x)`,
    (dir) => `rm -rf ${dir}/x`,
    (dir) => `echo forged > ${dir}/s.evidence.jsonl`,
    (dir) => `cat ${dir}/x`,
    (dir) => `echo $(cat ${dir}/x)`,
    (dir) => `ls $(dirname ${dir})`,
  ];
  /** The dir with each glyph a neutral character outside the literal class, and each reserved code unit U+FFFD. */
  const NEUTRAL_OF_GLYPH: readonly (readonly [string, string])[] = [["∗", "ö"], ["≡", "é"]];
  const neutral = (text: string): string =>
    NEUTRAL_OF_GLYPH.reduce<string>((spelled, [glyph, plain]) => spelled.split(glyph).join(plain), readOutsideText(text));
  const glyphsOf = (text: string): string =>
    NEUTRAL_OF_GLYPH.reduce<string>((spelled, [glyph, plain]) => spelled.split(plain).join(glyph), text);

  it("builds a scope only from locations read as outside text", () => {
    // @ts-expect-error — configured locations are outside text: a scope takes them read (`literalFields`)
    expect(guardScope(locationsWith("/tmp/x")).protectedDir("/tmp/x/a")).toBe(true);
  });

  it.each(DIRS)("the protected placeholder for %j spells the dir as outside text reads it, and keeps its protected class", (dir) => {
    const scope = guardScope(literalFields(locationsWith(dir)));
    for (const output of [OPAQUE_PART, KNOWN_WORD_PART]) {
      const placeholder = renderWordParts(scope.protectedPlaceholder(output));
      expect(placeholder).toBe(`${readOutsideText(dir)}/${renderWordParts([output])}`);
      expect(wordParts(placeholder).filter((part) => part.kind !== "literal")).toEqual([output]);
      expect(scope.protectedDir(placeholder)).toBe(true);
    }
  });

  it.each(DIRS)("every command judged under %j gets exactly the decision of its neutral spelling", (dir) => {
    for (const command of COMMANDS) {
      const spelled = guardStateFileDecision(command(dir), locationsWith(dir));
      const respelled = guardStateFileDecision(command(neutral(dir)), locationsWith(neutral(dir)));
      expect(JSON.stringify(spelled), command(dir)).toBe(glyphsOf(JSON.stringify(respelled)));
    }
  });

  it.each(DIRS)("a write into %j, direct or through a substitution, is blocked", (dir) => {
    expect(guardStateFileDecision(`rm -rf $(echo ${dir})/x`, locationsWith(dir)).kind).toBe("block");
    expect(guardStateFileDecision(`echo forged > ${dir}/s.evidence.jsonl`, locationsWith(dir)).kind).toBe("block");
  });
});

describe("what the matching views read from each tag", () => {
  it("reads the opaque tag as a runtime part, a glob and no value", () => {
    expect(hasRuntimePart(`a${OPAQUE}`)).toBe(true);
    expect(holdsGlob(`a${OPAQUE}`)).toBe(true);
    expect(staticSpelling(`a${OPAQUE}`)).toBeNull();
    expect(literalSpelling(`a${OPAQUE}`)).toBeNull();
  });

  it("reads the known-word tag as a static operand with no literal value", () => {
    expect(hasRuntimePart(KNOWN)).toBe(false);
    expect(holdsGlob(KNOWN)).toBe(false);
    expect(staticSpelling(KNOWN)).toBe(KNOWN);
    expect(literalSpelling(KNOWN)).toBeNull();
  });
});

/**
 * The glob intersection's per-character arms: `segmentGlobMatches` reads an
 * opaque tag like `*` (but able to produce a leading `.`) and a known-word tag
 * as the literal character it is. A change to either arm fails here by name,
 * not only as a moved golden verdict.
 */
describe("segmentGlobMatches reads each tag by its arm", () => {
  const segmentGlobMatches = (glob: string, literal: string, policy: LeadingDotPolicy): boolean =>
    segmentGlobMatchesWithin(glob, literal, policy, readingBudget());

  const POLICIES: readonly LeadingDotPolicy[] = ["explicit-only", "wildcards-match"];

  it.each(POLICIES)("treats the known-word tag as a literal character (%s)", (policy) => {
    expect(segmentGlobMatches(`a${KNOWN}`, `a${KNOWN}`, policy)).toBe(true);
    expect(segmentGlobMatches(KNOWN, KNOWN, policy)).toBe(true);
    expect(segmentGlobMatches(KNOWN, "x", policy)).toBe(false);
    expect(segmentGlobMatches(`a${KNOWN}`, "ab", policy)).toBe(false);
    expect(segmentGlobMatches(`a${KNOWN}`, "a", policy)).toBe(false);
    expect(segmentGlobMatches(`*${KNOWN}`, `xyz${KNOWN}`, policy)).toBe(true);
  });

  it.each(POLICIES)("treats the opaque tag like `*`: any text within one segment (%s)", (policy) => {
    expect(segmentGlobMatches(OPAQUE, "x", policy)).toBe(true);
    expect(segmentGlobMatches(OPAQUE, "", policy)).toBe(true);
    expect(segmentGlobMatches(`a${OPAQUE}`, "abc", policy)).toBe(true);
    expect(segmentGlobMatches(`a${OPAQUE}c`, "abbbc", policy)).toBe(true);
    expect(segmentGlobMatches(`a${OPAQUE}`, "b", policy)).toBe(false);
    expect(segmentGlobMatches(`a${OPAQUE}`, "a/b", policy)).toBe(false);
  });

  it("exempts a leading opaque tag from bash's leading-dot rule, which still binds `*`, `?` and a known word", () => {
    // `$(printf .lo)om` really can produce `.loom`; `*om` cannot match it without dotglob.
    expect(segmentGlobMatches(`${OPAQUE}om`, ".loom", "explicit-only")).toBe(true);
    expect(segmentGlobMatches(OPAQUE, ".claude", "explicit-only")).toBe(true);
    expect(segmentGlobMatches("*om", ".loom", "explicit-only")).toBe(false);
    expect(segmentGlobMatches("?loom", ".loom", "explicit-only")).toBe(false);
    expect(segmentGlobMatches(`${KNOWN}*`, ".x", "explicit-only")).toBe(false);
    // With dotglob possibly on, every wildcard reaches it.
    expect(segmentGlobMatches("*om", ".loom", "wildcards-match")).toBe(true);
  });
});

/**
 * The wildcard stand-ins (`*`, `?`, an opaque tag) are the characters that
 * carry no literal text; a glob is a stand-in or a bracket expression's `[`.
 * One module owns both readings, so the subagent guard's "a segment of
 * stand-ins names nothing" and the glob intersection cannot drift apart.
 */
describe("isWildcardStandIn and holdsGlob", () => {
  it.each<[string, string, boolean, boolean]>([
    ["`*`", "*", true, true],
    ["`?`", "?", true, true],
    ["the opaque tag", OPAQUE, true, true],
    ["`[`", "[", false, true],
    ["the known-word tag", KNOWN, false, false],
    ["a letter", "a", false, false],
    ["a dot", ".", false, false],
    ["a non-ASCII letter", "é", false, false],
    ["`]`", "]", false, false],
  ])("%s (%s): stand-in %s, glob %s", (_label, character, standIn, glob) => {
    expect(isWildcardStandIn(character)).toBe(standIn);
    expect(holdsGlob(character)).toBe(glob);
  });

  it("a text holds a glob exactly when it holds a stand-in or a `[`", () => {
    const withGlobs = fc.tuple(anyText, fc.constantFrom("", "*", "?", "[", OPAQUE), anyText).map((pieces) => pieces.join(""));
    fc.assert(fc.property(withGlobs, (text) => {
      expect(holdsGlob(text)).toBe([...text].some(isWildcardStandIn) || text.includes("["));
    }));
  });
});

describe("substitutionOutput", () => {
  it.each<[string, WordPart]>([
    ["a whole-word quoted cat heredoc", KNOWN_WORD_PART],
    ["one whose literal is an option", OPAQUE_PART],
  ])("stands %s as its part", (_label, expected) => {
    const body = expected.kind === "known-word" ? "hello" : "--output=x";
    const seen: WordPart[] = [];
    scanSubstitutions(`gh pr create --body "$(cat <<'EOF'\n${body}\nEOF\n)"`, (_body, context) => {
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
