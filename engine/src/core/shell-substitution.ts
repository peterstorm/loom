/**
 * The ONE quote-aware traversal of top-level command/process substitutions,
 * with the span closers it is built from. Pure: shared by the state-file
 * guard's matching views and recursive judging (`blankSubstitutions`,
 * `flattenSubstitutions`), by the subagent authority guard's two views of a
 * line (`substitutionViews`) and by test-evidence classification, so the
 * guards and the evidence ledger cannot disagree about where a substitution
 * begins and ends.
 *
 * One walk (`findSubstitutions`) finds a text's substitutions; every rendering
 * of the text is derived from what it found (`renderSubstitutions`), so two
 * renderings of one text can never disagree about where a substitution is.
 */

import { match } from "ts-pattern";
import { CONTINUE, halt, scanUnquoted } from "./shell-quoting";
import { KNOWN_WORD_PART, OPAQUE_PART, renderWordParts, type TagPart, type WordPart } from "./shell-word-parts";

/** How a caller replaces one substitution: its body and what the walk knows
 *  of it, mapped to the word parts that stand for its output. */
export type SubstitutionRendering = (body: string, context: SubstitutionContext) => readonly WordPart[];

/** The substitutions of a rendered text: their bodies, outermost-first (one
 *  nesting level), where in that text what stands for each begins, and where
 *  the text goes on after each, there and in the source. */
export type RenderedBodies = Readonly<{
  bodies: readonly string[];
  starts: readonly number[];
  resumes: readonly Readonly<{ source: number; rendered: number }>[];
}>;

/** Where in a rendered text each of `offsets` stands: places of its source, in order, that are in no substitution. */
export function renderedOffsets({ resumes }: Pick<RenderedBodies, "resumes">, offsets: readonly number[]): readonly number[] {
  let next = 0;
  return offsets.map((offset) => {
    while (next < resumes.length && resumes[next].source <= offset) next++;
    const last = resumes[next - 1];
    return last === undefined ? offset : last.rendered + offset - last.source;
  });
}

export interface SubstitutionScan extends RenderedBodies {
  /** Text with each substitution replaced by the parts `onBody(body)` returns,
   *  rendered (`renderWordParts`). When `unclosed`,
   *  this holds everything BEFORE the offending opener — the opener onward is
   *  dropped (blank-to-end), which is maximal reveal for the matching view. */
  readonly rebuilt: string;
  /** An opener (`$(`, `<(`/`>(`, backtick) had no matching closer. */
  readonly unclosed: boolean;
}

/** One piece of a walked text: text the walk copied as written, or one
 *  substitution with what the walk knows of it and where the text goes on
 *  after it. */
export type SubstitutionPiece =
  | Readonly<{ kind: "written"; text: string }>
  | Readonly<{ kind: "substitution"; body: string; context: SubstitutionContext; end: number }>;

/**
 * A text's top-level substitutions, found by one walk (`findSubstitutions`):
 * the text as pieces, each written run and each substitution in order, ending
 * before an opener that never closed. Every rendering is derived from it.
 */
export type FoundSubstitutions = Readonly<{
  pieces: readonly SubstitutionPiece[];
  /** An opener had no matching closer: `pieces` end before it. */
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

/** The `$(`, `<(` or `>(` substitution opened at `opener` under `quote`: the
 *  index of its closing `)` (-1 when it never closes) and what the walk knows
 *  of it — a known word only for a `cat` quoted heredoc standing as an entire
 *  double-quoted command substitution word. */
function parenSubstitution(
  text: string,
  opener: number,
  quote: '"' | "'" | null,
): Readonly<{ close: number; context: SubstitutionContext }> {
  const heredoc = staticHeredocCat(text, opener + 2);
  const close = heredoc?.close ?? findGenericClosingParen(text, opener + 2);
  const wholeQuotedWord = text[opener] === "$" && quote === '"' && text[opener - 1] === '"' &&
    WORD_EDGE_BEFORE(text[opener - 2]) && text[close + 1] === '"' && WORD_EDGE_AFTER(text[close + 2]);
  return { close, context: heredoc !== null && wholeQuotedWord ? Object.freeze({ kind: "known-word", literal: heredoc.literal }) : OPAQUE };
}

/**
 * Quote state is tracked as `'"' | "'" | null`, NOT a lone single-quote flag:
 * a `'` inside double quotes (`"it's"`) is a literal apostrophe that must NOT
 * open a single-quoted region (the round-20 regression that disabled the whole
 * substitution defense after any double-quoted apostrophe). Command
 * substitution `$(…)` and backticks stay LIVE inside double quotes (bash still
 * performs them); process substitution `<(…)`/`>(…)` is a substitution only when
 * UNQUOTED (bash does not perform it inside double quotes), so it is treated
 * literally there. The caller decides the unclosed policy from `unclosed`.
 *
 * The walker-divergence property net (tests/core/guard-state-file-walkers.test.ts)
 * pins its span decisions against an independent reference walker: a
 * regression in THIS quote state machine silently disables the guard's
 * substitution defense.
 */
export function findSubstitutions(text: string): FoundSubstitutions {
  const pieces: SubstitutionPiece[] = [];
  // Text outside a substitution is copied as written, so each written piece is
  // the slice from where the last substitution closed.
  let writtenFrom = 0;
  const writtenUpTo = (end: number): void => {
    if (end > writtenFrom) pieces.push(Object.freeze({ kind: "written", text: text.slice(writtenFrom, end) }));
  };
  const found = (opener: number, bodyStart: number, close: number, context: SubstitutionContext): void => {
    writtenUpTo(opener);
    writtenFrom = close + 1;
    pieces.push(Object.freeze({ kind: "substitution", body: text.slice(bodyStart, close), context, end: writtenFrom }));
  };
  const ended = (end: number, unclosed: boolean): FoundSubstitutions => {
    writtenUpTo(end);
    return Object.freeze({ pieces: Object.freeze(pieces), unclosed });
  };
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote === "'") {
      if (c === "'") quote = null; // inside '…': everything literal until the close
      continue;
    }
    if (c === "\\") { i++; continue; }
    // A `'` opens a single-quoted region ONLY when unquoted; inside `"…"` it is a
    // literal apostrophe (`"it's"`) and MUST NOT flip to single-quote mode — doing
    // so disabled every substitution after it (the round-20 regression). It stays
    // written text while `$(…)`/backticks below stay live.
    if (c === "'" && quote === null) { quote = "'"; continue; }
    if (c === '"') { quote = quote === '"' ? null : '"'; continue; }
    const isCmdSub = c === "$" && text[i + 1] === "(";
    const isProcSub = quote === null && (c === "<" || c === ">") && text[i + 1] === "(";
    if (isCmdSub || isProcSub) {
      const { close, context } = parenSubstitution(text, i, quote);
      if (close === -1) return ended(i, true);
      found(i, i + 2, close, context);
      i = close;
      continue;
    }
    if (c === "`") {
      const close = findClosingBacktick(text, i + 1);
      if (close === -1) return ended(i, true);
      found(i, i + 1, close, OPAQUE);
      i = close;
    }
  }
  return ended(text.length, false);
}

