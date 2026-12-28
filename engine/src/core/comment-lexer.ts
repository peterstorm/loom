/**
 * The comment lexers behind a comment-only Change Class (ADR-0094) and a
 * comments-only reopening (ADR-0149): `commentStrippedSource` removes C-family
 * comments from a TypeScript, JavaScript or Java source,
 * `luaCommentStrippedSource` removes Lua comments, and each normalises the
 * whitespace between tokens, so two sources that differ only in comments and
 * layout strip to the same text. `commentStrippedSourceOf` picks the lexer by
 * the file's path, and is the one entry point a caller classifies a file by.
 *
 * Conservative: wherever it cannot read a source with certainty it returns no
 * stripped form, and the caller counts the file as code.
 *
 * Pure: no I/O, no clock, no randomness.
 */

/** Characters after which a `/` starts a regular expression rather than a division. */
const REGEX_PRECEDERS = new Set(["(", ",", "=", ":", "[", "!", "&", "|", "?", "{", "}", ";", "+", "-", "*", "%", "<", ">", "~", "^"]);

/** The ones among them that may also end an expression (an object's brace, a non-null assertion, a type argument), after which a `/` divides. */
const MAY_END_EXPRESSION = new Set(["}", "!", ">"]);

/** Words after which a `/` starts a regular expression rather than a division. */
const REGEX_KEYWORDS = new Set([
  "return", "typeof", "case", "do", "else", "in", "instanceof", "new", "delete", "void", "throw", "yield", "await", "of",
]);

/**
 * Line terminators the lexer does not read: a carriage return not followed by
 * a line feed, and U+2028 / U+2029. JavaScript ends a line comment at each of
 * them while Java ends one only at the first, so a source holding one is not
 * read at all. A CRLF pair is read as one line break.
 */
const UNREAD_LINE_TERMINATOR = new RegExp(`\\r(?!\\n)|[${String.fromCharCode(0x2028, 0x2029)}]`);

const isWordChar = (char: string): boolean => /[A-Za-z0-9_$]/.test(char);

/**
 * The lexer's state while it reads one source. Local to one
 * `commentStrippedSource` call: each step reads and advances it.
 */
type Lexer = {
  readonly source: string;
  index: number;
  out: string;
  pendingSpace: boolean;
  pendingBreak: boolean;
  /** The last code character emitted, ignoring whitespace. */
  previous: string;
  /** The last word emitted, when `previous` ended one. */
  previousWord: string;
  /** This line holds a `/` that may be a division or open a regular expression. */
  uncertainSlashOnLine: boolean;
  /** One brace depth per open template substitution. */
  readonly substitutions: number[];
  /** Inside a template literal's text, or in code. */
  mode: "code" | "template";
};

/** A lexer at the start of `source`, in code. */
const newLexer = (source: string): Lexer => ({
  source, index: 0, out: "", pendingSpace: false, pendingBreak: false, previous: "", previousWord: "",
  uncertainSlashOnLine: false, substitutions: [], mode: "code",
});

/**
 * A lexer after the first line of `source`, kept verbatim, when that opens with
 * `marker`; else at the start. The system reads such a line, not the language:
 * it names the interpreter, and a comment marker in it is part of a path or an
 * argument.
 */
function lexerAfterInterpreterLine(source: string, marker: string): Lexer {
  const out = source.startsWith(marker) ? source.slice(0, source.search(/\r?\n|$/)) : "";
  return { ...newLexer(source), index: out.length, out };
}

/** The separator the pending whitespace emits before the next token. */
function pendingSeparator(lexer: Lexer): string {
  if (lexer.out === "") return "";
  if (lexer.pendingBreak) return "\n";
  if (lexer.pendingSpace && !lexer.out.endsWith("\n")) return " ";
  return "";
}

/** Emit the pending separator; whether one was emitted. */
function flush(lexer: Lexer): boolean {
  const separator = pendingSeparator(lexer);
  lexer.out += separator;
  lexer.pendingSpace = false;
  lexer.pendingBreak = false;
  return separator !== "";
}

/** Emit one code token, a single character or a whole literal, and advance past it. */
function emitCode(lexer: Lexer, text: string): void {
  const separated = flush(lexer);
  const continuesWord = text.length === 1 && isWordChar(text) && !separated && lexer.previousWord !== "";
  lexer.out += text;
  lexer.previous = text.at(-1) ?? "";
  lexer.previousWord = text.length === 1 && isWordChar(text) ? (continuesWord ? lexer.previousWord + text : text) : "";
  lexer.index += text.length;
}

