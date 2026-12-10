import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { firstIllegalXmlCharacter, unicodeNotation } from "../../src/core/xml-characters";

/** The XML 1.0 Char production, written out independently of the module's regular expression. */
const isXmlCharacter = (codePoint: number): boolean =>
  codePoint === 0x9 || codePoint === 0xa || codePoint === 0xd ||
  (codePoint >= 0x20 && codePoint <= 0xd7ff) ||
  (codePoint >= 0xe000 && codePoint <= 0xfffd) ||
  (codePoint >= 0x10000 && codePoint <= 0x10ffff);

/** Oracle: walk the text one code point at a time (a lone surrogate is its own), tracking line and column. */
function walk(text: string): ReturnType<typeof firstIllegalXmlCharacter> {
  let line = 1;
  let column = 1;
  let previousCr = false;
  for (const character of text) {
    const codePoint = character.codePointAt(0)!;
    if (!isXmlCharacter(codePoint)) return { codePoint, line, column };
    if (character === "\n" && previousCr) {
      previousCr = false;
      continue;
    }
    if (character === "\r" || character === "\n") {
      line += 1;
      column = 1;
    } else {
      column += 1;
    }
    previousCr = character === "\r";
  }
  return null;
}

const xmlCharacter = fc.oneof(
  fc.constantFrom("\t", "\n", "\r", "\r\n", "퟿", "", "�", "\u{10000}", "\u{1F600}", "\u{10FFFF}"),
  fc.string({ unit: "grapheme", maxLength: 3 }),
).filter((text) => Array.from(text).every((character) => isXmlCharacter(character.codePointAt(0)!)));

const illegalCharacter = fc.constantFrom(
  "\u0000", "\u0001", "\u0008", "\u000B", "\u000C", "\u001F", "\uD800", "\uDBFF", "\uDC00", "\uDFFF", "￾", "￿",
);

describe("firstIllegalXmlCharacter — the XML 1.0 Char production", () => {
  it.each([
    ["U+FFFF", "ab￿c", { codePoint: 0xffff, line: 1, column: 3 }],
    ["U+FFFE", "￾", { codePoint: 0xfffe, line: 1, column: 1 }],
    ["a C0 control", "x\n\u0001", { codePoint: 0x1, line: 2, column: 1 }],
    ["NUL", "\u0000", { codePoint: 0x0, line: 1, column: 1 }],
    ["a lone high surrogate before a plain character", "a\uD800b", { codePoint: 0xd800, line: 1, column: 2 }],
    ["a lone high surrogate at the end", "a\uD800", { codePoint: 0xd800, line: 1, column: 2 }],
    ["a lone low surrogate", "\uDC00", { codePoint: 0xdc00, line: 1, column: 1 }],
    ["two high surrogates in a row", "\uD800𐀀", { codePoint: 0xd800, line: 1, column: 1 }],
    ["a character after an astral one, counted as one column", "\u{1F600}￿", { codePoint: 0xffff, line: 1, column: 2 }],
    ["CR LF as one line break", "a\r\nb￿", { codePoint: 0xffff, line: 2, column: 2 }],
    ["a lone CR as one line break", "a\r\rb￿", { codePoint: 0xffff, line: 3, column: 2 }],
    ["only the first of several", "￾￿", { codePoint: 0xfffe, line: 1, column: 1 }],
  ])("finds %s with its line and column", (_name, text, expected) => {
    expect(firstIllegalXmlCharacter(text)).toEqual(expected);
  });

  it("accepts every boundary of the production", () => {
    expect(firstIllegalXmlCharacter("\t\n\r ퟿�\u{10000}\u{1F600}\u{10FFFF}")).toBeNull();
    expect(firstIllegalXmlCharacter("")).toBeNull();
  });

  it("finds nothing in a text of XML characters", () => {
    fc.assert(fc.property(fc.array(xmlCharacter), (parts) => {
      expect(firstIllegalXmlCharacter(parts.join(""))).toBeNull();
    }));
  });

  it("finds the first illegal character exactly where a code-point walk does", () => {
    fc.assert(fc.property(fc.array(xmlCharacter), illegalCharacter, fc.array(fc.oneof(xmlCharacter, illegalCharacter)), (before, illegal, after) => {
      // A high surrogate directly before a low one would pair them: keep the injected character lone.
      const prefix = before.join("");
      const text = `${prefix}${illegal}${illegal >= "\uD800" && illegal <= "\uDBFF" ? "x" : ""}${after.join("")}`;
      const found = firstIllegalXmlCharacter(text);
      expect(found).toEqual(walk(text));
      expect(found?.codePoint).toBe(illegal.codePointAt(0));
    }));
  });
});

describe("unicodeNotation", () => {
  it("writes at least four upper-case hex digits", () => {
    expect([0x1, 0xffff, 0xd800, 0x1f600].map(unicodeNotation)).toEqual(["U+0001", "U+FFFF", "U+D800", "U+1F600"]);
  });
});
