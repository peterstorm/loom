/**
 * A TypeScript or JavaScript file as a syntax-shaped rule reads it: the text
 * with everything that is not code blanked, its brackets paired, and the small
 * steps over it that every such rule takes.
 *
 * The rules that run at each edit read TEXT, never the compiler's parse
 * (ADR-0095), so what they share is this reading. `no-wire-cast` and
 * `no-unread-failure` both start from it.
 *
 * Text in, offsets out; every offset is one of the raw text. The module keeps
 * one thing between calls, the last reading (`scriptText`), so that rules
 * which run one after another on a file share it. No answer depends on it.
 */

import { lexicalSpans } from "./source-segments";

/** A half-open stretch of the text. */
export type Extent = Readonly<{ start: number; end: number }>;

/** A number per offset, to read: the rules share one reading, so none may write to it. */
export type Offsets = Readonly<{ [offset: number]: number; length: number }>;

/** The file as a rule reads it. */
export type ScriptText = Readonly<{
  /** The raw text: what messages and keys quote. */
  content: string;
  /** The text with every string, comment, template text and regex literal
   *  blanked to spaces — newlines kept, so every offset and line is the raw one. */
  code: string;
  /** Every comment, in source order, its delimiters included. */
  comments: readonly Extent[];
  /** Every string literal, and every stretch of a template's own text, in source order. */
  literals: readonly Extent[];
  /** The matching bracket of each `(`, `[`, `{` and its closer; -1 elsewhere. */
  partner: Offsets;
  /** The innermost `{` open at each offset; -1 at the top level. */
  block: Offsets;
}>;

export const OPENERS = "([{";
export const CLOSERS = ")]}";
const BRACKET_UNITS: ReadonlySet<number> = new Set([...OPENERS, ...CLOSERS].map((bracket) => bracket.charCodeAt(0)));
/** Words a `(` after which is a grouping, never a call's argument list. */
const BEFORE_GROUPING: ReadonlySet<string> = new Set([
  "return", "await", "typeof", "void", "yield", "throw", "case", "in", "of", "else", "do", "delete",
]);
/** Words that continue the expression of the line above them. */
const CONTINUING_WORDS: readonly string[] = ["instanceof", "in", "as", "satisfies"];

/** An identifier character (`[A-Za-z0-9_$]`), read by code unit: this is asked per character of every stretch a rule walks. */
export const isWordChar = (char: string | undefined): boolean => {
  if (char === undefined) return false;
  const unit = char.charCodeAt(0);
  return (unit >= 97 && unit <= 122) || (unit >= 65 && unit <= 90) || (unit >= 48 && unit <= 57) || unit === 95 || unit === 36;
};

/** White space as the code holds it: a space, a tab or line break, or one of the Unicode separators a source may carry. */
const isSpaceAt = (code: string, at: number): boolean => {
  const unit = code.charCodeAt(at);
  return unit === 32 || (unit >= 9 && unit <= 13) || unit === 160 || unit === 0x2028 || unit === 0x2029 || unit === 0xfeff;
};

/** The offset of the last non-space character before `before`, or -1. */
export function significantBefore(code: string, before: number): number {
  let at = before - 1;
  while (at >= 0 && isSpaceAt(code, at)) at -= 1;
  return at;
}

/** The offset of the first non-space character at or after `from`, or the text's length. */
export function significantFrom(code: string, from: number): number {
  let at = from;
  while (at < code.length && isSpaceAt(code, at)) at += 1;
  return at;
}

/** The offset where the word whose last character is at `last` begins. */
export function wordStart(code: string, last: number): number {
  let at = last;
  while (at > 0 && isWordChar(code[at - 1])) at -= 1;
  return at;
}

/** The word whose last character is at `last`, or "" when no word ends there. */
export const wordEndingAt = (code: string, last: number): string =>
  isWordChar(code[last]) ? code.slice(wordStart(code, last), last + 1) : "";

/** The last character of the operand before the operator at `operator`, past the `?` of a `?.` and a non-null `!`. */
export function operandBefore(code: string, operator: number): number {
  const before = significantBefore(code, operator);
  return code[before] === "?" || code[before] === "!" ? operandBefore(code, before) : before;
}

