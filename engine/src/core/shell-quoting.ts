/**
 * The ONE quote-aware shell lexer (`lexShellQuotes`) and its unquoted
 * projection (`scanUnquoted`).
 *
 * Hand-rolled copies of this loop existed — `hasOutputRedirect` and a
 * parenthesis closer in `core/guard-state-file`, and the command parser now in
 * `core/shell-command` — and they had already diverged. Two counted a
 * backtick as a quote opener; the closer did not. So in `` $(`a)b`) ``
 * the `)` inside the backtick body was read as the outer substitution's close,
 * and the command guard analysed a truncated body: not fail-closed, because
 * `openerLineGroups` and the heredoc opener scan resume at `close + 1` — inside
 * a still-live substitution — rather than treating the span as unparseable.
 *
 * Later copies — the segment splitter and the env-prefix strip
 * (`core/shell-command`), `splitFusedRedirect` (`core/shell-command-head`),
 * and the redirect and word scans of `core/shell-write-targets` — were folded
 * in the same way. The quote alphabet and the escape rule live here, once:
 * most callers supply only what they do at an unquoted character
 * (`scanUnquoted`); a caller that rebuilds a word's value sees every token
 * (`lexShellQuotes`).
 *
 * Where a region CLOSES is not decided here: a double quote holds whole
 * substitutions, each with quotes of its own (`"$(echo '"')"`), so the close
 * is `core/shell-line-lexer`'s answer. That module also reads what needs the
 * whole line — comments, here-documents, nesting. This one reads text whose
 * comments are already blanked, so it may start anywhere in it, a segment cut
 * mid-word included: a `#` here is an ordinary character.
 *
 * The substitution and heredoc walks (`core/shell-substitution`,
 * `core/shell-heredoc`) visit this lexer too. The normalizer
 * (`core/shell-normalize`) keeps its own loop, because it decodes what it
 * reads; it takes the ANSI-C close and decode from `core/shell-ansi-c`.
 *
 * Pure module: no I/O, no clock, no randomness.
 */

import { findAnsiCClose } from "./shell-ansi-c";
import { closingBacktick, closingDoubleQuote } from "./shell-line-lexer";

/** What opens a quoted region: a quote character, or `$'` for ANSI-C quoting. */
export type ShellQuote = '"' | "'" | "`" | "$'";

/**
 * What a visitor decides at one unquoted character.
 *
 * `skip` exists for a caller that consumes a span it has already classified
 * (`>&2`, a whole `$(…)`): the alternative was letting it mutate the loop
 * index, which is exactly the coupling that let the hand-rolled copies drift.
 */
export type UnquotedStep<T> =
  | Readonly<{ kind: "continue" }>
  | Readonly<{ kind: "skip"; resumeAt: number }>
  | Readonly<{ kind: "halt"; value: T }>;

export const CONTINUE: UnquotedStep<never> = Object.freeze({ kind: "continue" as const });
export const skip = (resumeAt: number): UnquotedStep<never> => Object.freeze({ kind: "skip" as const, resumeAt });
export const halt = <T>(value: T): UnquotedStep<T> => Object.freeze({ kind: "halt" as const, value });

/**
 * One lexical unit of shell text as the quote lexer reads it. `quote` is the
 * region the unit sits in (null outside every quote):
 *
 *  - `text` — one ordinary character; `pid` marks the second `$` of `$$` (the
 *    shell's pid), which opens nothing whatever follows it;
 *  - `escape` — a backslash and the character it escapes (`escaped`, empty
 *    when the backslash ends the text), at the backslash's index;
 *  - `open` / `close` — what opens or closes the region `quote`. An ANSI-C
 *    region opens at its `$`, two characters wide, and closes at its `'`.
 */
export type ShellQuoteToken =
  | Readonly<{ kind: "text"; char: string; index: number; quote: ShellQuote | null; pid: boolean }>
  | Readonly<{ kind: "escape"; escaped: string; index: number; quote: ShellQuote | null }>
  | Readonly<{ kind: "open" | "close"; index: number; quote: ShellQuote }>;

