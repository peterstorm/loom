/**
 * The comment lexer behind a comment-only Change Class (ADR-0094): it removes
 * comments and nothing a reader could execute, refuses what it cannot read,
 * and agrees with the TypeScript parser on every token it keeps, for a source
 * that parser reads without a syntax error.
 */
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import ts from "typescript";
import { commentStrippedSource, commentStrippedSourceOf, luaCommentStrippedSource } from "../../src/core/comment-lexer";
import { parseModule, syntaxErrorsOf } from "../../src/core/owner-verification/import-graph";

const LINE_SEPARATOR = String.fromCharCode(0x2028);
const PARAGRAPH_SEPARATOR = String.fromCharCode(0x2029);

describe("commentStrippedSource removes comments and nothing a reader could execute", () => {
  it("keeps comment markers inside strings, templates and regular expressions", () => {
    const source = "const a = '// no'; const b = \"/* no */\"; const c = `// ${d} /* no */`; const e = /\\/\\//g;\n";
    expect(commentStrippedSource(source)).toBe(source.trimEnd());
  });

  it("keeps a line break where a block comment held one, so automatic semicolon insertion reads the same", () => {
    expect(commentStrippedSource("return /*\n*/ x")).toBe("return\nx");
    expect(commentStrippedSource("return /* */ x")).toBe("return x");
  });

  it("refuses a division followed by a comment on its line, and unterminated literals", () => {
    expect(commentStrippedSource("a = b / c; // half")).toBeNull();
    expect(commentStrippedSource("a = 'open")).toBeNull();
    expect(commentStrippedSource("a = /* open")).toBeNull();
    expect(commentStrippedSource("a = `open")).toBeNull();
  });

  it("refuses a source holding a lone carriage return, U+2028 or U+2029, which end a JavaScript line comment", () => {
    // In JavaScript `// c\rx = 1` is a comment and then code; a lexer ending
    // the comment only at \n would swallow `x = 1` as comment text.
    expect(commentStrippedSource("// c\rx = 1;\n")).toBeNull();
    expect(commentStrippedSource(`// c${LINE_SEPARATOR}x = 1;\n`)).toBeNull();
    expect(commentStrippedSource(`// c${PARAGRAPH_SEPARATOR}x = 1;\n`)).toBeNull();
    expect(commentStrippedSource(`const s = "${LINE_SEPARATOR}";\n`)).toBeNull();
  });

  it("keeps the blanks after a division as written, since that `/` may open a regular expression", () => {
    // After `)` a `/` is a division in `(a) / b` but a regular expression in
    // `if (x) /a  b/.test(s)`: collapsing its blanks would make two different
    // patterns strip alike. The CI counterexample `)/  a` is the same shape.
    const wide = commentStrippedSource("if (x) /a  b/.test(s);\n");
    const narrow = commentStrippedSource("if (x) /a b/.test(s);\n");
    expect(wide).not.toBeNull();
    expect(wide).not.toBe(narrow);
    expect(commentStrippedSource(")/  a")).toBe(")/  a");
    expect(commentStrippedSource("x = (a)  /  b;\n  y = 1;\n")).toBe("x = (a) /  b;\ny = 1;");
  });

  it("reads a `/` after `++` or `--` as a division, and refuses a pattern whose slash may open a comment", () => {
    // The soak counterexample: after `a++` the `/` divides, so `/ /*` holds a
    // block comment that a regular-expression reading would swallow.
    expect(commentStrippedSource("a++/ /*\n*//* block */a")).toBeNull();
    expect(commentStrippedSource("a++ / b;\n")).toBe("a++ / b;");
    expect(commentStrippedSource("x = / /* y */;\n")).toBeNull();
    expect(commentStrippedSource("x = /[/*]/;\n")).toBeNull();
    expect(commentStrippedSource("x = a + +/re/;\n")).toBe("x = a + +/re/;");
  });

  it("refuses a template literal on a line where a `/` was read as a division", () => {
    // `if (x) /`/` is a pattern holding a backtick: read as a division, the
    // backtick would open a template whose end the lexer would misplace.
    expect(commentStrippedSource("if (x) /`/.test(s);\ny = `a\n/* b */ c`;\n// `\n")).toBeNull();
  });

  it("reads a CRLF source as it reads the LF one", () => {
    expect(commentStrippedSource("// c\r\nx = 1;\r\n")).toBe(commentStrippedSource("// c\nx = 1;\n"));
    expect(commentStrippedSource("// c\r\nx = 1;\r\n")).toBe("x = 1;");
  });
});

