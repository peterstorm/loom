/**
 * The XML 1.0 Char production (XML 1.0, fifth edition, section 2.2), and
 * where a text first leaves it. A document holding any other code point is
 * not well-formed XML, whatever its markup says: a C0 control other than TAB,
 * LF and CR, a surrogate code unit that is not half of a pair, U+FFFE or
 * U+FFFF. Loom refuses such a report; making the runner write only XML
 * characters is the runner's job, never Loom's.
 */

/** One code point outside the XML 1.0 Char production, and where it stands. */
export type IllegalXmlCharacter = Readonly<{
  /** The code point; a lone surrogate is its own code unit (U+D800..U+DFFF). */
  codePoint: number;
  /** 1-based. CR LF, CR and LF each end one line, as XML end-of-line handling reads them. */
  line: number;
  /** 1-based, counted in Unicode characters (a surrogate pair is one). */
  column: number;
}>;

/** Every code point XML 1.0 forbids; with the `u` flag a lone surrogate is one code point and matches. */
const NON_XML_CHARACTER = /[^\t\n\r -퟿-�\u{10000}-\u{10FFFF}]/u;

const LINE_BREAK = /\r\n|\r|\n/gu;

/** The first code point of `text` outside the XML 1.0 Char production, or null when every one is an XML character. */
export function firstIllegalXmlCharacter(text: string): IllegalXmlCharacter | null {
  const index = text.search(NON_XML_CHARACTER);
  if (index < 0) return null;
  const before = text.slice(0, index);
  let line = 1;
  let lineStart = 0;
  for (const lineBreak of before.matchAll(LINE_BREAK)) {
    line += 1;
    lineStart = lineBreak.index + lineBreak[0].length;
  }
  // `index` is a code-unit index; the column counts the characters before it on its line.
  const column = Array.from(before.slice(lineStart)).length + 1;
  return Object.freeze({ codePoint: text.codePointAt(index) ?? 0, line, column });
}

/** `U+FFFF`, `U+0001`, `U+1F600`: a code point as Unicode writes it. */
export const unicodeNotation = (codePoint: number): string =>
  `U+${codePoint.toString(16).toUpperCase().padStart(4, "0")}`;
