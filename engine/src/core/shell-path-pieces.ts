/**
 * Where a path may hide in a word or in a program's code, and how far a
 * pattern in each place may reach (ADR-0147). The shell globs a whole word,
 * never text inside one: a word's whole view, its fused redirect target, a
 * part its unquoted metacharacters cut off and a `NAME=` value are `globbed`;
 * a `--flag=` value, a fused short option, a piece a quoted argument separates
 * and every token of code are `embedded` (`PieceExpansion`).
 *
 * Only the pieces live here. What a piece reaches — against the authority
 * roots, the directories a segment runs in and the values its line binds — is
 * the subagent guard's judgment (core/subagent-authority `candidateTouches`).
 *
 * Pure.
 */

import { ASSIGNMENT_WORD, splitFusedRedirect } from "./shell-command-head";
import { wordViews, type ReadingBudget } from "./shell-match-views";

/**
 * How the shell takes one candidate piece of a word:
 * - `globbed` — a whole word (a word's view, a fused redirect's target, a part
 *   the word's unquoted metacharacters cut off, a `NAME=` value), which the
 *   shell may expand as a pattern. A quoted word is judged so too (its views
 *   are quote-collapsed, and a program may expand it itself: `find -path`);
 * - `embedded` — text inside a word (a `--flag=` value, a fused short option,
 *   a piece a quoted argument separates) or a token of a program's code. The
 *   shell never globs it, but a program may (`watch "rm -rf /x/*"`), so a
 *   pattern there still names what it matches at or inside an authority root.
 *   Through a wildcard it never reaches an ancestor of one: a Javadoc opener
 *   `/**` in a quoted `sed` script or a `[^}]*` regex in `perl -ne` code names
 *   no directory above a root (#378, #315). A substitution's stand-in tag may
 *   still: it stands for any text. A pattern code hands a call known to expand
 *   it is no token here but a word of its own (core/code-pattern-expanders).
 */
export type PieceExpansion = "globbed" | "embedded";

/** One place a path may hide in a word view, and how the shell expands it. */
export type PathPiece = Readonly<{ text: string; expansion: PieceExpansion }>;

/** Where a word view comes from: a word of a shell command, or a pattern a
 *  program's call expands as the shell expands one (its whole view may be
 *  globbed), or a token of a program's code (the shell globs none of it). */
export type WordOrigin = "globbed-word" | "code";

/** The characters that separate a path embedded in a longer text: whitespace,
 *  quotes, parens, commas, `;`, `=`, redirect and pipe characters. */