/** A quoted region: what opened it, and the index of what closes it (-1 when nothing does). */
type QuotedRegion = Readonly<{ quote: ShellQuote; close: number }>;

/** The quoted region opening at the unquoted character at `i`, or null. */
function regionAt(text: string, i: number): QuotedRegion | null {
  const char = text[i];
  if (char === "'") return { quote: char, close: text.indexOf("'", i + 1) };
  if (char === '"') return { quote: char, close: closingDoubleQuote(text, i + 1) };
  if (char === "`") return { quote: char, close: closingBacktick(text, i + 1) };
  return char === "$" && text[i + 1] === "'" ? { quote: "$'", close: findAnsiCClose(text, i + 2) } : null;
}

/**
 * THE quote lexer: walk `text` from `start`, handing `visit` every lexical
 * unit (`ShellQuoteToken`), and report the first `halt` value and the quote
 * still open when the walk stops (end of text or halt).
 *
 * Quoting follows bash: `"`, `'`, `` ` `` and `$'` open a region, and a
 * backslash escapes the next character everywhere EXCEPT inside single quotes.
 * The `$` of `$'` opens nothing when it is the second of `$$` (the shell's
 * pid), quoted or escaped. A `skip` resumes at its index in the CURRENT quote
 * state.
 */
export function lexShellQuotes<T>(
  text: string,
  start: number,
  visit: (token: ShellQuoteToken) => UnquotedStep<T>,
): Readonly<{ halted: T | null; openQuote: ShellQuote | null }> {
  let region: QuotedRegion | null = null;
  let pidDollar = -1;
  for (let i = start; i < text.length; i++) {
    const char = text.charAt(i);
    const quote: ShellQuote | null = region?.quote ?? null;
    const opened: QuotedRegion | null = region === null && i !== pidDollar ? regionAt(text, i) : null;
    let token: ShellQuoteToken;
    if (char === "\\" && quote !== "'") {
      token = { kind: "escape", escaped: text[i + 1] ?? "", index: i, quote };
      i++;
    } else if (region !== null && i === region.close) {
      token = { kind: "close", index: i, quote: region.quote };
      region = null;
    } else if (opened !== null) {
      token = { kind: "open", index: i, quote: opened.quote };
      region = opened;
      i += opened.quote.length - 1;
    } else {
      token = { kind: "text", char, index: i, quote, pid: i === pidDollar };
      if (char === "$" && text[i + 1] === "$" && i !== pidDollar) pidDollar = i + 1;
    }
    const step = visit(token);
    if (step.kind === "halt") return Object.freeze({ halted: step.value, openQuote: region?.quote ?? null });
    if (step.kind === "skip") i = step.resumeAt - 1;
  }
  return Object.freeze({ halted: null, openQuote: region?.quote ?? null });
}

/**
 * Walk `text` from `start`, calling `visit` for every character OUTSIDE a
 * quoted region (never a quote character or an escape pair), and return the
 * first `halt` value — or `null` if the scan reaches the end without one.
 * The unquoted projection of `lexShellQuotes`.
 */
export function scanUnquoted<T>(
  text: string,
  start: number,
  visit: (char: string, index: number) => UnquotedStep<T>,
): T | null {
  return lexShellQuotes<T>(text, start, (token) =>
    token.kind === "text" && token.quote === null ? visit(token.char, token.index) : CONTINUE).halted;
}

/**
 * The quote character still open after walking `text` from `start` — `null`
 * when every opened region was closed. This is the balance check raw
 * per-character parity cannot express: an escaped quote (`\"`) or a quote
 * nested inside another region (`'a " b'`) does not open, while an even raw
 * count can still leave a region open (`\" a"`).
 */
export function openQuoteAfter(text: string, start: number): ShellQuote | null {
  return lexShellQuotes(text, start, () => CONTINUE).openQuote;
}

/**
 * Render `value` as exactly one sh word that reads back as `value`: the
 * inverse of the scan above. Single quotes disable every expansion, so the
 * only character to handle is `'` itself, which closes the quote, emits an
 * escaped `'`, and reopens it.
 */
export function quoteShellArgument(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}
