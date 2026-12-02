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
 * character and its part; rendering and reading are both derived from it. Code
 * writes a tag by rendering a {@link WordPart} and reads one through
 * {@link tagAt} / {@link wordParts}; nothing compares text against a tag
 * character, and no tag is spelled with letters a pattern or a classifier
 * could read as a word.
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
 * The one tag table: each tag's reserved character and its part. `∗` (U+2217)
 * is the opaque output, which a refusal shows where a substitution's output
 * goes, and `≡` (U+2261) is a known word. Total over {@link WordTag}, so a new
 * tag does not compile until it has a character and a part here. Each
 * character is one UTF-16 code unit, so a tag renders as exactly one position
 * of guard text: two renderings of one scan that differ only in which tag a
 * substitution stands as are aligned position for position
 * (`substitutionViews` in core/shell-substitution relies on it).
 */
const TAG_TABLE: { readonly [K in WordTag]: Readonly<{ character: string; part: TagPart<K> }> } = Object.freeze({
  opaque: Object.freeze({ character: "\u2217", part: Object.freeze({ kind: "opaque" }) }),
  "known-word": Object.freeze({ character: "\u2261", part: Object.freeze({ kind: "known-word" }) }),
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

/** Does the text hold a part of this kind? */
export const holdsTag = (text: string, tag: WordTag): boolean => [...text].some((character) => tagAt(character) === tag);

/** Does the text hold any part the guard did not read from the command line? */
export const holdsAnyTag = (text: string): boolean => [...text].some((character) => tagAt(character) !== null);