const fragment = fc.constantFrom(
  "a", "b1", "return", " ", "  ", "\t", "\n", "\n\n", "(", ")", "{", "}", "[", "]", ";", ",", "=", "+", "++", "-", "--",
  "*", "/ ", "'s'", "\"d\"", "`t`", "`a${b}c`", "/re/g", "/[/]/", "// line\n", "/* block */", "/*\n*/", "x.y",
  "'//'", "\"/*\"", "`/* t */`", "\\", "'", "\"", "`", "${", "/*", "*/", "//", "\r\n", "\r",
);
const sourceArbitrary = fc.array(fragment, { maxLength: 40 }).map((parts) => parts.join(""));

describe("commentStrippedSource is idempotent", () => {
  it("on sources built from code fragments", () => {
    fc.assert(fc.property(sourceArbitrary, (source) => {
      const once = commentStrippedSource(source);
      if (once === null) return;
      expect(commentStrippedSource(once)).toBe(once);
    }), { numRuns: 2000 });
  });

  it("on arbitrary text", () => {
    fc.assert(fc.property(fc.string({ maxLength: 60 }), (source) => {
      const once = commentStrippedSource(source);
      if (once === null) return;
      expect(commentStrippedSource(once)).toBe(once);
    }), { numRuns: 2000 });
  });
});

/** Whether TypeScript reads `source` without a syntax error. Only then is there a token stream to compare with. */
const parses = (source: string): boolean => syntaxErrorsOf(parseModule("source.ts", source)).length === 0;

/**
 * The reference scanner: the non-trivia tokens the TypeScript parser reads
 * from `source`, as kind and text. JSDoc nodes are comments, not tokens.
 */
function tokensOf(source: string): readonly (readonly [ts.SyntaxKind, string])[] {
  const file = parseModule("source.ts", source);
  const tokens: (readonly [ts.SyntaxKind, string])[] = [];
  const isJsDoc = (node: ts.Node) => node.kind >= ts.SyntaxKind.FirstJSDocNode && node.kind <= ts.SyntaxKind.LastJSDocNode;
  const walk = (node: ts.Node): void => {
    const children = node.getChildren(file).filter((child) => !isJsDoc(child));
    if (children.length === 0) {
      if (node.kind !== ts.SyntaxKind.EndOfFileToken) tokens.push([node.kind, node.getText(file)] as const);
      return;
    }
    children.forEach(walk);
  };
  walk(file);
  return tokens;
}

type SourcePair = readonly [string, string];

/** Two sources with the same tokens, and a separator of its own after each. */
const tokenPair: fc.Arbitrary<SourcePair> = (() => {
  const trivia = fc.constantFrom(" ", "\n", "/* c */", "// c\n", "/*\n*/", "\t");
  const token = fc.constantFrom("a", "return", "(", ")", "{", "}", ";", "=", "+", "'s'", "`t`", "/re/g", "x.y", "1");
  return fc.array(fc.tuple(token, trivia, trivia), { minLength: 1, maxLength: 12 })
    .map((parts) => [parts.map(([text, one]) => text + one).join(""), parts.map(([text, , two]) => text + two).join("")]);
})();

/** Statements as their tokens. A separator may follow each token; a template's text is one token up to its `${`. */
const STATEMENTS = [
  ["const", "a", "=", "`x${", "b", "}y // z`", ";"],
  ["x", "=", "`${", "`a${", "{", "k", ":", "'}'", "}", ".", "k", "}`", "}/* t */`", ";"],
  ["if", "(", "a", ")", "{", "/re/g", ".", "test", "(", "\"/*\"", ")", ";", "}"],
  ["b", "=", "a", "?", "/[/]/", ":", "/b  c/", ";"],
  ["a", "=", "(", "b", ")", "/", "c", ";"],
  ["a", "++", ";"],
  ["f", "(", "'//'", ",", "{", "k", ":", "-", "1", "}", ")", ";"],
  ["function", "g", "(", ")", "{", "return", "typeof", "/re/", ";", "}"],
  ["type", "T", "=", "A", "<", "B", ">", ";"],
] as const;

/**
 * Two sources of the same statements, mostly without a syntax error. The two
 * separators after a token are of one kind, so the sources mostly strip alike.
 */
const statementPair: fc.Arbitrary<SourcePair> = (() => {
  const onLine = fc.constantFrom(" ", "  ", "\t", "/* c */", " /* ' ` */ ");
  const breaking = fc.constantFrom("\n", "\r\n", "// c\n", "/*\n*/", " // ' `\n");
  const separators = fc.oneof({ weight: 4, arbitrary: fc.tuple(onLine, onLine) }, { weight: 1, arbitrary: fc.tuple(breaking, breaking) });
  const statement = fc.constantFrom(...STATEMENTS).chain((tokens) =>
    fc.tuple(...tokens.map((text) => separators.map(([one, two]): SourcePair => [text + one, text + two]))));
  return fc.array(statement, { minLength: 1, maxLength: 4 })
    .map((statements) => [statements.flat().map(([one]) => one).join(""), statements.flat().map(([, two]) => two).join("")]);
})();

