/**
 * Word parts: what a guard text is made of once its substitutions are
 * replaced (loom#286, ADR-0117). Pure.
 *
 * A substitution's output is not text the guard read from the command line,
 * so it is not a literal. It is one of two tags:
 *
 *   opaque     — output unknown at guard time: any text, a leading `.`
 *                included. Matched like the glob `*`, except that bash's
 *                leading-dot rule does not apply (`$(printf .lo)om` really can
 *                produce `.loom`), and never a static spelling.
 *   known-word — the output of a quoted `cat` heredoc standing as a whole
 *                double-quoted word whose text is not an option: one static
 *                word, judged as an operand. Its text is read where the guard
 *                judges the body, never from the tag, so the tag has no literal
 *                value.
 *
 * The shell grammar the guards judge through is a set of text scanners, so a
 * tag travels inside the text as one reserved character outside every shell
 * syntax class: it can never form a redirect, separator, quote, glob or
 * expansion, and a word holding one stays one word. This module is the only
 * place that knows those characters, in one table that pairs each tag with its
 * character, its part and what it means ({@link TagMeaning}); rendering,
 * reading and every stage's judgment of a tag are derived from it. Code
 * writes a tag by rendering a {@link WordPart} and reads one through
 * {@link tagAt} / {@link wordParts} / {@link tagMeaningAt}; nothing compares
 * text against a tag character, no stage outside this module compares a tag's
 * name, and no tag is spelled with letters a pattern or a classifier could
 * read as a word.
 *
 * A literal part never holds a tag character: {@link wordParts} is its only
 * minter, and it mints one only from the text between tag characters, so every
 * part list renders and reads back to itself. Text from outside the codec — the
 * command line, or operator configuration such as `LOOM_SUBAGENT_DIR` — is
 * read with {@link wordParts}, which reads a tag character it holds as its tag.
 * That errs in one direction only: an opaque tag is unknown text, which is
 * judged no less strictly than literal text; a known-word tag is judged exactly
 * as a literal character outside the literal class is (static, not a glob, not
 * literal-readable).
 */

/** The kinds of part the guard did not read from the command line. */
export type WordTag = "opaque" | "known-word";

/** A tag's part: the tag alone, carrying no text. */
export type TagPart<K extends WordTag = WordTag> = K extends WordTag ? Readonly<{ kind: K }> : never;

/**
 * Text the guard read from the command line, holding no tag character. The
 * class is this module's own and {@link wordParts} alone constructs it. Its
 * private mark is a name no object built elsewhere can carry, whatever that
 * object is cast to, and rendering reads a literal's text only through the
 * mark ({@link LiteralPart.textOf}): a forged literal never becomes guard text.
 */
class LiteralPart {
  readonly kind: "literal" = "literal";
  readonly #minted = true;

  constructor(readonly text: string) {
    Object.freeze(this);
  }

