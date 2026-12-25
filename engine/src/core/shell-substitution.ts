/**
 * The ONE quote-aware traversal of top-level command/process substitutions,
 * built on the one quote lexer (`core/shell-quoting`) and the span closers of
 * `core/shell-line-lexer`. A line cut on its substitutions is read already
 * (`ReadText`), and so is every rendering of it. Pure: shared by the state-file guard's matching views and
 * recursive judging (`blankSubstitutions`, `flattenSubstitutions`), by the subagent authority guard's two views of a
 * line (`substitutionViews`) and by test-evidence classification, so the
 * guards and the evidence ledger cannot disagree about where a substitution
 * begins and ends.
 *
 * One walk (`findSubstitutions`) finds a text's substitutions; every rendering
 * of the text is derived from what it found (`standingIn`, `renderSubstitutions`),
 * so two renderings of one text can never disagree about where a substitution is.
 */

import { match } from "ts-pattern";
import { closingBacktick, closingBrace, closingParen, isArithmeticExpansion, readWithStandIns, runsCommands, type ReadText, type TextSpan } from "./shell-line-lexer";
import { CONTINUE, halt, lexShellQuotes, skip } from "./shell-quoting";
import { KNOWN_WORD_PART, OPAQUE_PART, renderWordParts, type TagPart, type WordPart } from "./shell-word-parts";

/** How a caller replaces one substitution: its body and what the walk knows
 *  of it, mapped to the word parts that stand for its output. */
export type SubstitutionRendering = (body: string, context: SubstitutionContext) => readonly WordPart[];

export interface SubstitutionScan {
  /** Substitution bodies, outermost-first (one nesting level). */
  readonly bodies: readonly string[];
  /** Text with each substitution replaced by the parts `onBody(body)` returns,
   *  rendered (`renderWordParts`). When `unclosed`,
   *  this holds everything BEFORE the offending opener — the opener onward is
   *  dropped (blank-to-end), which is maximal reveal for the matching view. */
  readonly rebuilt: ReadText;
  /** An opener (`$(`, `<(`/`>(`, backtick) had no matching closer. */
  readonly unclosed: boolean;
}

/** One piece of a walked text: text the walk copied as written, or one
 *  substitution with where it stands and what the walk knows of it. */
export type SubstitutionPiece =
  | Readonly<{ kind: "written"; text: string }>
  | Readonly<{ kind: "substitution"; body: string; span: TextSpan; context: SubstitutionContext }>;

/**
 * A text's top-level substitutions, found by one walk (`findSubstitutions`):
 * the text as pieces, each written run and each substitution in order, ending
 * before an opener that never closed. Every rendering is derived from it.
 */
export type FoundSubstitutions = Readonly<{
  pieces: readonly SubstitutionPiece[];
  /** Where `pieces` end: the text's end, or the opener that never closed. */
  end: number;
  /** An opener had no matching closer. */
  unclosed: boolean;
}>;

/**
 * What a caller may know about one substitution beyond its body text.
 *
 *   known-word — a `cat` quoted heredoc (`staticHeredocCat`) standing as an
 *                entire double-quoted word: whitespace or the line edge before
 *                the opening `"`, and the closing `"` directly after `)` then
 *                whitespace, a separator or the line edge. Its output is
 *                exactly `literal`, one word with no adjacent text to join,
 *                neither word-split nor globbed.
 *   opaque     — every other substitution: its output is not statically known.
 */
export type SubstitutionContext =
  | Readonly<{ kind: "known-word"; literal: string }>
  | Readonly<{ kind: "opaque" }>;

const OPAQUE: SubstitutionContext = Object.freeze({ kind: "opaque" });

/**
 * The one part a substitution's output stands as in a guard text: a known
 * word as the known-word tag, unless its literal starts with `-` (loom#282:
 * the read-only classifiers judge a word by its spelling, and a static word
 * standing for `--output=…` or `-O./x.sh` is one they would admit as an
 * operand while git, sort or find ran the option); every other output opaque.
 */
export const substitutionOutput = (context: SubstitutionContext): TagPart =>
  match(context)
    .with({ kind: "known-word" }, ({ literal }) => (literal.startsWith("-") ? OPAQUE_PART : KNOWN_WORD_PART))
    .with({ kind: "opaque" }, () => OPAQUE_PART)
    .exhaustive();

/** A rendering that stands each substitution as exactly one tag: the shape of
 *  both views' renderings (`substitutionViews`). */