/** The text `found` was found in, with each substitution replaced by the parts
 *  `onBody` returns for it, rendered (`renderWordParts`) in order. */
export const renderSubstitutions = (found: FoundSubstitutions, onBody: SubstitutionRendering): string => rendered(found, onBody).rebuilt;

/** `renderSubstitutions`, with where the rendering of each substitution starts and ends in it. */
function rendered(found: FoundSubstitutions, onBody: SubstitutionRendering): Pick<SubstitutionScan, "rebuilt" | "starts" | "resumes"> {
  const texts = found.pieces.map((piece) =>
    match(piece)
      .with({ kind: "written" }, ({ text }) => text)
      .with({ kind: "substitution" }, ({ body, context }) => renderWordParts(onBody(body, context)))
      .exhaustive());
  const starts: number[] = [];
  const resumes: RenderedBodies["resumes"][number][] = [];
  let at = 0;
  texts.forEach((text, index) => {
    const piece = found.pieces[index];
    if (piece.kind === "substitution") starts.push(at);
    at += text.length;
    if (piece.kind === "substitution") resumes.push({ source: piece.end, rendered: at });
  });
  return { rebuilt: texts.join(""), starts, resumes };
}

/** The substitution bodies `found` holds, outermost-first. */
const bodiesOf = (found: FoundSubstitutions): readonly string[] =>
  found.pieces.flatMap((piece) => (piece.kind === "substitution" ? [piece.body] : []));

/** One walk of `text`, rendered once: its bodies, the text with each
 *  substitution replaced by the parts `onBody` returns, where each of those
 *  starts, and whether an opener was left unclosed. */
export function scanSubstitutions(text: string, onBody: SubstitutionRendering): SubstitutionScan {
  const found = findSubstitutions(text);
  return { bodies: bodiesOf(found), ...rendered(found, onBody), unclosed: found.unclosed };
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
export type SubstitutionViews = RenderedBodies & Readonly<{
  opaque: string;
  known: string;
  /** An opener had no closer: both views end before it. */
  unclosed: boolean;
}> & { readonly [substitutionViewsBrand]: true };

/** One line's two views from one walk. Two views of different lengths would
 *  pair every segment after a misaligned substitution with the wrong span, so
 *  making one is a defect, never a line: it throws. */
export function substitutionViews(text: string): SubstitutionViews {
  const found = findSubstitutions(text);
  const { rebuilt: opaque, starts, resumes } = rendered(found, opaqueRendering);
  const known = renderSubstitutions(found, outputRendering);
  if (known.length !== opaque.length) {
    throw new Error(`the known view (${known.length} code units) is not aligned with the opaque view (${opaque.length}): a tag renders as more than one code unit`);
  }
  const views = { opaque, known, bodies: bodiesOf(found), starts, resumes, unclosed: found.unclosed };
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
 * The body is data, so quote characters and parentheses inside it never
 * affect the span — which the generic quote-aware closer would get wrong.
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

/** Index of the `)` closing a substitution opened before `start`. Paren depth
 *  is counted quote-aware, and a BACKTICK body counts as quoted, so
 *  `` $(`a)b`) `` closes at the final `)`. A `cat` quoted-heredoc body
 *  (`staticHeredocCat`) is data and closes at its exact span. -1 when unclosed. */
export function findClosingParen(command: string, start: number): number {
  return staticHeredocCat(command, start)?.close ?? findGenericClosingParen(command, start);
}

/** The quote-aware paren-depth closer behind findClosingParen. */
function findGenericClosingParen(command: string, start: number): number {
  let depth = 1;
  return scanUnquoted<number>(command, start, (c, i) => {
    if (c === "(") depth++;
    if (c === ")") {
      depth--;
      if (depth === 0) return halt(i);
    }
    return CONTINUE;
  }) ?? -1;
}

/** Index of the backtick closing a body opened before `start` (backslash-
 *  escape aware). -1 when unclosed. */
export function findClosingBacktick(command: string, start: number): number {
  for (let i = start; i < command.length; i++) {
    if (command[i] === "\\") {
      i++;
      continue;
    }
    if (command[i] === "`") return i;
  }
  return -1;
}
