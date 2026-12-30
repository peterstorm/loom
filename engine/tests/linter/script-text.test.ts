/** The small steps over a script's text that every syntax-shaped rule takes, each asked directly. */
import { describe, expect, it } from "vitest";
import { inlineFunction } from "../../src/linter/script-bindings";
import {
  expressionStart,
  isGrouping,
  isWordChar,
  located,
  nameBefore,
  receiverStart,
  scan,
  scriptText,
  significantBefore,
  significantFrom,
  ternaryQuestion,
} from "../../src/linter/script-text";

describe("reading a file", () => {
  it.each([
    ["a comment on one line", "/* a */ b", "        b"],
    ["a comment over two lines, whose break is kept", "/*a\nb*/ c", "   \n    c"],
  ])("blanks %s", (_name, source, code) => {
    expect(scriptText(source).code).toBe(code);
  });

  it("finds each site's line and that line's text, the last one's without a line break too", () => {
    expect(located("ab\ncd", [{ at: 0 }, { at: 4 }])).toEqual([
      { site: { at: 0 }, line: 1, text: "ab" },
      { site: { at: 4 }, line: 2, text: "cd" },
    ]);
  });
});

describe("a step over the characters", () => {
  it("takes the end of the text for no word", () => {
    expect(isWordChar(undefined)).toBe(false);
  });

  it.each([[" "], ["\t"], ["\n"], ["\r"], ["\u00a0"], ["\u2028"], ["\u2029"], ["\ufeff"]])("steps over the white space %j both ways", (space) => {
    expect(significantFrom(`${space}a`, 0)).toBe(1);
    expect(significantBefore(`a${space}`, 2)).toBe(0);
  });

  it("ends a stretch that nothing stops at the end of the text", () => {
    expect(scan(scriptText("a b"), 0, () => false)).toBe(3);
  });
});

describe("what stands before an operator or a bracket", () => {
  it.each([
    ["a name", "a.ok", { name: "a", at: 0 }],
    ["a member", "a.b.ok", null],
    ["an element", "a[0].ok", null],
  ])("is a plain name or not: %s", (_name, code, expected) => {
    expect(nameBefore(code, code.lastIndexOf("."))).toEqual(expected);
  });

  it.each([
    ["at the start of the text", "(a)", true],
    ["after an arrow", "() => (a)", true],
    ["after `return`", "return (a)", true],
    ["after an operator", "!(a)", true],
    ["after a name", "f(a)", false],
    ["after type arguments", "f<T>(a)", false],
  ])("makes a `(` a grouping or a call: %s", (_name, code, expected) => {
    expect(isGrouping(code, code.lastIndexOf("("))).toBe(expected);
  });

  it.each([
    ["a chain", "x = a.b[0].c", ".c", "a"],
    ["a chain broken before a dot", "x = a\n  .b", ".b", "a"],
    ["a chain broken before a `?.`", "x = a\n  ?.b", "?.b", "a"],
    ["a non-null name", "x = a!.b", ".b", "a"],
    ["a negated name", "!a.b", ".b", "a"],
    ["a `)` that nothing opened", ").b", ".b", ".b"],
  ])("is where a receiver begins: %s", (_name, source, access, start) => {
    expect(receiverStart(scriptText(source), source.indexOf(access))).toBe(source.indexOf(start));
  });
});

describe("where an expression begins", () => {
  it.each([
    ["at the start of the text", "a && here", 0],
    ["after an assignment", "x = a && here", 3],
    ["after a comma, past a call with its own", "x, f(b, c) && here", 2],
    ["at the start, before a `)` that nothing opened", "x, b) && here", 0],
  ])("is found: %s", (_name, source, expected) => {
    expect(expressionStart(scriptText(source), source.indexOf("here"))).toBe(expected);
  });
});

describe("the ternary a `:` belongs to", () => {
  it.each([
    ["the one it closes", "a ? b : c", 2],
    ["the outer of two", "a ? b ? c : d : e", 2],
    ["one whose arm asserts a type", "a ? (b) as C : d", 2],
    ["one whose arm is an object", "a ? {} : b", 2],
    ["none, past a statement's block", "a ? {} b : c", -1],
    ["none, past a comma", "a ? b, c : d", -1],
    ["none, past a semicolon", "a ? b; c : d", -1],
    ["none, inside a bracket", "a ? (b : c", -1],
    ["none, past a `)` that nothing opened", "a ? b) : c", -1],
    ["none in the text", "c : d", -1],
  ])("is %s", (_name, source, expected) => {
    expect(ternaryQuestion(scriptText(source), source.lastIndexOf(":"))).toBe(expected);
  });
});

describe("an inline function", () => {
  it("is none while its parameter list is not closed, whatever stands at the start of the file", () => {
    const source = "{ load().catch((";
    expect(inlineFunction(scriptText(source), source.lastIndexOf("("))).toBeNull();
  });
});
