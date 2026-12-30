/**
 * core/shell-path-pieces — where a path may hide in a word or a program's
 * code, and how far a pattern there may reach (ADR-0147). The shell globs a
 * whole word, a fused redirect target, a part an unquoted metacharacter cuts
 * off and a `NAME=` value; it never globs text inside a word or a token of
 * code, which stay `embedded`.
 */
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { readingBudget } from "../../src/core/shell-match-views";
import { codeTokens, lexicalPath, wordPieces as wordPiecesWithin, type PathPiece } from "../../src/core/shell-path-pieces";

const wordPieces = (word: string, origin: Parameters<typeof wordPiecesWithin>[1]) => wordPiecesWithin(word, origin, readingBudget());

const globbed = (text: string): PathPiece => ({ text, expansion: "globbed" });
const embedded = (text: string): PathPiece => ({ text, expansion: "embedded" });

describe("each piece of a shell word says how the shell expands it", () => {
  it.each<[string, string, PathPiece]>([
    ["a whole word is globbed", "/tmp/x*", globbed("/tmp/x*")],
    ["a quoted whole word is globbed: a program may expand it itself", "'/tmp/x*'", globbed("/tmp/x*")],
    ["a `NAME=` value is globbed where the name is read unquoted", "T=/tm[p]", globbed("/tm[p]")],
    ["a fused redirect target is globbed", "hi>/x*", globbed("/x*")],
    ["a part an unquoted metacharacter cuts off is a word of its own", "/x*)", globbed("/x*")],
    ["a `--flag=` value is embedded", "--target=/x*", embedded("/x*")],
    ["a fused short option's value is embedded", "-o/x*", embedded("/x*")],
    ["a piece a quoted argument separates is embedded", "'rm -rf /x*'", embedded("/x*")],
  ])("%s", (_label, word, piece) => {
    expect(wordPieces(word, "globbed-word")).toContainEqual(piece);
  });

  it("a text that is both a globbed and an embedded piece stays globbed", () => {
    // `/x` is the `NAME=` value (globbed) and a piece the `=` separates (embedded).
    const pieces = wordPieces("NAME=/x", "globbed-word") ?? [];
    expect(pieces.filter((piece) => piece.text === "/x")).toEqual([globbed("/x")]);
  });

  it("a word whose views are unbounded has no pieces the guard can judge", () => {
    const braces = Array.from({ length: 17 }, (_, index) => `{a${index},b${index}}`).join("");
    expect(wordPieces(braces, "globbed-word")).toBeNull();
  });
});

describe("a token of code is never globbed by the shell", () => {
  it.each(["/tmp/x*", "T=/tm[p]", "hi>/x*", "/x*)"])("%s", (token) => {
    expect(wordPieces(token, "code")?.every((piece) => piece.expansion === "embedded")).toBe(true);
  });

  it("code splits into the tokens that may name a path, punctuation dropped", () => {
    expect(codeTokens("shutil.rmtree('/a/b') // x\na / b")).toEqual(["shutil.rmtree", "/a/b", "x", "a", "b"]);
  });
});

describe("lexicalPath gives every spelling of a path one text", () => {
  it.each([
    ["a//b", "a/b"],
    ["a/./b", "a/b"],
    ["a/x/../b", "a/b"],
    ["/dev/x/../fd/3", "/dev/fd/3"],
    ["a/..", ""],
    // A climb out of the working directory is kept, however long.
    ["..", ".."],
    ["../../b", "../../b"],
    ["a/../../b", "../b"],
  ])("%s reads %s", (path, read) => {
    expect(lexicalPath(path)).toBe(read);
  });

  it("changes nothing in a path it has read", () => {
    const path = fc.array(fc.constantFrom("a", "b", ".", "..", ""), { maxLength: 8 }).map((parts) => parts.join("/"));
    fc.assert(fc.property(path, (text) => {
      expect(lexicalPath(lexicalPath(text))).toBe(lexicalPath(text));
    }));
  });
});

/** Words over the characters that decide a piece: path text, glob
 *  punctuation, quotes, `=`, option dashes and the shell's metacharacters. */
const WORD = fc.array(
  fc.constantFrom("a", "b", "/", "*", "?", "[", "]", "=", "-", "--x=", "-o", "'", "\"", "(", ")", ";", ">", "<", "&", "|", " ", "\\"),
  { minLength: 1, maxLength: 12 },
).map((parts) => parts.join(""));

const textsOf = (pieces: readonly PathPiece[]): ReadonlySet<string> => new Set(pieces.map((piece) => piece.text));

describe("origin decides how far a piece reaches, never which text may name a path", () => {
  it("no piece of code is globbed", () => {
    fc.assert(
      fc.property(WORD, (word) => {
        expect((wordPieces(word, "code") ?? []).filter((piece) => piece.expansion === "globbed")).toEqual([]);
      }),
      { numRuns: 500 },
    );
  });

  it("every text a token of code yields, the same word in a shell command yields too", () => {
    fc.assert(
      fc.property(WORD, (word) => {
        const shell = wordPieces(word, "globbed-word");
        const code = wordPieces(word, "code");
        if (shell === null) return;
        expect(code).not.toBeNull();
        const shellTexts = textsOf(shell);
        for (const text of textsOf(code ?? [])) expect(shellTexts.has(text)).toBe(true);
      }),
      { numRuns: 500 },
    );
  });
});