export type TagRendering =(body: string, context: SubstitutionContext) => readonly [TagPart];

/**
 * The one output rendering: each substitution as its output part
 * (`substitutionOutput`). It renders the subagent guard's known view of a line
 * (`substitutionViews`) and the state guard's wildcard matching base
 * (`referencesPattern` in core/shell-match-views), so both read a
 * substitution's output the same way.
 */
export const outputRendering: TagRendering = (_body, context) => [substitutionOutput(context)];

/** Each substitution as the opaque tag. */
const opaqueRendering: TagRendering = () => [OPAQUE_PART];

const WORD_EDGE_BEFORE = (c: string | undefined): boolean => c === undefined || /\s/.test(c);
const WORD_EDGE_AFTER = (c: string | undefined): boolean => c === undefined || /[\s;&|)]/.test(c);

/** Is the `$(…)` at `opener`, closing at `close`, a `cat` quoted heredoc
 *  standing as an entire double-quoted word? Then its output is known. */
function knownWordAt(text: string, opener: number, close: number, inDoubleQuotes: boolean): SubstitutionContext {
  const wholeQuotedWord = inDoubleQuotes && text[opener - 1] === '"' &&
    WORD_EDGE_BEFORE(text[opener - 2]) && text[close + 1] === '"' && WORD_EDGE_AFTER(text[close + 2]);
  const heredoc = wholeQuotedWord ? staticHeredocCat(text, opener + 2) : null;
  return heredoc === null || heredoc.close !== close ? OPAQUE : Object.freeze({ kind: "known-word", literal: heredoc.literal });
}

/** The commands a backtick body runs: bash drops the backslash before a
 *  backtick, a `$` or a backslash there (and before a `"` when the whole
 *  stands in double quotes) and reads what is left. A backslash-newline goes
 *  first, wherever it stands: even in single quotes or a comment, which then
 *  runs on over the next line. */
const backtickBody = (written: string, inDoubleQuotes: boolean): string =>
  written.replace(/\\([^])/g, (pair, escaped: string) => (escaped === "\n" ? "" : pair))
    .replace(inDoubleQuotes ? /\\([`$\\"])/g : /\\([`$\\])/g, "$1");

/** One span that runs commands: their text and the index of its last character, or an opener that never closes. */
type CommandSpan = Readonly<{ kind: "closed"; body: string; close: number }> | Readonly<{ kind: "unclosed" }>;

const UNCLOSED: CommandSpan = Object.freeze({ kind: "unclosed" });

/** The span that ends at `close` (-1: nowhere) and runs what `body` cuts out for it. */
const spanTo = (close: number, body: (close: number) => string): CommandSpan =>
  close === -1 ? UNCLOSED : { kind: "closed", body: body(close), close };

/**
 * The `$(…)`, backtick or (bash 5.3) `${ …; }` span opening at `i`, or null
 * when none does. The body of a `$((…))` keeps both its parentheses: read again
 * on its own it must still be arithmetic, where a `#` hides nothing
 * (`$((1 + #$(cmd)` + newline + `1))` runs `cmd`).
 */
function commandSubstitutionAt(text: string, i: number, inDoubleQuotes: boolean): CommandSpan | null {
  if (text[i] === "`") {
    return spanTo(closingBacktick(text, i + 1), (close) => backtickBody(text.slice(i + 1, close), inDoubleQuotes));
  }
  if (text[i] === "$" && text[i + 1] === "{" && runsCommands(text[i + 2])) {
    return spanTo(closingBrace(text, i + 2), (close) => text.slice(i + 3, close));
  }
  if (text[i] !== "$" || text[i + 1] !== "(") return null;
  return spanTo(closingParen(text, i + 2), (close) =>
    (isArithmeticExpansion(text, i, close) ? text.slice(i + 1, close + 1) : text.slice(i + 2, close)));
}

/** A substitution `span`, and where it opens. */
export type PlacedSpan = Readonly<{ at: number; span: CommandSpan }>;

/**
 * The command substitutions of text whose quote characters are data (an
 * unquoted here-document's body): only a backslash, and the pid `$$`, keep the
 * character after them from opening one. In order, up to one that never closes.
 */
export function substitutionsPastQuotes(text: string): readonly PlacedSpan[] {
  const spans: PlacedSpan[] = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\\" || text.startsWith("$$", i)) {
      i++;
      continue;
    }
    const span = commandSubstitutionAt(text, i, false);
    if (span === null) continue;
    spans.push({ at: i, span });
    if (span.kind === "unclosed") break;
    i = span.close;
  }
  return spans;
}