/** The plain name standing before the operator at `operator` — a member's `.`, `?.` or `!.`, an arrow — and where it stands;
 *  null when any other expression does. */
export function nameBefore(code: string, operator: number): Readonly<{ name: string; at: number }> | null {
  const last = operandBefore(code, operator);
  const name = wordEndingAt(code, last);
  const at = last + 1 - name.length;
  return name === "" || code[at - 1] === "." ? null : { name, at };
}

/** Is `word` written at `at`, as a whole word? */
export const wordAt = (code: string, at: number, word: string): boolean =>
  at >= 0 && code.startsWith(word, at) && !isWordChar(code[at - 1]) && !isWordChar(code[at + word.length]);

/** Every place in the extent where `name` stands on its own: no part of a longer word, and no property. The operand of a spread is one. */
export function placesOf(code: string, name: string, { start, end }: Extent): readonly number[] {
  // Cut first: a search of the whole text would run on from the last place to the end of the file.
  const searched = code.slice(start, end);
  const places: number[] = [];
  for (let found = searched.indexOf(name); found !== -1; found = searched.indexOf(name, found + name.length)) {
    const at = start + found;
    const before = significantBefore(code, at);
    if (wordAt(code, at, name) && (code[before] !== "." || code.startsWith("...", before - 2))) places.push(at);
  }
  return places;
}

/** Is the `(` at `open` a grouping — not the argument list of a call? */
export function isGrouping(code: string, open: number): boolean {
  const before = significantBefore(code, open);
  if (before === -1) return true;
  const char = code.charAt(before);
  if (char === ">") return code[before - 1] === "=";
  if (isWordChar(char)) return BEFORE_GROUPING.has(wordEndingAt(code, before));
  return !")].".includes(char);
}

/** Where the group opening at `open` begins, when it comes out as what it holds: a grouping `(`, or the `Boolean` before it. Null for any other. */
export function groupStart(code: string, open: number): number | null {
  if (isGrouping(code, open)) return open;
  const last = significantBefore(code, open);
  const start = wordStart(code, last);
  return wordEndingAt(code, last) === "Boolean" && code[significantBefore(code, start)] !== "." ? start : null;
}

/** Is the word from `at` to `end` the key of a property written out (`{ found: … }`), or a member's name in a type? */
export function isKey(code: string, at: number, end: number): boolean {
  const next = significantFrom(code, end);
  return (code[next] === ":" || code.startsWith("?:", next)) && "{,;".includes(code.charAt(significantBefore(code, at)));
}

/**
 * Where the receiver of the member access at `access` begins, or the callee of
 * the call whose `(` is there: back over a chain of names, member dots,
 * non-null `!` and bracketed parts. White space is crossed only into a member
 * dot, so the line above a semicolon-free statement is never read as part of
 * its receiver.
 */
export function receiverStart({ code, partner }: ScriptText, access: number): number {
  let at = access;
  for (;;) {
    const last = significantBefore(code, at);
    const joined = last === at - 1 || code[at] === "." || code[at] === "?";
    const char = code[last];
    if (last === -1 || !joined) return at;
    if (char === ")" || char === "]") {
      if (partner[last] === -1) return at;
      at = partner[last];
    } else if (isWordChar(char)) at = wordStart(code, last);
    else if (char === ".") at = code[last - 1] === "?" ? last - 1 : last;
    else if (char === "!" && code[at] === ".") at = last;
    else return at;
  }
}

/**
 * Pair every bracket of the code in one pass, and name the block each offset
 * sits in. A closer with no opener of its kind is left unpaired; one whose
 * opener lies under unclosed brackets pairs with it and leaves those unpaired,
 * so one stray bracket does not unpair the rest of the file.
 *
 * Typed arrays written in place: this runs once per linted file inside the
 * per-edit budget, and an offset-indexed lookup is what keeps every later
 * question about a site constant-time.
 */