/** One step inside a template literal's text; false when the source cannot be read. */
function templateStep(lexer: Lexer, char: string, next: string): boolean {
  if (char === "\\") {
    if (lexer.index + 1 >= lexer.source.length) return false;
    lexer.out += char + next;
    lexer.index += 2;
  } else if (char === "`" || (char === "$" && next === "{")) {
    const opens = char === "$";
    lexer.out += opens ? "${" : "`";
    if (opens) lexer.substitutions.push(0);
    lexer.previous = opens ? "{" : "`";
    lexer.previousWord = "";
    lexer.mode = "code";
    lexer.index += opens ? 2 : 1;
  } else {
    lexer.out += char;
    lexer.index += 1;
  }
  return true;
}

/**
 * One step over whitespace or a comment in code: "next" when it consumed one,
 * "refuse" when the source cannot be read, "token" when a token starts here.
 */
function triviaStep(lexer: Lexer, char: string, next: string): "next" | "refuse" | "token" {
  const { source, index } = lexer;
  if (char === "\n") {
    lexer.pendingBreak = true;
    lexer.uncertainSlashOnLine = false;
    lexer.index += 1;
    return "next";
  }
  if (char === " " || char === "\t" || char === "\f" || char === "\v") {
    // After such a slash the rest of the line may be the text of a regular
    // expression, whose blanks are its own: keep them as written.
    if (lexer.uncertainSlashOnLine) {
      lexer.out += char;
      lexer.previousWord = "";
    } else {
      lexer.pendingSpace = true;
    }
    lexer.index += 1;
    return "next";
  }
  if (char === "\r") {
    lexer.pendingSpace = true;
    lexer.index += 1;
    return "next";
  }
  if (char !== "/" || (next !== "/" && next !== "*")) return "token";
  if (lexer.uncertainSlashOnLine) return "refuse";
  const end = next === "/" ? source.indexOf("\n", index) : source.indexOf("*/", index + 2);
  if (next === "/") {
    lexer.index = end < 0 ? source.length : end;
    return "next";
  }
  if (end < 0) return "refuse";
  const spansLine = source.slice(index, end).includes("\n");
  lexer.pendingBreak ||= spansLine;
  lexer.pendingSpace ||= !spansLine;
  if (spansLine) lexer.uncertainSlashOnLine = false;
  lexer.index = end + 2;
  return "next";
}

/** One code token: a literal, a slash, a brace or one character; false when the source cannot be read. */
function tokenStep(lexer: Lexer, char: string): boolean {
  const { source, index, substitutions } = lexer;
  if (char === "'" || char === "\"") {
    const end = quotedEnd(source, index, char);
    if (end !== null) emitCode(lexer, source.slice(index, end));
    return end !== null;
  }
  if (char === "`") {
    // An uncertain slash on this line may have opened a pattern holding this backtick;
    // a template read from it could misplace its end across lines.
    if (lexer.uncertainSlashOnLine) return false;
    emitCode(lexer, "`");
    lexer.mode = "template";
    return true;
  }
  if (char === "/") {
    const afterUpdate = lexer.out.endsWith("++") || lexer.out.endsWith("--");
    const regex = !afterUpdate && startsRegex(lexer.previous, lexer.previousWord);
    const end = regex ? regexEnd(source, index) : null;
    if (regex && end === null) return false;
    lexer.uncertainSlashOnLine ||= end === null || MAY_END_EXPRESSION.has(lexer.previous);
    emitCode(lexer, end === null ? "/" : source.slice(index, end));
    return true;
  }
  if (char === "}" && substitutions.at(-1) === 0) {
    substitutions.pop();
    flush(lexer);
    lexer.out += "}";
    lexer.mode = "template";
    lexer.index += 1;
    return true;
  }
  if (substitutions.length > 0 && (char === "{" || char === "}")) {
    substitutions[substitutions.length - 1] = (substitutions.at(-1) ?? 0) + (char === "{" ? 1 : -1);
  }
  // A backslash outside a literal is at most an identifier escape, which no
  // comment rule reads alike in every language here: refuse the source.
  if (char === "\\") return false;
  emitCode(lexer, char);
  // An interpreter line that is not at the very start is an error, and must
  // not strip like one that is.
  return !(char === "#" && source[index + 1] === "!");
}

