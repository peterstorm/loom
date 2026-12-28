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

  it.each([
    ["with what would open a comment", "#!/a/ /*\ny();\n/* */\n", "#!/a/ /*\ny();"],
    ["with what would be a comment, and its blanks", "#!/bin/a  b // c \n\n// d\ny( 1);\n", "#!/bin/a  b // c \ny( 1);"],
    ["with what would open a literal", "#!/a 'b `c\ny;\n", "#!/a 'b `c\ny;"],
    ["that ends in CRLF", "#!/a\r\ny;\r\n", "#!/a\ny;"],
    ["that ends the source", "#!/a // b", "#!/a // b"],
  ])("keeps an interpreter line %s", (_what, source, stripped) => {
    expect(commentStrippedSource(source)).toBe(stripped);
  });

  it.each([
    ["after a line break", "\n#!/a\ny;\n"],
    ["after a comment", "/* c */#!/a\ny;\n"],
    ["after a byte-order mark", "\uFEFF#!/a/ /*\ny();\n/* */\n"],
    ["after code", "x;\n#!a\n"],
    ["that ends in a lone carriage return", "#!/a\ry;\n"],
    ["that ends in U+2028", `#!/a${LINE_SEPARATOR}y;\n`],
  ])("refuses an interpreter line %s", (_what, source) => {
    expect(commentStrippedSource(source)).toBeNull();
  });

  it.each(["class A { #b = 1; }", "x = (!a);"])("keeps a `#` and a `!` that are not side by side: %s", (source) => {
    expect(commentStrippedSource(source)).toBe(source);
  });
});

const fragment = fc.constantFrom(
  "a", "b1", "return", " ", "  ", "\t", "\n", "\n\n", "(", ")", "{", "}", "[", "]", ";", ",", "=", "+", "++", "-", "--",
  "*", "/ ", "'s'", "\"d\"", "`t`", "`a${b}c`", "/re/g", "/[/]/", "// line\n", "/* block */", "/*\n*/", "x.y",
  "'//'", "\"/*\"", "`/* t */`", "\\", "'", "\"", "`", "${", "/*", "*/", "//", "\r\n", "\r", "#", "!",
);
const sourceArbitrary = fc.tuple(fc.constantFrom("", "", "#!", "\n#!"), fc.array(fragment, { maxLength: 40 }))
  .map(([start, parts]) => start + parts.join(""));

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

type Token = Readonly<{ kind: ts.SyntaxKind; text: string; isAfterBreak: boolean }>;

/**
 * The reference reading: the interpreter line, and the non-trivia tokens the
 * TypeScript parser reads from `source`, each with whether a line break
 * precedes it, which can end a statement. Breaks before the first token mean
 * nothing. JSDoc nodes are comments, not tokens.
 */
function readingOf(source: string): Readonly<{ interpreter: string | null; tokens: readonly Token[] }> {
  const file = parseModule("source.ts", source);
  const tokens: Token[] = [];
  let previousEnd = 0;
  const isJsDoc = (node: ts.Node) => node.kind >= ts.SyntaxKind.FirstJSDocNode && node.kind <= ts.SyntaxKind.LastJSDocNode;
  const walk = (node: ts.Node): void => {
    const children = node.getChildren(file).filter((child) => !isJsDoc(child));
    if (children.length > 0) {
      children.forEach(walk);
      return;
    }
    if (node.kind === ts.SyntaxKind.EndOfFileToken) return;
    const isAfterBreak = tokens.length > 0 && source.slice(previousEnd, node.getStart(file)).includes("\n");
    tokens.push({ kind: node.kind, text: node.getText(file), isAfterBreak });
    previousEnd = node.getEnd();
  };
  walk(file);
  return { interpreter: ts.getShebang(source) ?? null, tokens };
}

type SourcePair = readonly [string, string];

const joinPair = (parts: readonly SourcePair[]): SourcePair =>
  [parts.map(([one]) => one).join(""), parts.map(([, two]) => two).join("")];

type Tokens = readonly string[];

