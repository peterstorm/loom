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
 * place that knows those characters. Code writes a tag by rendering a
 * {@link WordPart} and reads one through {@link tagAt} / {@link wordParts};
 * nothing compares text against a tag character, and no tag is spelled with
 * letters a pattern or a classifier could read as a word.
 *
 * A tag character the command line itself holds reads as its tag. That errs
 * in one direction only: an opaque tag is unknown text, which is judged no
 * less strictly than literal text; a known-word tag is judged exactly as a
 * literal character outside the literal class is (static, not a glob, not
 * literal-readable).
 */

import { match } from "ts-pattern";

/** One part of a guard word. */
export type WordPart =
  | Readonly<{ kind: "literal"; text: string }>
  | Readonly<{ kind: "opaque" }>
  | Readonly<{ kind: "known-word" }>;

/** The kinds of part the guard did not read from the command line. */
export type WordTag = Exclude<WordPart["kind"], "literal">;

export const literalPart = (text: string): WordPart => Object.freeze({ kind: "literal", text });

/** A substitution's output the guard cannot know. */
export const OPAQUE_PART: WordPart = Object.freeze({ kind: "opaque" });

/** A known heredoc word's output: a static operand. */
export const KNOWN_WORD_PART: WordPart = Object.freeze({ kind: "known-word" });

/** Each tag's reserved character: `∗` (U+2217) for the opaque output, which a
 *  refusal shows where a substitution's output goes, and `≡` (U+2261) for a
 *  known word. */
const TAG_CHARACTER: Readonly<Record<WordTag, string>> = Object.freeze({
  opaque: "\u2217",
  "known-word": "\u2261",
});

const TAG_OF_CHARACTER: ReadonlyMap<string, WordTag> = new Map(
  (Object.keys(TAG_CHARACTER) as WordTag[]).map((tag) => [TAG_CHARACTER[tag], tag]),
);

/** The guard text for a sequence of parts. */
export const renderWordParts = (parts: readonly WordPart[]): string =>
  parts.map((part) => match(part)
    .with({ kind: "literal" }, ({ text }) => text)
    .with({ kind: "opaque" }, () => TAG_CHARACTER.opaque)
    .with({ kind: "known-word" }, () => TAG_CHARACTER["known-word"])
    .exhaustive()).join("");

/** The tag one character of guard text stands for, or null for literal text. */
export const tagAt = (character: string | undefined): WordTag | null =>
  character === undefined ? null : TAG_OF_CHARACTER.get(character) ?? null;

/** A guard text read back into its parts; adjacent literal text is one part. */
export function wordParts(text: string): readonly WordPart[] {
  const parts: WordPart[] = [];
  let literal = "";
  for (const character of text) {
    const tag = tagAt(character);
    if (tag === null) {
      literal += character;
      continue;
    }
    if (literal !== "") parts.push(literalPart(literal));
    literal = "";
    parts.push(match(tag).with("opaque", () => OPAQUE_PART).with("known-word", () => KNOWN_WORD_PART).exhaustive());
  }
  if (literal !== "") parts.push(literalPart(literal));
  return parts;
}

/** Does the text hold a part of this kind? */
export const holdsTag = (text: string, tag: WordTag): boolean => [...text].some((character) => tagAt(character) === tag);

/** Does the text hold any part the guard did not read from the command line? */
export const holdsAnyTag = (text: string): boolean => [...text].some((character) => tagAt(character) !== null);