/** One substitution found at an opener. */
type SubstitutionAt = Readonly<{ span: CommandSpan; context: SubstitutionContext }>;

/**
 * The substitution opening at `i`, or null. Command substitution `$(…)` and
 * backticks are live inside double quotes; process substitution `<(…)`/`>(…)`
 * only outside every quote, so it is literal there.
 */
function substitutionAt(text: string, i: number, inDoubleQuotes: boolean): SubstitutionAt | null {
  const span = commandSubstitutionAt(text, i, inDoubleQuotes);
  if (span !== null) {
    const mayBeKnown = span.kind === "closed" && text[i + 1] === "(";
    return { span, context: mayBeKnown ? knownWordAt(text, i, span.close, inDoubleQuotes) : OPAQUE };
  }
  if (inDoubleQuotes || text[i + 1] !== "(" || (text[i] !== "<" && text[i] !== ">")) return null;
  return { span: spanTo(closingParen(text, i + 2), (close) => text.slice(i + 2, close)), context: OPAQUE };
}

/**
 * One walk of the quote lexer: a `'` inside double quotes (`"it's"`) is a
 * literal apostrophe there, and must stay one — reading it as a quote disabled
 * the whole substitution defense after any double-quoted apostrophe (round
 * 20). Nothing is live inside `'…'` and `$'…'`. The caller decides the
 * unclosed policy from `unclosed`.
 *
 * The walker-divergence property net (tests/core/guard-state-file-walkers.test.ts)
 * pins its span decisions against an independent reference walker.
 */
export function findSubstitutions(text: string): FoundSubstitutions {
  const pieces: SubstitutionPiece[] = [];
  // Text outside a substitution is copied as written, so each written piece is
  // the slice from where the last substitution closed.
  let writtenFrom = 0;
  const writtenUpTo = (end: number): void => {
    if (end > writtenFrom) pieces.push(Object.freeze({ kind: "written", text: text.slice(writtenFrom, end) }));
  };
  const unclosedAt = lexShellQuotes<number>(text, 0, (token) => {
    // An unquoted backtick opens a region of its own; every other opener is a character.
    const opensBacktick = token.kind === "open" && token.quote === "`";
    const live = token.kind === "text" && !token.pid && (token.quote === null || token.quote === '"');
    if (!opensBacktick && !live) return CONTINUE;
    const found = substitutionAt(text, token.index, token.quote === '"');
    if (found === null) return CONTINUE;
    const { span, context } = found;
    if (span.kind === "unclosed") return halt(token.index);
    writtenUpTo(token.index);
    writtenFrom = span.close + 1;
    pieces.push(Object.freeze({ kind: "substitution", body: span.body, span: { start: token.index, end: writtenFrom }, context }));
    // The lexer still closes the region a backtick opened.
    return skip(opensBacktick ? span.close : span.close + 1);
  }).halted;
  const end = unclosedAt ?? text.length;
  writtenUpTo(end);
  return Object.freeze({ pieces: Object.freeze(pieces), end, unclosed: unclosedAt !== null });
}

/** `text`, which `found` was found in, up to where it ends, with the parts
 *  `onBody` returns for each substitution in its place: read text still. */
const standingIn = (text: ReadText, found: FoundSubstitutions, onBody: SubstitutionRendering): ReadText =>
  readWithStandIns(text, [
    ...found.pieces.flatMap((piece) => (piece.kind === "substitution" ? [{ ...piece.span, parts: onBody(piece.body, piece.context) }] : [])),
    { start: found.end, end: text.length, parts: [] },
  ]);

/** The text `found` was found in, with each substitution replaced by the parts
 *  `onBody` returns for it, rendered (`renderWordParts`) in order: for matching,
 *  never for a cut into segments, which takes a `ReadText`. */
export const renderSubstitutions = (found: FoundSubstitutions, onBody: SubstitutionRendering): string =>
  found.pieces.map((piece) =>
    match(piece)
      .with({ kind: "written" }, ({ text }) => text)
      .with({ kind: "substitution" }, ({ body, context }) => renderWordParts(onBody(body, context)))
      .exhaustive()).join("");

/** The substitution bodies `found` holds, outermost-first. */
const bodiesOf = (found: FoundSubstitutions): readonly string[] =>
  found.pieces.flatMap((piece) => (piece.kind === "substitution" ? [piece.body] : []));

