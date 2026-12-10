/**
 * Whether an XML document is well-formed XML 1.0, and if not, the first place
 * it fails. Two judges see a document: the Char production
 * (`firstIllegalXmlCharacter`) and the XML grammar, which the caller's parser
 * owns and reports through its error event. A `WellFormednessCheck` collects
 * the parser's first error and, at the end, names whichever defect comes
 * first in the text the parser consumed.
 *
 * Pure: the check's one mutable slot (the parser's first error) never escapes
 * the parse that owns it.
 */

import { match } from "ts-pattern";
import { firstIllegalXmlCharacter, type IllegalXmlCharacter } from "./xml-characters";

/**
 * The first place an XML document stops being well-formed XML 1.0. `line`
 * and `column` are 1-based, and a column counts Unicode characters.
 * - `illegal-character`: a code point outside the XML 1.0 Char production
 *   (`firstIllegalXmlCharacter`): a C0 control other than TAB, LF and CR, a
 *   lone surrogate, U+FFFE or U+FFFF. Loom never strips one: the runner must
 *   not write it.
 * - `syntax`: the XML grammar refuses the markup (an unclosed tag, a stray
 *   ampersand, an unbound namespace prefix), worded and placed as saxes
 *   reports it.
 */
export type XmlWellFormednessDefect =
  | (Readonly<{ kind: "illegal-character" }> & IllegalXmlCharacter)
  | Readonly<{ kind: "syntax"; problem: string; line: number; column: number }>;

/** `U+FFFF`, `U+0001`, `U+1F600`: a code point as Unicode writes it. */
export const unicodeNotation = (codePoint: number): string =>
  `U+${codePoint.toString(16).toUpperCase().padStart(4, "0")}`;

/** What is wrong with the document, and where: "U+FFFF at line 815, column 9 is not an XML 1.0 character". */
export const describeXmlWellFormednessDefect = (defect: XmlWellFormednessDefect): string =>
  match(defect)
    .with({ kind: "illegal-character" }, ({ codePoint, line, column }) =>
      `${unicodeNotation(codePoint)} at line ${line}, column ${column} is not an XML 1.0 character`)
    .with({ kind: "syntax" }, ({ problem, line, column }) => `${problem} at line ${line}, column ${column}`)
    .exhaustive();

/** Saxes prefixes each error message with its line and column (no `fileName` option is set);
 *  the defect keeps the position as numbers, so the prose drops it. */
const saxesProblem = (error: Error): string => error.message.replace(/^\d+:\d+: /u, "").replace(/\.$/u, "");

/** The defect that comes first in the document. An illegal character wins a tie, since saxes
 *  reports most of them as a syntax error of its own at the same place. */
function earlierDefect(
  character: XmlWellFormednessDefect | null,
  syntax: XmlWellFormednessDefect | null,
): XmlWellFormednessDefect | null {
  if (character === null || syntax === null) return character ?? syntax;
  return syntax.line < character.line || (syntax.line === character.line && syntax.column < character.column)
    ? syntax
    : character;
}

const isHighSurrogate = (unit: number): boolean => unit >= 0xd800 && unit <= 0xdbff;
const isLowSurrogate = (unit: number): boolean => unit >= 0xdc00 && unit <= 0xdfff;

/**
 * The first `consumed` code units of `text`, widened by one when the cut would
 * split a surrogate pair: a parser fed in chunks carries the pair's high half
 * to the next chunk, so the pair is one legal character, not a lone surrogate.
 */
function consumedText(text: string, consumed: number): string {
  const end = Math.min(Math.max(consumed, 0), text.length);
  const splitsPair = end > 0 && end < text.length &&
    isHighSurrogate(text.charCodeAt(end - 1)) && isLowSurrogate(text.charCodeAt(end));
  return text.slice(0, splitsPair ? end + 1 : end);
}

/**
 * One document's well-formedness, judged alongside the parser that reads it.
 * - `syntaxError`: the parser's error event, with the parser's position when
 *   it raised it. Only the first is the defect: saxes keeps going, and later
 *   errors may only echo it.
 * - `firstDefect`: the first defect within the first `consumed` code units of
 *   the text (all of it when the parser read to the end), or null when that
 *   text is well-formed as far as both judges saw. A parse that stopped early
 *   passes how far it read, so both judges cover the same text and the defect
 *   named is never one a parser error earlier in the unread rest would precede.
 */
export type WellFormednessCheck = Readonly<{
  syntaxError: (error: Error, line: number, column: number) => void;
  firstDefect: (consumed?: number) => XmlWellFormednessDefect | null;
}>;

/** A check over `text`, the whole document the parser is about to read. */
export function checkWellFormedness(text: string): WellFormednessCheck {
  let syntax: XmlWellFormednessDefect | null = null;
  return Object.freeze({
    syntaxError: (error: Error, line: number, column: number): void => {
      syntax ??= Object.freeze({ kind: "syntax", problem: saxesProblem(error), line, column });
    },
    // The Char production is decided by `firstIllegalXmlCharacter` rather than saxes: saxes misses a
    // lone high surrogate, and reads the code unit after it as the pair's second half.
    firstDefect: (consumed: number = text.length): XmlWellFormednessDefect | null => {
      const illegal = firstIllegalXmlCharacter(consumedText(text, consumed));
      const character = illegal === null ? null : Object.freeze({ kind: "illegal-character" as const, ...illegal });
      return earlierDefect(character, syntax);
    },
  });
}