const EMBEDDED_SEPARATORS = /[\s'"`(),;=<>|&]+/;

/** Is a piece the separators leave punctuation, naming no path: empty, or
 *  slashes alone (`sed 's/a/"&"/'`, `a / b`, a `//` comment)? Only a WHOLE
 *  view of `/` names the root. */
const isPunctuation = (piece: string): boolean => /^\/*$/.test(piece);

/** The characters that end a word wherever the shell reads them unquoted. */
const SHELL_METACHARACTERS: ReadonlySet<string> = new Set([";", "&", "|", "(", ")", "<", ">"]);

/** The parts a raw word's unquoted metacharacters cut it into, or none when
 *  it holds none. The head tokenizer can leave one on a word (`(rm -rf /x*)`
 *  gives `/x*)`); to the shell each part is a word of its own. */
function wordsBetweenMetacharacters(word: string): readonly string[] {
  const parts: string[] = [];
  let quote: string | null = null;
  let start = 0;
  for (let index = 0; index < word.length; index++) {
    const char = word[index];
    if (char === "\\" && quote !== "'") index++;
    else if (quote === null && (char === '"' || char === "'")) quote = char;
    else if (char === quote) quote = null;
    else if (quote === null && SHELL_METACHARACTERS.has(char)) {
      parts.push(word.slice(start, index));
      start = index + 1;
    }
  }
  return start === 0 ? [] : [...parts, word.slice(start)].filter((part) => part !== "");
}

/** Where a path may hide inside one word view: the view itself, a
 *  `--flag=`/`VAR=`/`of=` value, a fused short option (`-o<path>`), a fused
 *  redirect target, and the pieces an inline program or quoted argument
 *  separates (`EMBEDDED_SEPARATORS`). A shell word's whole view, its fused
 *  redirect target and a `NAME=` value are `globbed` — the value of a name
 *  the guard may not follow is globbed wherever the name is read unquoted
 *  (`T=/tm[p]; rm -rf $T`); every other piece is `embedded`
 *  (`PieceExpansion`). When one text arises as both a globbed and an embedded
 *  piece, it stays globbed: the wider reach. */
function pathPieces(view: string, origin: WordOrigin): readonly PathPiece[] {
  const whole: PieceExpansion = origin === "globbed-word" ? "globbed" : "embedded";
  const pieces = new Map<string, PieceExpansion>();
  const add = (text: string, expansion: PieceExpansion): void => {
    if (text !== "" && pieces.get(text) !== "globbed") pieces.set(text, expansion);
  };
  add(view, whole);
  const equals = view.indexOf("=");
  if (equals !== -1) add(view.slice(equals + 1), ASSIGNMENT_WORD.test(view) ? whole : "embedded");
  if (/^-[A-Za-z]./.test(view) && !view.startsWith("--")) add(view.slice(2), "embedded");
  const fused = splitFusedRedirect(view);
  if (fused !== null) add(fused.rest.replace(/^(?:&>>?|[0-9]*(?:>>|>\||<>|>&|>|<))/, ""), whole);
  for (const piece of view.split(EMBEDDED_SEPARATORS)) if (!isPunctuation(piece)) add(piece, "embedded");
  return [...pieces].map(([text, expansion]) => ({ text, expansion }));
}

/** Every piece a spelled word may hide a path in: each part its unquoted
 *  metacharacters cut off, globbed, and the pieces of each view
 *  (`pathPieces`), as often as each arises; null when a view is unbounded or
 *  the `budget` is spent. A token of code (`origin: "code"`) is cut by no
 *  metacharacter and yields no globbed piece. */
export function everyWordPiece(spelled: string, origin: WordOrigin, budget: ReadingBudget): readonly PathPiece[] | null {
  const views = wordViews(spelled, budget);
  if (views === null) return null;
  const cut: PathPiece[] = [];
  for (const part of origin === "globbed-word" ? wordsBetweenMetacharacters(spelled) : []) {
    const partViews = wordViews(part, budget);
    if (partViews === null) return null;
    for (const text of partViews) cut.push({ text, expansion: "globbed" });
  }
  return [...cut, ...views.flatMap((view) => pathPieces(view, origin))];
}

/** Each piece of a word (`everyWordPiece`) once, where it first arises: the
 *  views of one word share most of their pieces, and a piece that repeats is
 *  judged as it was the first time. */
export function wordPieces(spelled: string, origin: WordOrigin, budget: ReadingBudget): readonly PathPiece[] | null {
  const pieces = everyWordPiece(spelled, origin, budget);
  return pieces && [...new Map(pieces.map((piece) => [`${piece.expansion}:${piece.text}`, piece])).values()];
}

/** The tokens of a program's code that may name a path: what its separators
 *  (`EMBEDDED_SEPARATORS`) leave, punctuation (`isPunctuation`) dropped, as
 *  between a word's separators. */
export const codeTokens = (code: string): readonly string[] =>
  code.split(EMBEDDED_SEPARATORS).filter((token) => !isPunctuation(token));

/**
 * A path with its empty and `.` segments dropped and each `..` folded into the
 * segment before it, as text: a/b, a//b, a/./b and a/x/../b all read a/b, so
 * a guarded path cannot hide behind a spelling. A `..` with nothing before it
 * stays, so a target climbing out of the working directory keeps its climb.
 */
export function lexicalPath(path: string): string {
  const kept: string[] = [];
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === ".." && kept.length > 0 && kept[kept.length - 1] !== "..") kept.pop();
    else kept.push(part);
  }
  return `${path.startsWith("/") ? "/" : ""}${kept.join("/")}`;
}
