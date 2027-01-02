/**
 * What `echo` and `printf` print of the words they are given, for a guard that
 * judges the text a shell is then fed.
 *
 * `printf` has one rule: its format is used again until no word is left, each
 * directive takes the next word, and what the format holds between them stands
 * between them. A format is parsed into its pieces once (`formatPieces`), and
 * the pieces are printed. What the module cannot tell is `unread`, with the
 * reason, never a guess: a guard refuses it where it goes to a shell.
 *
 * A word the shell completes is printed as it is written (`$x`), as it stands
 * in a typed line. tests/core/shell-printed-text.test.ts holds the rest to bash.
 *
 * Pure.
 */

import { withoutQuotes } from "./shell-command-head";
import { hasRuntimePart, isSpent, spend, type ReadingBudget } from "./shell-match-views";
import { quoteShellArgument } from "./shell-quoting";
import { literalText } from "./shell-word-parts";

/** One text a command prints, or why it cannot be told. */
export type Printed = Readonly<{ kind: "text"; text: string }> | Readonly<{ kind: "unread"; reason: string }>;

const unread = (reason: string): Printed => ({ kind: "unread", reason });
const printedText = (text: string): Printed => ({ kind: "text", text });

/** How many characters a format may add to the words it prints. */
const PRINTED_ROOM = 65_536;

// ── Backslash escapes ────────────────────────────────────────────────────────

/** Who reads an escape: `printf` in its format, `%b` in a word, or `echo -e`. */
type EscapeReader = "format" | "word" | "echo";

const NUMBER = "x[0-9A-Fa-f]{1,2}|u[0-9A-Fa-f]{1,4}|U[0-9A-Fa-f]{1,8}";
/** An escape as each reads it: they differ in how an octal number is written. */
const ESCAPES: Readonly<Record<EscapeReader, RegExp>> = Object.freeze({
  format: new RegExp(`\\\\([0-7]{1,3}|${NUMBER}|[^])`, "g"),
  word: new RegExp(`\\\\(0[0-7]{0,3}|[0-7]{1,3}|${NUMBER}|[^])`, "g"),
  echo: new RegExp(`\\\\(0[0-7]{0,3}|${NUMBER}|[^])`, "g"),
});
const NAMED: ReadonlyMap<string, string> = new Map(Object.entries({
  a: "\x07", b: "\b", e: "\x1b", E: "\x1b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v", "\\": "\\",
}));
/** Characters that a format of `printf` takes the backslash from. */
const UNQUOTED_IN_FORMAT: ReadonlySet<string> = new Set(['"', "'", "?"]);

/** A text with its escapes decoded, whether one ends all output (`\c`), and whether a NUL was dropped; null for a byte
 *  that is no ASCII character. */
function decoded(text: string, reader: EscapeReader): Readonly<{ text: string; isEnd: boolean; hasNul: boolean }> | null {
  let out = "";
  let from = 0;
  let hasNul = false;
  for (const { index, 0: escape, 1: code } of text.matchAll(ESCAPES[reader])) {
    out += text.slice(from, index);
    from = index + escape.length;
    if (code === "c" && reader !== "format") return { text: out, isEnd: true, hasNul };
    const isOctal = (reader === "echo" ? /^0/ : /^[0-7]/).test(code);
    if (isOctal || /^[xuU]./.test(code)) {
      const value = isOctal ? parseInt(code, 8) & 0xff : parseInt(code.slice(1), 16);
      if (value > 0x10ffff || (value > 0x7f && (isOctal || code.startsWith("x")))) return null;
      // A shell drops the NUL it reads.
      if (value === 0) hasNul = true;
      else out += literalText(String.fromCodePoint(value));
      continue;
    }
    out += NAMED.get(code) ?? (reader === "format" && UNQUOTED_IN_FORMAT.has(code) ? code : escape);
  }
  return { text: out + text.slice(from), isEnd: false, hasNul };
}

// ── printf ───────────────────────────────────────────────────────────────────