function pairBrackets(code: string): Pick<ScriptText, "partner" | "block"> {
  const partner = new Int32Array(code.length).fill(-1);
  const block = new Int32Array(code.length);
  const open: number[] = [];
  const braces: number[] = [];
  const unclosed = [0, 0, 0];
  for (let at = 0; at < code.length; at++) {
    if (!BRACKET_UNITS.has(code.charCodeAt(at))) {
      block[at] = braces.length === 0 ? -1 : braces[braces.length - 1];
      continue;
    }
    const char = code.charAt(at);
    const closes = CLOSERS.indexOf(char);
    if (closes !== -1 && unclosed[closes] > 0) {
      let depth = open.length - 1;
      while (code[open[depth]] !== OPENERS[closes]) depth -= 1;
      const opener = open[depth];
      for (const dropped of open.splice(depth)) unclosed[OPENERS.indexOf(code.charAt(dropped))] -= 1;
      while (braces.length > 0 && braces[braces.length - 1] >= opener) braces.pop();
      partner[at] = opener;
      partner[opener] = at;
    }
    block[at] = braces.at(-1) ?? -1;
    const opens = OPENERS.indexOf(char);
    if (opens !== -1) {
      open.push(at);
      unclosed[opens] += 1;
      if (char === "{") braces.push(at);
    }
  }
  return { partner, block };
}

/** The last text read. Every rule of one lint run is handed the same content, one rule after another. */
let lastRead: ScriptText | null = null;

/**
 * Read a file's text. The lex and the bracket pairing are the larger part of
 * what a rule costs in the edit hook's fresh process, where every rule shares
 * one deadline, so the rules that ask for the same content in turn share one
 * reading. The memo is invisible to them: equal content, equal reading.
 */
export function scriptText(content: string): ScriptText {
  if (lastRead?.content !== content) lastRead = readText(content);
  return lastRead;
}

/** The text as spaces, its line breaks kept. */
const blanked = (text: string): string => (text.includes("\n") ? text.replace(/[^\n]/g, " ") : " ".repeat(text.length));

function readText(content: string): ScriptText {
  const spans = lexicalSpans(content);
  const code = spans
    .map(({ kind, start, end }) => (kind === "code" ? content.slice(start, end) : blanked(content.slice(start, end))))
    .join("");
  const comments = spans.filter(({ kind }) => kind === "comment");
  const literals = spans.filter(({ kind }) => kind === "string" || kind === "template");
  return { content, code, comments, literals, ...pairBrackets(code) };
}

/** How many of `items`, in source order, stand before `at`. */
export function countBefore<Item>(items: readonly Item[], at: number, offsetOf: (item: Item) => number): number {
  let low = 0;
  let high = items.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (offsetOf(items[middle]) < at) low = middle + 1;
    else high = middle;
  }
  return low;
}

/** The literals that open within the extent, in source order. */
export function literalsIn({ literals }: ScriptText, { start, end }: Extent): readonly Extent[] {
  const opensAt = (literal: Extent): number => literal.start;
  return literals.slice(countBefore(literals, start, opensAt), countBefore(literals, end, opensAt));
}

/** A sticky pattern matched exactly at `at`. */
export function matchAt(pattern: RegExp, text: string, at: number): RegExpExecArray | null {
  pattern.lastIndex = at;
  return pattern.exec(text);
}

/** The bracket closing the one at `open`, or the text's end when it never closes. */
export const closeOf = ({ code, partner }: ScriptText, open: number): number => (partner[open] === -1 ? code.length : partner[open]);

/** The end of the block `at` stands in. */
export const blockEnd = (text: ScriptText, at: number): number =>
  text.block[at] === -1 ? text.code.length : closeOf(text, text.block[at]);

/**
 * Does the line break at `newline` end a statement written without a
 * semicolon? It does when the text before it could be complete and the next
 * line opens with a word that starts something new.
 */