/** One walk of `text`, rendered once: its bodies, the text with each
 *  substitution replaced by the parts `onBody` returns, and whether an opener
 *  was left unclosed. */
export function scanSubstitutions(text: ReadText, onBody: SubstitutionRendering): SubstitutionScan {
  const found = findSubstitutions(text);
  return { bodies: bodiesOf(found), rebuilt: standingIn(text, found, onBody), unclosed: found.unclosed };
}

declare const substitutionViewsBrand: unique symbol;

/**
 * One line's substitutions rendered two ways from ONE walk (loom#286 item 3):
 *
 *   opaque — every substitution as the opaque tag: the text every path
 *            judgment reads, and the text the line is cut into segments on;
 *   known  — every substitution as its output part (`substitutionOutput`): a
 *            known heredoc word as the known-word tag, the static operand the
 *            read-only classifiers read.
 *
 * Each substitution renders as exactly one tag in both (`TagRendering`), and
 * the codec gives each tag one code unit of text, so the two views are the
 * same length and differ only at the position where a known word stands. A
 * span of the opaque view is therefore the same span of the known view: a line
 * is cut once, on the opaque view, and each segment's known view is that span
 * of the known text (`viewedPipeChains` in core/shell-command-head, which cuts
 * the views it is given and no other text). A substitution's output never
 * cuts a line, in bash or here. Only {@link substitutionViews} makes one, and
 * it refuses to make one whose views differ in length.
 */
export type SubstitutionViews = Readonly<{
  opaque: ReadText;
  known: ReadText;
  /** Substitution bodies, outermost-first (one nesting level). */
  bodies: readonly string[];
  /** An opener had no closer: both views end before it. */
  unclosed: boolean;
}> & { readonly [substitutionViewsBrand]: true };

/** One line's two views from one walk. Two views of different lengths would
 *  pair every segment after a misaligned substitution with the wrong span, so
 *  making one is a defect, never a line: it throws. */
export function substitutionViews(text: ReadText): SubstitutionViews {
  const found = findSubstitutions(text);
  const opaque = standingIn(text, found, opaqueRendering);
  const known = standingIn(text, found, outputRendering);
  if (known.length !== opaque.length) {
    throw new Error(`the known view (${known.length} code units) is not aligned with the opaque view (${opaque.length}): a tag renders as more than one code unit`);
  }
  const views: Omit<SubstitutionViews, typeof substitutionViewsBrand> = { opaque, known, bodies: bodiesOf(found), unclosed: found.unclosed };
  return Object.freeze(views) as SubstitutionViews;
}

/**
 * A substitution body that is exactly `cat` reading one QUOTED here-document
 * (`cat <<'D'` / `cat <<"D"` / `cat <<-'D'`, then the body, then the line `D`,
 * then only whitespace): bash performs no expansion in such a body, so the
 * substitution's output is exactly the literal body text. Recognized at the
 * position just past `$(`/`<(`/`>(`; returns the literal and the index of the
 * closing `)`, or null for any other shape (an unquoted delimiter, another
 * command, arguments or a pipe on the opener line, a missing terminator).
 * `knownWordAt` reads a known word through it: where the span closes is still
 * `closingParen`'s answer, and the two must agree.
 */
export function staticHeredocCat(command: string, start: number): Readonly<{ literal: string; close: number }> | null {
  const opener = /^[ \t]*cat[ \t]+<<(-?)[ \t]*(?:'([^'\n]+)'|"([^"\\\n$`]+)")[ \t]*\n/.exec(command.slice(start));
  if (opener === null) return null;
  const minus = opener[1] === "-";
  const delimiter = opener[2] ?? opener[3];
  const lines: string[] = [];
  let cursor = start + opener[0].length;
  while (cursor <= command.length) {
    const newline = command.indexOf("\n", cursor);
    const end = newline === -1 ? command.length : newline;
    const raw = command.slice(cursor, end);
    const line = minus ? raw.replace(/^\t+/, "") : raw;
    if (line === delimiter) {
      const after = /^[ \t\n]*\)/.exec(command.slice(end));
      return after === null ? null : { literal: lines.join("\n"), close: end + after[0].length - 1 };
    }
    if (newline === -1) return null; // no terminator line: not this shape
    lines.push(line);
    cursor = newline + 1;
  }
  return null;
}