/**
 * `source` with its comments removed and the whitespace between code tokens
 * normalised, or null when the source cannot be read with certainty.
 *
 * Strings, template literals, regular expressions and a `#!` line at the very
 * start are kept verbatim. A removed block comment leaves a line break if it spanned one, otherwise a
 * space, so automatic semicolon insertion reads the result as it read the
 * source. Between code tokens a run of blanks becomes one space, a run of
 * line breaks one line break, and blanks at a line's start or end vanish;
 * except that after an uncertain `/` the rest of its line keeps its blanks as
 * written. A `/` read as a division is uncertain, since it may open a regular
 * expression (after `)` it can: `if (x) /a  b/.test(s)`), and so is one read as
 * opening a regular expression after a `}`, `!` or `>`, since it may divide
 * (`x = {}` and a `/` on the next line), which moves where the next one opens.
 *
 * Null for a source holding a line terminator the lexer does not read (a lone
 * carriage return, U+2028, U+2029); an unterminated string, template, regular
 * expression or block comment; a quote inside a regular expression, or a
 * slash in one that would open a comment were its `/` a division; a
 * backslash outside a literal; a `#!` outside a literal that is not at the very
 * start, a byte-order mark before it included; and a comment or template literal on a line
 * after an uncertain `/`, since a regular expression there may hold the
 * comment's marker or the backtick. A `/`
 * after `++` or `--` is read as a division. Idempotent: a stripped source strips to
 * itself. For a source the TypeScript parser reads without a syntax error it
 * keeps exactly the tokens that parser reads, and whether a line break precedes
 * each. On any other source the parser's error recovery may read a literal
 * where this lexer reads a comment.
 */
export function commentStrippedSource(source: string): string | null {
  if (UNREAD_LINE_TERMINATOR.test(source)) return null;
  const lexer = lexerAfterInterpreterLine(source, "#!");
  while (lexer.index < source.length) {
    const char = source[lexer.index] as string;
    const next = source[lexer.index + 1] ?? "";
    if (lexer.mode === "template") {
      if (!templateStep(lexer, char, next)) return null;
      continue;
    }
    const trivia = triviaStep(lexer, char, next);
    if (trivia === "refuse" || (trivia === "token" && !tokenStep(lexer, char))) return null;
  }
  return lexer.mode === "code" && lexer.substitutions.length === 0 ? lexer.out : null;
}

/** Whether a `/` after `previous` (and `previousWord`) opens a regular expression. */
function startsRegex(previous: string, previousWord: string): boolean {
  if (previous === "") return true;
  if (previousWord !== "") return REGEX_KEYWORDS.has(previousWord);
  return REGEX_PRECEDERS.has(previous);
}

/** The index after the string opened at `start` by `quote`, or null when it does not close on its line. */
function quotedEnd(source: string, start: number, quote: string): number | null {
  for (let index = start + 1; index < source.length; index += 1) {
    const char = source[index];
    if (char === "\\") {
      index += 1;
      continue;
    }
    if (char === "\n") return null;
    if (char === quote) return index + 1;
  }
  return null;
}

/**
 * The index after the regular expression opened at `start`, its flags
 * included; null when it does not close on its line, holds a quote, or holds
 * a slash that would open a comment were the `/` at `start` a division (inside
 * a class, or the closing slash itself before `*` or `/`).
 */
function regexEnd(source: string, start: number): number | null {
  let inClass = false;
  for (let index = start + 1; index < source.length; index += 1) {
    const char = source[index] as string;
    if (char === "\n" || char === "'" || char === "\"" || char === "`") return null;
    if (char === "\\") {
      index += 1;
      continue;
    }
    const opensComment = char === "/" && (source[index + 1] === "*" || source[index + 1] === "/");
    if (opensComment) return null;
    if (char === "[") inClass = true;
    else if (char === "]") inClass = false;
    else if (char === "/" && !inClass) {
      let end = index + 1;
      while (end < source.length && /[a-z]/.test(source[end] as string)) end += 1;
      return end;
    }
  }
  return null;
}

/**
 * The level of the Lua long bracket opening at `start` (`[`, then that many
 * `=`, then `[`), or null when none opens there.
 */
function longBracketLevel(source: string, start: number): number | null {
  if (source[start] !== "[") return null;
  let index = start + 1;
  while (source[index] === "=") index += 1;
  return source[index] === "[" ? index - start - 1 : null;
}

/** The index after the long bracket of `level` opened at `start`, or null when it never closes. */
function longBracketEnd(source: string, start: number, level: number): number | null {
  const close = `]${"=".repeat(level)}]`;
  const end = source.indexOf(close, start + level + 2);
  return end < 0 ? null : end + close.length;
}