  /** A literal part's text. A part this module did not mint is a defect in
   *  its caller, never text: it throws rather than render. */
  static textOf(part: LiteralPart): string {
    if (!(#minted in part)) throw new Error(`not a literal part the word-parts codec minted: ${JSON.stringify(part)}`);
    return part.text;
  }
}

/** One part of a guard word. */
export type WordPart = LiteralPart | TagPart;

/**
 * What a tag means to every stage that reads guard text. Each stage asks this
 * record, never a tag's name, so what a tag means is decided once, here:
 *
 * - `standsIn`: it matches like the glob `*`, any text inside one path segment,
 *   and carries no literal text of its own (a wildcard stand-in). A tag that
 *   does not stand in matches only itself, as a literal character does.
 * - `leadingDot`: it may produce a path segment's leading `.`, which bash's
 *   leading-dot rule never lets `*`, `?` or a range match.
 * - `runtime`: the shell completes its text at runtime.
 * - `splices`: a bound value holding it splices faithfully in place of a plain
 *   reference to the name (it stands for exactly what the shell would print).
 */
export type TagMeaning = Readonly<{ standsIn: boolean; leadingDot: boolean; runtime: boolean; splices: boolean }>;

/** One row of the tag table: the tag's reserved character, its part and its meaning. */
type TagRow<K extends WordTag> = Readonly<{ character: string; part: TagPart<K>; meaning: TagMeaning }>;

/**
 * A table row whose character is exactly one UTF-16 code unit, so the tag
 * renders as one position of guard text: two renderings of one scan that
 * differ only in which tag a substitution stands as are then aligned position
 * for position (`substitutionViews` in core/shell-substitution relies on it).
 * A row that breaks this throws when the module loads, so no build ships it.
 */
function tagRow<K extends WordTag>(kind: K, character: string, meaning: TagMeaning): TagRow<K> {
  if (character.length !== 1) {
    throw new Error(`the ${kind} tag's character must be one UTF-16 code unit, got ${JSON.stringify(character)}`);
  }
  return Object.freeze({ character, part: Object.freeze({ kind }) as TagPart<K>, meaning: Object.freeze(meaning) });
}

/**
 * The one tag table: each tag's reserved character, its part and what it
 * means (`TagMeaning`). `∗` (U+2217) is the opaque output, which a refusal
 * shows where a substitution's output goes: unknown text that matches like
 * `*`, may produce a leading `.`, is completed at runtime and splices as what
 * the substitution prints. `≡` (U+2261) is a known word: one static operand
 * whose text the guard reads from the body, so it matches only itself and
 * never splices. Total over {@link WordTag}, so a new tag does not compile
 * until it has a character, a part and a meaning here.
 */
const TAG_TABLE: { readonly [K in WordTag]: TagRow<K> } = Object.freeze({
  opaque: tagRow("opaque", "∗", { standsIn: true, leadingDot: true, runtime: true, splices: true }),
  "known-word": tagRow("known-word", "≡", { standsIn: false, leadingDot: false, runtime: false, splices: false }),
});

const TAG_OF_CHARACTER: ReadonlyMap<string, WordTag> = new Map(
  (Object.keys(TAG_TABLE) as WordTag[]).map((tag) => [TAG_TABLE[tag].character, tag]),
);

/** A substitution's output the guard cannot know. */
export const OPAQUE_PART: TagPart = TAG_TABLE.opaque.part;

/** A known heredoc word's output: a static operand. */
export const KNOWN_WORD_PART: TagPart = TAG_TABLE["known-word"].part;

/** The tag one character of guard text stands for, or null for literal text. */
export const tagAt = (character: string | undefined): WordTag | null =>
  character === undefined ? null : TAG_OF_CHARACTER.get(character) ?? null;

/** What a tag part means. */
export const tagMeaning = (part: TagPart): TagMeaning => TAG_TABLE[part.kind].meaning;

/** What the tag one character of guard text stands for means, or null for literal text. */
export function tagMeaningAt(character: string | undefined): TagMeaning | null {
  const tag = tagAt(character);
  return tag === null ? null : TAG_TABLE[tag].meaning;
}

/** The guard text for a sequence of parts. A literal part this module did not
 *  mint throws (`LiteralPart.textOf`). */
export const renderWordParts = (parts: readonly WordPart[]): string =>
  parts.map((part) => (part.kind === "literal" ? LiteralPart.textOf(part) : TAG_TABLE[part.kind].character)).join("");

/**
 * Any text read into its parts: each tag character is its tag, and the text
 * between them is literal; adjacent literal text is one part. Total, so it is
 * how text from outside the codec — the command line, operator configuration —
 * becomes parts, and `renderWordParts(wordParts(text))` is `text`.
 */
export function wordParts(text: string): readonly WordPart[] {
  const parts: WordPart[] = [];
  let literal = "";
  for (const character of text) {
    const tag = tagAt(character);
    if (tag === null) {
      literal += character;
      continue;
    }
    if (literal !== "") parts.push(new LiteralPart(literal));
    literal = "";
    parts.push(TAG_TABLE[tag].part);
  }
  if (literal !== "") parts.push(new LiteralPart(literal));
  return parts;
}

/** Does the text hold a tag whose text the shell completes at runtime ({@link TagMeaning}`.runtime`)? */
export const holdsRuntimeTag = (text: string): boolean => [...text].some((character) => tagMeaningAt(character)?.runtime === true);

/** Does the text hold any part the guard did not read from the command line? */
export const holdsAnyTag = (text: string): boolean => [...text].some((character) => tagAt(character) !== null);