function endsStatement({ code, content }: ScriptText, newline: number): boolean {
  const next = significantFrom(code, newline);
  const opensStatement = isWordChar(code[next]) && !CONTINUING_WORDS.some((word) => wordAt(code, next, word));
  const last = significantBefore(code, newline);
  return opensStatement && (isWordChar(code[last]) || CLOSERS.includes(code.charAt(last)) || /^\s*["'`]/.test(content.slice(last + 1, newline)));
}

/**
 * The first offset from `from`, at its own bracket depth, that `stops` or that
 * ends the expression there: a closer, a `;`, or a line break that ends a
 * statement. Bracketed parts are stepped over whole.
 */
export function scan(text: ScriptText, from: number, stops: (at: number) => boolean): number {
  const { code } = text;
  for (let at = from; at < code.length; at += 1) {
    const char = code.charAt(at);
    if (stops(at) || char === ";" || CLOSERS.includes(char)) return at;
    if (char === "\n" && endsStatement(text, at)) return at;
    if (OPENERS.includes(char)) at = closeOf(text, at);
  }
  return code.length;
}

/** The end of the list item written from `from`: its comma, or the end of the expression. */
export const listItemEnd = (text: ScriptText, from: number): number => scan(text, from, (at) => text.code[at] === ",");

/** Is the character at `at` a ternary's `?` — neither `?.` nor half of a `??`? */
export const isTernary = (code: string, at: number): boolean =>
  code[at] === "?" && code[at + 1] !== "?" && code[at - 1] !== "?" && !(code[at + 1] === "." && !/\d/.test(code.charAt(at + 2)));

/** The `:` that pairs the ternary `?` at `question`. */
export function ternaryColon(text: ScriptText, question: number): number {
  let nested = 0;
  return scan(text, question + 1, (at) => {
    if (isTernary(text.code, at)) nested += 1;
    if (text.code[at] === ":") nested -= 1;
    return nested < 0;
  });
}

/** The ternary `?` that the `:` at `colon` pairs, or -1 when it is no ternary's. A `}` that a new statement or member follows ends the search. */
export function ternaryQuestion({ code, partner }: ScriptText, colon: number): number {
  let nested = 0;
  for (let at = colon - 1; at >= 0; at -= 1) {
    const char = code.charAt(at);
    if (isTernary(code, at)) {
      if (nested === 0) return at;
      nested -= 1;
    } else if (char === ":") nested += 1;
    else if (CLOSERS.includes(char)) {
      if (partner[at] === -1 || (char === "}" && isWordChar(code[significantFrom(code, at + 1)]))) return -1;
      at = partner[at];
    } else if (OPENERS.includes(char) || char === ";" || char === ",") return -1;
  }
  return -1;
}

/** Where the expression around `start` begins, at its own bracket depth: after an opener, a separator, an assignment or a `return`. */
export function expressionStart({ code, partner }: ScriptText, start: number): number {
  for (let at = start - 1; at >= 0; at -= 1) {
    const char = code.charAt(at);
    if (char === "}" || OPENERS.includes(char) || ";,:".includes(char) || isTernary(code, at)) return at + 1;
    if (code.startsWith("=>", at)) return at + 2;
    if (char === "=" && !"=!<>".includes(code.charAt(at - 1)) && code[at + 1] !== "=") return at + 1;
    if (char === "n" && wordAt(code, at - 5, "return")) return at + 1;
    if (CLOSERS.includes(char)) at = Math.max(partner[at], 0);
  }
  return 0;
}

/**
 * Where the expression written from `from` begins: its first code, or the
 * literal it opens with. A literal is blank in the code, so without this the
 * `{` of a template's first `${` would pass for the brace of a block.
 */
export function expressionFrom(text: ScriptText, from: number): number {
  const at = significantFrom(text.code, from);
  return literalsIn(text, { start: from, end: at }).at(0)?.start ?? at;
}

/** The end of the statement starting at or after `from`: a block's closing brace, or the end of its expression. */
export function statementEnd(text: ScriptText, from: number): number {
  const at = significantFrom(text.code, from);
  return text.code[at] === "{" ? closeOf(text, at) + 1 : scan(text, at, () => false);
}

/** A site with the 1-based line it is reported on and that line's text. */
export type Located<Site> = Readonly<{ site: Site; line: number; text: string }>;

/** Each site's line, counted once across the file: the sites arrive in source order. */
export function located<Site extends Readonly<{ at: number }>>(content: string, sites: readonly Site[]): readonly Located<Site>[] {
  let line = 1;
  let counted = 0;
  return sites.map((site): Located<Site> => {
    line += content.slice(counted, site.at).split("\n").length - 1;
    counted = site.at;
    const lineEnd = content.indexOf("\n", site.at);
    const text = content.slice(content.lastIndexOf("\n", site.at) + 1, lineEnd === -1 ? content.length : lineEnd);
    return { site, line, text };
  });
}