/** One Lua comment or blank, consumed: "next", "refuse" when it cannot be read, "token" when code starts here. */
function luaTriviaStep(lexer: Lexer, char: string, next: string): "next" | "refuse" | "token" {
  const { source, index } = lexer;
  if (char === "\n") {
    lexer.pendingBreak = true;
    lexer.index += 1;
    return "next";
  }
  if (char === " " || char === "\t" || char === "\f" || char === "\v" || char === "\r") {
    lexer.pendingSpace = true;
    lexer.index += 1;
    return "next";
  }
  if (char !== "-" || next !== "-") return "token";
  const level = longBracketLevel(source, index + 2);
  if (level === null) {
    const end = source.indexOf("\n", index);
    lexer.index = end < 0 ? source.length : end;
    return "next";
  }
  const end = longBracketEnd(source, index + 2, level);
  if (end === null) return "refuse";
  const spansLine = source.slice(index, end).includes("\n");
  lexer.pendingBreak ||= spansLine;
  lexer.pendingSpace ||= !spansLine;
  lexer.index = end;
  return "next";
}

/** One Lua code token: a short or long string, or one character; false when it cannot be read. */
function luaTokenStep(lexer: Lexer, char: string): boolean {
  const { source, index } = lexer;
  if (char === "'" || char === "\"") {
    // A backslash escapes the next character, as `quotedEnd` reads it. The
    // `\z` escape, which skips a following line break, ends the read there.
    const end = quotedEnd(source, index, char);
    if (end !== null) emitCode(lexer, source.slice(index, end));
    return end !== null;
  }
  if (char === "[") {
    const level = longBracketLevel(source, index);
    if (level !== null) {
      const end = longBracketEnd(source, index, level);
      if (end !== null) emitCode(lexer, source.slice(index, end));
      return end !== null;
    }
    // `[=` that opens no long bracket is not Lua.
    if (source[index + 1] === "=") return false;
  }
  // A backslash outside a string is not Lua either.
  if (char === "\\") return false;
  const isFirst = lexer.out.replace("\uFEFF", "") === "";
  emitCode(lexer, char);
  // No chunk begins with `#`: it is a first line for the system, but not at
  // the very start, and must not strip like one that is.
  return !(char === "#" && isFirst);
}

/**
 * A Lua `source` with its comments removed and the whitespace between code
 * tokens normalised as `commentStrippedSource` normalises it, or null when it
 * cannot be read with certainty.
 *
 * A `--` outside a string opens a comment: a long comment when a long bracket
 * (`[[`, `[==[`) follows, closed by the bracket of the same level, else a line
 * comment. Short strings (with their escapes) and long strings are kept
 * verbatim, so a `--` inside one is string text. A removed long comment leaves
 * a line break if it spanned one, otherwise a space. A first line that starts
 * with `#`, which Lua skips when it loads a file, is kept verbatim.
 *
 * Null for a source holding a lone carriage return, U+2028 or U+2029; an
 * unterminated short string, long string or long comment; a short string
 * holding a line break (the `\z` escape included); `[=` that opens no long
 * bracket; a backslash outside a string; and a `#` that comes first but not at
 * the very start, a byte-order mark before it included. Idempotent.
 */
export function luaCommentStrippedSource(source: string): string | null {
  if (UNREAD_LINE_TERMINATOR.test(source)) return null;
  const lexer = lexerAfterInterpreterLine(source, "#");
  while (lexer.index < source.length) {
    const char = source[lexer.index] as string;
    const next = source[lexer.index + 1] ?? "";
    const trivia = luaTriviaStep(lexer, char, next);
    if (trivia === "refuse" || (trivia === "token" && !luaTokenStep(lexer, char))) return null;
  }
  return lexer.out;
}

/** The suffixes of the sources each lexer reads. JSX and TSX are read by none: `//` in JSX text is text. */
const C_FAMILY_SUFFIXES: readonly string[] = Object.freeze([".ts", ".mts", ".cts", ".js", ".mjs", ".cjs", ".java"]);
const LUA_SUFFIXES: readonly string[] = Object.freeze([".lua"]);

const endsWithAny = (path: string, suffixes: readonly string[]): boolean => {
  const lower = path.toLowerCase();
  return suffixes.some((suffix) => lower.endsWith(suffix));
};

/**
 * `text`, the content of the file at `path`, with its comments removed by the
 * lexer of its language: the C-family lexer for TypeScript, JavaScript and
 * Java, the Lua lexer for Lua. Null when no lexer reads the language, or when
 * the lexer cannot read the text with certainty.
 */
export function commentStrippedSourceOf(path: string, text: string): string | null {
  if (endsWithAny(path, C_FAMILY_SUFFIXES)) return commentStrippedSource(text);
  return endsWithAny(path, LUA_SUFFIXES) ? luaCommentStrippedSource(text) : null;
}