/** Expressions as their tokens. A separator may follow each token; a template's text is one token up to its `${`. */
const { expression } = fc.letrec<{ expression: Tokens }>((tie) => {
  const within = (before: Tokens, after: Tokens) => tie("expression").map((tokens): Tokens => [...before, ...tokens, ...after]);
  return {
    expression: fc.oneof({ maxDepth: 3 },
      fc.constantFrom<Tokens[]>(["a"], ["1"], ["x", ".", "y"], ["'//'"], ["\"/*\""], ["`// t`"], ["/re/g"], ["/[/]/"], ["/b  c/"], ["a", "++"], ["x", "!"], ["x", "as", "A", "<", "B", ">"]),
      fc.tuple(tie("expression"), fc.constantFrom("+", "-", "*", "/", "<", ",", "&&"), tie("expression"))
        .map(([left, operator, right]): Tokens => [...left, operator, ...right]),
      within(["("], [")"]), within(["["], ["]"]), within(["{", "k", ":"], ["}"]), within(["f", "("], [")"]), within(["typeof"], []),
      within(["`x${"], ["}y // z`"]), within(["(", ")", "=>", "{", "return"], [";", "}"])),
  };
});

const statement: fc.Arbitrary<Tokens> = fc.oneof(
  fc.constantFrom<Tokens[]>(["a", "++", ";"], ["type", "T", "=", "A", "<", "B", ">", ";"], ["if", "(", "a", ")", "{", "/re/g", ".", "test", "(", "b", ")", ";", "}"]),
  expression.map((tokens): Tokens => ["x", "=", ...tokens, ";"]),
  expression.map((tokens): Tokens => ["return", ...tokens, ";"]),
);

/**
 * Two sources of the same statements, mostly without a syntax error. The two
 * separators after a token are nearly always of one kind, so the sources mostly
 * strip alike. Some start with an interpreter line. A pair that differs in that
 * line, or in one line break, must not strip alike: a lexer that loses either
 * is caught by it.
 */
const sourcePair: fc.Arbitrary<SourcePair> = (() => {
  const onLine = fc.constantFrom(" ", "  ", "\t", "/* c */", " /* ' ` */ ");
  const breaking = fc.constantFrom("\n", "\r\n", "// c\n", "/*\n*/", " // ' `\n");
  const separators = fc.oneof({ weight: 40, arbitrary: fc.tuple(onLine, onLine) }, { weight: 10, arbitrary: fc.tuple(breaking, breaking) },
    { weight: 1, arbitrary: fc.tuple(onLine, breaking) });
  const start = fc.constantFrom<SourcePair[]>(["", ""], ["", ""], ["", ""], ["#!/a/ /*\n", "#!/a/ /*\r\n"], ["#!/a/b // c\n", "#!/a/b // c\n"], ["#!/a/b // c\n", "#!/a/b // d\n"]);
  const statements = fc.array(statement, { minLength: 1, maxLength: 3 }).chain((all) =>
    fc.tuple(...all.flat().map((text) => separators.map(([one, two]): SourcePair => [text + one, text + two]))));
  return fc.tuple(start, statements).map(([first, parts]) => joinPair([first, ...parts]));
})();

/** The stripped form of a source the promise below covers, else null. */
const judgedForm = (source: string): string | null => parses(source) ? commentStrippedSource(source) : null;