describe("commentStrippedSource is sound against the TypeScript parser, on sources that parser reads without a syntax error", () => {
  // Stripping keeps exactly the token stream: so two sources with equal
  // stripped forms have equal token streams, and a comment-only verdict never
  // hides a change the parser would read. fast-check draws another sample for
  // each one `fc.pre` turns away, and fails when it finds too few: every
  // property here judges 1500.
  it.each([
    ["code fragments", sourceArbitrary],
    ["whole statements", statementPair.map(([one]) => one)],
  ])("a source and its stripped form have the same non-trivia tokens: %s", (_what, sources) => {
    fc.assert(fc.property(sources, (source) => {
      const stripped = commentStrippedSource(source);
      fc.pre(stripped !== null && parses(source));
      expect(tokensOf(stripped)).toEqual(tokensOf(source));
    }), { numRuns: 1500 });
  });

  it.each([
    ["loose tokens", tokenPair],
    ["whole statements", statementPair],
  ])("two sources with equal stripped forms have the same non-trivia tokens: %s", (_what, pairs) => {
    fc.assert(fc.property(pairs, ([one, two]) => {
      const stripped = commentStrippedSource(one);
      fc.pre(one !== two && stripped !== null && stripped === commentStrippedSource(two) && parses(one) && parses(two));
      expect(tokensOf(one)).toEqual(tokensOf(two));
    }), { numRuns: 1500 });
  });

  // On these TypeScript's error recovery reads an unterminated template or
  // regular expression that takes the comment, or the blanks, with it
  // (loom#338).
  it.each([
    ["`${return}`/*\n*/", "`${return}`"],
    ["({*/,/ /*\n*/", "({*/,/"],
    ["({/ / /*\n*/", "({/ /"],
    ["+{/ */a/* block */", "+{/ */a"],
    ["*{/ / //", "*{/ /"],
    ["-{/ */a/*\n*/", "-{/ */a"],
    ["a/[/]/\r\n${/ /  a", "a/[/]/\n${/ / a"],
    ["[${/ */a/*\n*/", "[${/ */a"],
    ["*/}\\\n/ //", "*/}\\\n/"],
    ["*{/ / // line\n", "*{/ /"],
    ["({*/(/   a", "({*/(/ a"],
  ])("a source with a syntax error is outside that promise, and is still stripped by its own reading: %j", (source, stripped) => {
    expect(parses(source)).toBe(false);
    expect(commentStrippedSource(source)).toBe(stripped);
  });
});

/**
 * Lua (ADR-0149): `--` line comments and `--[[ ]]` / `--[==[ ]==]` long
 * comments, read beside Lua's short and long strings, so a comment marker
 * inside a string is never taken for a comment.
 */
