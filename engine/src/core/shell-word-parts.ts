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
 * A literal part never holds a tag character: {@link literalPart} refuses such
 * text, so every part list renders and reads back to itself. Text from outside
 * the codec — the command line, or operator configuration such as
 * `LOOM_SUBAGENT_DIR` — is read with {@link wordParts}, which reads a tag
 * character it holds as its tag. That errs in one direction only: an opaque
 * tag is unknown text, which is judged no less strictly than literal text; a
 * known-word tag is judged exactly as a literal character outside the literal
 * class is (static, not a glob, not literal-readable).
 */

import type { DomainResult } from "./orchestration-contract";

/** The kinds of part the guard did not read from the command line. */
export type WordTag = "opaque" | "known-word";

/** A tag's part: the tag alone, carrying no text. */
type TagPart<K extends WordTag = WordTag> = K extends WordTag ? Readonly<{ kind: K }> : never;

/** Text holding no tag character, minted only by this module. */
export type LiteralText = string & { readonly __brand: "LiteralText" };

/** Text the guard read from the command line. */
export type LiteralPart = Readonly<{ kind: "literal"; text: LiteralText }>;

/** One part of a guard word. */
export type WordPart = LiteralPart | TagPart;

/** Why text cannot be one literal part: it holds this tag's character. */
export type LiteralRefusal = Readonly<{ kind: "holds-tag"; tag: WordTag; text: string }>;

/**
 * The one tag table: each tag's reserved character and its part. `∗` (U+2217)
 * is the opaque output, which a refusal shows where a substitution's output
 * goes, and `≡` (U+2261) is a known word. Total over {@link WordTag}, so a new
 * tag does not compile until it has a character and a part here.
 */
const TAG_TABLE: { readonly [K in WordTag]: Readonly<{ character: string; part: TagPart<K> }> } = Object.freeze({
  opaque: Object.freeze({ character: "\u2217", part: Object.freeze({ kind: "opaque" }) }),
  "known-word": Object.freeze({ character: "\u2261", part: Object.freeze({ kind: "known-word" }) }),
});

const TAG_OF_CHARACTER: ReadonlyMap<string, WordTag> = new Map(
  (Object.keys(TAG_TABLE) as WordTag[]).map((tag) => [TAG_TABLE[tag].character, tag]),
);

/** A substitution's output the guard cannot know. */
export const OPAQUE_PART: WordPart = TAG_TABLE.opaque.part;

/** A known heredoc word's output: a static operand. */
export const KNOWN_WORD_PART: WordPart = TAG_TABLE["known-word"].part;

/** The tag one character of guard text stands for, or null for literal text. */
export const tagAt = (character: string | undefined): WordTag | null =>
  character === undefined ? null : TAG_OF_CHARACTER.get(character) ?? null;

/** A literal part of text already known to hold no tag character. */
const mintLiteral = (text: string): LiteralPart => Object.freeze({ kind: "literal", text: text as LiteralText });

/**
 * `text` as one literal part, or a refusal naming the first tag it holds. A
 * caller holding text it did not spell itself reads it with
 * {@link wordParts} instead, which never refuses.
 */
export function literalPart(text: string): DomainResult<LiteralPart, LiteralRefusal> {
  const tag = [...text].map(tagAt).find((found): found is WordTag => found !== null);
  return tag === undefined
    ? Object.freeze({ ok: true, value: mintLiteral(text) })
    : Object.freeze({ ok: false, error: Object.freeze({ kind: "holds-tag", tag, text }) });
}

/** The guard text for a sequence of parts. */
export const renderWordParts = (parts: readonly WordPart[]): string =>
  parts.map((part) => (part.kind === "literal" ? part.text : TAG_TABLE[part.kind].character)).join("");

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
    if (literal !== "") parts.push(mintLiteral(literal));
    literal = "";
    parts.push(TAG_TABLE[tag].part);
  }
  if (literal !== "") parts.push(mintLiteral(literal));
  return parts;
}

/** Does the text hold a part of this kind? */
export const holdsTag = (text: string, tag: WordTag): boolean => [...text].some((character) => tagAt(character) === tag);

/** Does the text hold any part the guard did not read from the command line? */
export const holdsAnyTag = (text: string): boolean => [...text].some((character) => tagAt(character) !== null);