describe("commentStrippedSource is sound against the TypeScript parser, on sources that parser reads without a syntax error", () => {
  // Stripping keeps exactly what the parser reads. So of two sources that both
  // parse, a comment-only verdict never hides a change the parser would read.
  // fast-check draws another sample for each one `fc.pre` turns away, and
  // fails when it finds too few: each property judges 1500.
  it("a source reads as its stripped form does", () => {
    fc.assert(fc.property(sourcePair, ([source]) => {
      const stripped = judgedForm(source);
      fc.pre(stripped !== null);
      expect(readingOf(stripped)).toEqual(readingOf(source));
    }), { numRuns: 1500 });
  });

  // A `/` after one of these may divide or open a regular expression, and either
  // guess reads the slashes behind it differently. The blanks are the pattern's.
  it.each([
    ["a brace that ends an object", "x = { k: 1 }\n/ /b  c/ / 2;"],
    ["a non-null assertion", "x = y! / /b  c/ / 2;"],
    ["a type argument", "x = y as A<B> / /b  c/ / 2;"],
    ["a brace that ends a block", "if (a) { b }\n/b  c/.test(d) / 2;"],
  ])("keeps the blanks of a pattern on the line of a slash after %s", (_label, source) => {
    expect(parses(source)).toBe(true);
    const stripped = commentStrippedSource(source);
    expect(stripped).toContain("/b  c/");
    expect(readingOf(stripped!)).toEqual(readingOf(source));
  });

  it("two sources with equal stripped forms read the same", () => {
    fc.assert(fc.property(sourcePair, ([one, two]) => {
      const stripped = judgedForm(one);
      fc.pre(one !== two && stripped !== null && stripped === judgedForm(two));
      expect(readingOf(one)).toEqual(readingOf(two));
    }), { numRuns: 1500 });
  });

  it("the sources judged are not trivial", () => {
    const withoutBlanks = (text: string) => text.replace(/\s/gu, "");
    const judged = fc.sample(sourcePair, { seed: 338, numRuns: 2000 }).flatMap(([source]) => {
      const stripped = judgedForm(source);
      return stripped === null ? [] : [{ hasComment: withoutBlanks(stripped) !== withoutBlanks(source), ...readingOf(source) }];
    });
    const commented = judged.filter(({ hasComment }) => hasComment);
    const withToken = (...kinds: readonly ts.SyntaxKind[]) => commented.filter(({ tokens }) => tokens.some(({ kind }) => kinds.includes(kind)));
    const share = (some: readonly unknown[]) => some.length / judged.length;
    expect(judged.length).toBeGreaterThan(500);
    expect(share(commented)).toBeGreaterThan(0.5);
    expect(share(withToken(ts.SyntaxKind.NoSubstitutionTemplateLiteral, ts.SyntaxKind.TemplateHead))).toBeGreaterThan(0.1);
    expect(share(withToken(ts.SyntaxKind.RegularExpressionLiteral))).toBeGreaterThan(0.1);
    expect(share(commented.filter(({ interpreter }) => interpreter !== null))).toBeGreaterThan(0.1);
  });

  // A characterization of today's readings, not a promise (loom#338).
  it.each([
    ["the last backtick opens a template that takes the comment", "`${return}`/*\n*/", "`${return}`"],
    ["the first slash of the line comment ends a regular expression", "*{/ / //", "*{/ /"],
    ["the first slash of the block comment ends a regular expression", "+{/ */a/* block */", "+{/ */a"],
    ["an unterminated regular expression holds the blanks", "({*/(/   a", "({*/(/ a"],
    ["the lexer reads a regular expression over a line break", "*/}\\\n/ //", "*/}\\\n/"],
  ])("a source with a syntax error can read differently once stripped: %s", (_why, source, stripped) => {
    expect(parses(source)).toBe(false);
    expect(commentStrippedSource(source)).toBe(stripped);
    expect(readingOf(stripped)).not.toEqual(readingOf(source));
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

  it("keeps a first line that starts with `#`, which Lua skips, and refuses one that comes later", () => {
    expect(luaCommentStrippedSource("#!/a --[[\r\nos.exit()\n--]]\n")).toBe("#!/a --[[\nos.exit()");
    expect(luaCommentStrippedSource("# a  -- b\nx = #t -- c\n")).toBe("# a  -- b\nx = #t");
    expect(luaCommentStrippedSource("\n#!/a\nx = 1\n")).toBeNull();
    expect(luaCommentStrippedSource("\uFEFF#!/a --[[\nos.exit()\n--]]\n")).toBeNull();
  });

  const LUA_TOKENS = [
    "local", "a", "b", "=", "1", "(", ")", "{", "}", ",", "..", "-", "#", "return",
    "'s--x'", "\"--[[y]]\"", "[[z -- w]]", "[==[ ]] ]==]",
  ] as const;
  const LUA_TRIVIA = [" ", "\n", " --[[c]] ", " -- c\n", " --[=[\nc\n]=] ", "  ", "\t"] as const;
  /** A `#` that opens the source would be a first line Lua skips, so such a source gets one before it. */
  const luaSource = (tokens: readonly string[], separators: readonly string[]) =>
    (tokens[0] === "#" ? "#!/a -- b\n" : "") + tokens.map((text, index) => `${text}${separators[index] ?? " "}`).join("");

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