/** A plain decimal number as each integer conversion prints it. */
const INTEGER_PRINTERS = Object.freeze({
  d: String, i: String, u: String,
  o: (value: number) => value.toString(8), x: (value: number) => value.toString(16), X: (value: number) => value.toString(16).toUpperCase(),
});
/** The conversions this module knows: those of a text, and those of an integer. */
type Conversion = "s" | "b" | "c" | "q" | keyof typeof INTEGER_PRINTERS;
const isConversion = (letter: string): letter is Conversion => /^[sbcq]$/.test(letter) || Object.hasOwn(INTEGER_PRINTERS, letter);

/** A piece of a format: text to print, or a directive that prints the next word. */
type FormatPiece =
  | Readonly<{ kind: "text"; text: string }>
  | Readonly<{ kind: "word"; flags: string; width: number; precision: number | null; conversion: Conversion }>;

const DIRECTIVE = /%(?:(%)|([-+ #0']*)(\d*)(?:\.(\d*))?([^]))/y;

/** The pieces of a format, or null for one that holds a directive this module does not know, or bash rejects. */
function formatPieces(format: string): readonly FormatPiece[] | null {
  const pieces: FormatPiece[] = [];
  let from = 0;
  while (from < format.length) {
    const next = format.indexOf("%", from);
    const text = decoded(format.slice(from, next === -1 ? format.length : next), "format");
    if (text === null) return null;
    if (text.text !== "") pieces.push({ kind: "text", text: text.text });
    if (next === -1) return pieces;
    DIRECTIVE.lastIndex = next;
    const found = DIRECTIVE.exec(format);
    if (found === null) return null;
    const [directive, percent, flags, width, precision, conversion] = found;
    if (percent !== undefined) pieces.push({ kind: "text", text: "%" });
    else if (isConversion(conversion)) {
      pieces.push({ kind: "word", flags, width: Number(width), precision: precision === undefined ? null : Number(precision), conversion });
    } else return null;
    from = next + directive.length;
  }
  return pieces;
}

/** What a directive makes of a word before it is padded: the text, whether it ends all output, or null where it cannot be told. */
function converted({ flags, precision, conversion }: Extract<FormatPiece, { kind: "word" }>, word: string): Readonly<{ text: string; isEnd: boolean }> | null {
  const isCut = precision !== null || conversion === "c";
  // Bash counts bytes, and what the shell completes has a length of its own.
  if (isCut && (hasRuntimePart(word) || /[^\x00-\x7f]/.test(word))) return null;
  const cut = (text: string): string => (precision === null ? text : text.slice(0, precision));
  if (conversion === "s") return { text: cut(word), isEnd: false };
  if (conversion === "c") return { text: word.slice(0, 1), isEnd: false };
  if (conversion === "b") {
    const text = decoded(word, "word");
    if (text === null) return null;
    // Bash cuts `%b` by UTF-8 bytes before dropping NUL: a cut of decoded non-ASCII or a dropped NUL can differ.
    if (precision !== null && (text.hasNul || /[^\x00-\x7f]/.test(text.text))) return null;
    return { text: cut(text.text), isEnd: text.isEnd };
  }
  if (precision !== null) return null;
  if (hasRuntimePart(word)) return { text: word, isEnd: false };
  if (conversion === "q") return { text: quoteShellArgument(word), isEnd: false };
  const print = INTEGER_PRINTERS[conversion];
  const isPlain = /^(?:0|-?[1-9]\d{0,14})$/.test(word) && (!word.startsWith("-") || conversion === "d" || conversion === "i");
  return flags.replace("-", "") !== "" || !(isPlain || word === "") ? null : { text: print(Number(word)), isEnd: false };
}

/** What `printf` prints: `pieces` over `words`, again until none is left. */
function printedByFormat(pieces: readonly FormatPiece[], words: readonly string[]): Printed {
  const directives = pieces.filter((piece) => piece.kind === "word");
  const rounds = directives.length === 0 ? 1 : Math.max(1, Math.ceil(words.length / directives.length));
  const added = pieces.reduce((total, piece) => total + (piece.kind === "text" ? piece.text.length : piece.width), 0);
  if (added * rounds > PRINTED_ROOM + words.length * 2) return unread("its format prints more than the guard reads");
  const out: string[] = [];
  let next = 0;
  for (let round = 0; round < rounds; round++) {
    for (const piece of pieces) {
      if (piece.kind === "text") {
        out.push(piece.text);
        continue;
      }
      const word = words[next++] ?? "";
      const made = converted(piece, word);
      if (made === null || (piece.width > 0 && (hasRuntimePart(word) || /[^\x00-\x7f]/.test(made.text)))) {
        return unread(`the guard cannot tell what %${piece.conversion} makes of ${JSON.stringify(word)}`);
      }
      out.push(piece.flags.includes("-") ? made.text.padEnd(piece.width) : made.text.padStart(piece.width));
      if (made.isEnd) return printedText(out.join(""));
    }
  }
  return printedText(out.join(""));
}

/** A quoted stretch of a word in which `$` is a character, and an escaped one. Plain single quotes take a backslash
 *  literally; only the ANSI-C `$'…'` form escapes one. */
const NOT_EXPANDED = /"(?:[^"\\]|\\[^])*"|\$'(?:[^'\\]|\\[^])*'|'[^']*'|\\[^]/g;

/** Does the shell complete this word, read with its quotes? */
const isCompleted = (word: string): boolean =>
  hasRuntimePart(word.replace(NOT_EXPANDED, (unit) => (unit.startsWith('"') ? unit.replace(/\\[^]/g, "") : "")));

/** Where the format stands: behind `-v name` or `-vname`, each time it is given, and behind `--`. */
function formatAt(words: readonly string[]): number {
  let at = 0;
  for (let option = withoutQuotes(words[at] ?? ""); option.startsWith("-v"); option = withoutQuotes(words[at] ?? "")) at += option === "-v" ? 2 : 1;
  return withoutQuotes(words[at] ?? "") === "--" ? at + 1 : at;
}

function printfPrints(words: readonly string[]): readonly Printed[] {
  // What is printed into a variable (`-v`) is judged like what is shown.
  const [format, ...args] = words.slice(formatAt(words));
  if (format === undefined) return [];
  if (args.length > 0 && isCompleted(format)) return [unread("the shell completes its format")];
  const pieces = formatPieces(withoutQuotes(format));
  return [pieces === null ? unread("its format holds what the guard does not know") : printedByFormat(pieces, args.map(withoutQuotes))];
}

// ── echo ─────────────────────────────────────────────────────────────────────

function echoPrints(words: readonly string[]): readonly Printed[] {
  const given = words.map(withoutQuotes);
  const first = given.findIndex((word) => !/^-[neE]+$/.test(word));
  const options = (first === -1 ? given : given.slice(0, first)).join("");
  const written = first === -1 ? "" : given.slice(first).join(" ");
  const chosen = Math.max(options.lastIndexOf("e"), options.lastIndexOf("E"));
  // Without an option bash prints an escape as it is written, and another `sh` decodes it.
  const spellings = chosen === -1 ? [written, decoded(written, "echo")?.text ?? null] : [options[chosen] === "e" ? decoded(written, "echo")?.text ?? null : written];
  return [...new Set(spellings)].map((text) => (text === null ? unread("it prints bytes the guard does not know") : printedText(text)));
}

/** What each command that prints its words makes of them. */
const PRINTERS: ReadonlyMap<string, (words: readonly string[]) => readonly Printed[]> = new Map([["echo", echoPrints], ["printf", printfPrints]]);

/** Does this command print the words it is given? */
export const isPrinter = (head: string): boolean => PRINTERS.has(head);

/**
 * Every text that `head` may print of `words`, each word with its quotes; none for a command that prints other things.
 * What is printed is paid for from `budget`, since a short format may print much (`PRINTED_ROOM` holds one of them), and
 * once that is spent nothing more is printed: who reads a line's texts then says that some are missing.
 */
export function printedBy(head: string, words: readonly string[], budget: ReadingBudget): readonly Printed[] {
  const print = PRINTERS.get(head);
  if (print === undefined || isSpent(budget)) return [];
  const printed = print(words);
  spend(budget, printed.reduce((total, one) => total + (one.kind === "text" ? one.text.length : 0), 0));
  return printed;
}