describe("luaCommentStrippedSource removes Lua comments and nothing Lua would run", () => {
  it("removes a line comment and keeps the code before it", () => {
    expect(luaCommentStrippedSource("local x = 1 -- one\nreturn x\n")).toBe("local x = 1\nreturn x");
    expect(luaCommentStrippedSource("-- header\n-- more\nlocal M = {}\n")).toBe("local M = {}");
  });

  it("removes long comments of every level, keeping a line break where one spanned lines", () => {
    expect(luaCommentStrippedSource("local a = 1 --[[ one ]] local b = 2\n")).toBe("local a = 1 local b = 2");
    expect(luaCommentStrippedSource("--[[\nheader\n]]\nlocal M = {}\n")).toBe("local M = {}");
    expect(luaCommentStrippedSource("local a --[==[ x ]] still ]=] comment ]==] = 1\n")).toBe("local a = 1");
    expect(luaCommentStrippedSource("a --[[\n]] b")).toBe("a\nb");
  });

  it("reads `--[` that opens no long bracket as a line comment", () => {
    expect(luaCommentStrippedSource("local a = 1 --[ not long\nreturn a\n")).toBe("local a = 1\nreturn a");
    expect(luaCommentStrippedSource("local a = 1 --[= not long either\nreturn a\n")).toBe("local a = 1\nreturn a");
  });

  it("keeps `--` inside short and long strings as string text", () => {
    const source = "local a = \"x -- y\"\nlocal b = 'p --[[ q ]]'\nlocal c = [[ -- r ]]\nlocal d = [==[ ]] -- s ]==]\n";
    expect(luaCommentStrippedSource(source)).toBe(source.trimEnd());
    expect(luaCommentStrippedSource("local a = \"x -- y\"")).not.toBe(luaCommentStrippedSource("local a = \"x -- z\""));
  });

  it("keeps an escaped quote inside a short string", () => {
    expect(luaCommentStrippedSource("local a = \"q\\\" -- not a comment\" -- comment\n")).toBe("local a = \"q\\\" -- not a comment\"");
  });

  it("normalises the blanks between tokens and keeps long-string text verbatim", () => {
    expect(luaCommentStrippedSource("local   a =\t1\n\n\nreturn a  \n")).toBe("local a = 1\nreturn a");
    expect(luaCommentStrippedSource("local s = [[a\n\n  b]]\n")).toBe("local s = [[a\n\n  b]]");
  });

  it("refuses what it cannot read with certainty", () => {
    expect(luaCommentStrippedSource("local a = 'open\n")).toBeNull();
    expect(luaCommentStrippedSource("local a = \"open")).toBeNull();
    expect(luaCommentStrippedSource("--[[ open\nlocal a = 1\n")).toBeNull();
    expect(luaCommentStrippedSource("local s = [==[ open ]=]\n")).toBeNull();
    expect(luaCommentStrippedSource("local t = a[=[")).toBeNull();
    expect(luaCommentStrippedSource("local a = 1 -- c\rlocal b = 2\n")).toBeNull();
    // `\z` skips the line break after it: the lexer does not read that escape.
    expect(luaCommentStrippedSource("local a = \"x\\z\n  y\"\n")).toBeNull();
  });

  it("reads CRLF as one line break", () => {
    expect(luaCommentStrippedSource("-- h\r\nlocal a = 1\r\n")).toBe("local a = 1");
  });

  const LUA_TOKENS = [
    "local", "a", "b", "=", "1", "(", ")", "{", "}", ",", "..", "-", "#", "return",
    "'s--x'", "\"--[[y]]\"", "[[z -- w]]", "[==[ ]] ]==]",
  ] as const;
  const LUA_TRIVIA = [" ", "\n", " --[[c]] ", " -- c\n", " --[=[\nc\n]=] ", "  ", "\t"] as const;
  const luaSource = (tokens: readonly string[], separators: readonly string[]) =>
    tokens.map((text, index) => `${text}${separators[index] ?? " "}`).join("");

  it("is idempotent", () => {
    fc.assert(fc.property(
      fc.array(fc.constantFrom(...LUA_TOKENS), { minLength: 1, maxLength: 14 }),
      fc.array(fc.constantFrom(...LUA_TRIVIA), { maxLength: 14 }),
      (tokens, separators) => {
        const stripped = luaCommentStrippedSource(luaSource(tokens, separators));
        expect(stripped).not.toBeNull();
        expect(luaCommentStrippedSource(stripped ?? "")).toBe(stripped);
      }), { numRuns: 1000 });
  });

  it("property: two sources strip alike only when they hold the same tokens, and comments strip like blanks", () => {
    // The generator's token list is the ground truth: every separator is
    // whitespace or a comment, so a source holds exactly its list's tokens.
    const plain = (separators: readonly string[]) => separators.map((separator) => (separator.includes("\n") ? "\n" : " "));
    fc.assert(fc.property(
      fc.array(fc.constantFrom(...LUA_TOKENS), { minLength: 1, maxLength: 10 }),
      fc.array(fc.constantFrom(...LUA_TOKENS), { minLength: 1, maxLength: 10 }),
      fc.array(fc.constantFrom(...LUA_TRIVIA), { maxLength: 10 }),
      fc.array(fc.constantFrom(...LUA_TRIVIA), { maxLength: 10 }),
      (left, right, leftTrivia, rightTrivia) => {
        const one = luaCommentStrippedSource(luaSource(left, leftTrivia));
        const two = luaCommentStrippedSource(luaSource(right, rightTrivia));
        expect(one).not.toBeNull();
        expect(two).not.toBeNull();
        if (one === two) expect(left).toEqual(right);
        expect(one).toBe(luaCommentStrippedSource(luaSource(left, plain(leftTrivia))));
      }), { numRuns: 1500 });
  });
});

describe("commentStrippedSourceOf reads each language by its path", () => {
  it("reads TypeScript, JavaScript and Java with the C-family lexer and Lua with the Lua lexer", () => {
    for (const path of ["src/a.ts", "src/a.mts", "src/a.cjs", "src/a.js", "src/A.java"]) {
      expect(commentStrippedSourceOf(path, "// c\nx = 1;\n")).toBe("x = 1;");
    }
    expect(commentStrippedSourceOf("lua/a.lua", "-- c\nx = 1\n")).toBe("x = 1");
    expect(commentStrippedSourceOf("lua/A.LUA", "-- c\nx = 1\n")).toBe("x = 1");
  });

  it("reads no other language: a Lua comment marker in TypeScript is code, and JSX is not read", () => {
    expect(commentStrippedSourceOf("src/a.ts", "x = 1 -- 2\n")).toBe("x = 1 -- 2");
    expect(commentStrippedSourceOf("src/a.tsx", "// c\nx;\n")).toBeNull();
    expect(commentStrippedSourceOf("src/a.py", "# c\nx = 1\n")).toBeNull();
  });
});
