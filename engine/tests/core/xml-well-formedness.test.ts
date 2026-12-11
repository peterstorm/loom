/**
 * The well-formedness check names the first defect in the text the parser
 * consumed: the Char production and the parser's first grammar error, judged
 * by position, an illegal character winning a tie.
 */

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  checkWellFormedness,
  describeXmlWellFormednessDefect,
  unicodeNotation,
  type XmlWellFormednessDefect,
} from "../../src/core/xml-well-formedness";

/** What saxes raises: its message carries the position, as `line:column: problem.`. */
const saxesError = (line: number, column: number, problem: string): Error => new Error(`${line}:${column}: ${problem}.`);

const syntax = (line: number, column: number, problem = "unexpected close tag"): XmlWellFormednessDefect =>
  ({ kind: "syntax", problem, line, column });
const illegal = (codePoint: number, line: number, column: number): XmlWellFormednessDefect =>
  ({ kind: "illegal-character", codePoint, line, column });

/** One check over `text`, fed the given parser errors in order. */
function checked(text: string, ...errors: readonly (readonly [line: number, column: number, problem?: string])[]) {
  const check = checkWellFormedness(text);
  for (const [line, column, problem = "unexpected close tag"] of errors) check.syntaxError(saxesError(line, column, problem), line, column);
  return check;
}

describe("checkWellFormedness: the first defect", () => {
  it("is null for a text of XML characters the parser raised nothing over", () => {
    expect(checked("<a>\u{1F600}</a>").firstDefect()).toBeNull();
  });

  it("is the illegal character when the parser raised nothing", () => {
    expect(checked("ab￿").firstDefect()).toEqual(illegal(0xffff, 1, 3));
  });

  it("is the parser's error, its position prefix and full stop dropped from the problem, when every character is legal", () => {
    expect(checked("<a></b>", [1, 7]).firstDefect()).toEqual(syntax(1, 7));
  });

  it("is the parser's first error: later ones may only echo it", () => {
    expect(checked("<a></b>", [1, 7], [1, 8, "unclosed tag: a"]).firstDefect()).toEqual(syntax(1, 7));
  });

  it("is whichever comes first, by line and then by column", () => {
    const text = "ab￿\nxyz";
    expect(checked(text, [1, 2]).firstDefect()).toEqual(syntax(1, 2));
    expect(checked(text, [1, 4]).firstDefect()).toEqual(illegal(0xffff, 1, 3));
    expect(checked(text, [2, 1]).firstDefect()).toEqual(illegal(0xffff, 1, 3));
    expect(checked("ab\nc￿", [1, 9]).firstDefect()).toEqual(syntax(1, 9));
  });

  it("is the illegal character on a tie: saxes raises most of them as its own error at the same place", () => {
    expect(checked("ab￿", [1, 3]).firstDefect()).toEqual(illegal(0xffff, 1, 3));
  });

  it("orders the two by position, for any placement", () => {
    fc.assert(fc.property(
      fc.integer({ min: 1, max: 4 }), fc.integer({ min: 1, max: 6 }), fc.integer({ min: 1, max: 4 }), fc.integer({ min: 1, max: 6 }),
      (characterLine, characterColumn, syntaxLine, syntaxColumn) => {
        const lines = Array.from({ length: 4 }, (_, index) =>
          index + 1 === characterLine ? `${"x".repeat(characterColumn - 1)}\u0001` : "x");
        const found = checked(lines.join("\n"), [syntaxLine, syntaxColumn]).firstDefect();
        const syntaxFirst = syntaxLine < characterLine || (syntaxLine === characterLine && syntaxColumn < characterColumn);
        expect(found).toEqual(syntaxFirst ? syntax(syntaxLine, syntaxColumn) : illegal(0x1, characterLine, characterColumn));
      },
    ));
  });
});

describe("checkWellFormedness: a parse that stopped early", () => {
  it("judges only the code units it consumed", () => {
    expect(checked("abc￿").firstDefect(3)).toBeNull();
    expect(checked("abc￿").firstDefect(4)).toEqual(illegal(0xffff, 1, 4));
  });

  it("still names the parser's error, which lies within what it consumed", () => {
    expect(checked("ab<￿", [1, 3]).firstDefect(3)).toEqual(syntax(1, 3));
  });

  it("never splits a surrogate pair at the cut: the pair is one legal character", () => {
    expect(checked("a\u{1F600}b").firstDefect(2)).toBeNull();
    expect(checked("a\uD800b").firstDefect(2)).toEqual(illegal(0xd800, 1, 2));
  });
});

describe("describeXmlWellFormednessDefect", () => {
  it("names an illegal character by its Unicode notation and place", () => {
    expect(describeXmlWellFormednessDefect(illegal(0xffff, 815, 9))).toBe("U+FFFF at line 815, column 9 is not an XML 1.0 character");
  });

  it("names a grammar error in saxes' words, then its place", () => {
    expect(describeXmlWellFormednessDefect(syntax(2, 18))).toBe("unexpected close tag at line 2, column 18");
  });
});

describe("unicodeNotation", () => {
  it("writes at least four upper-case hex digits", () => {
    expect([0x1, 0xffff, 0xd800, 0x1f600].map(unicodeNotation)).toEqual(["U+0001", "U+FFFF", "U+D800", "U+1F600"]);
  });
});
