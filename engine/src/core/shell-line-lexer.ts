/**
 * The ONE walk that knows where in a command text bash is: which quote, which
 * `$(…)`, `${…}` or `((…))`, and whether a word is in progress. Every question
 * whose answer needs that is answered here, once:
 *
 *  - where a COMMENT starts and ends, where a here-document's body is, and which
 *    pipe-chain of its line opened it (`readShellText`);
 *  - where a span closes (`closingParen`, `closingBrace`,
 *    `closingDoubleQuote`, `closingBacktick`).
 *
 * A comment is removed ONCE, where a whole command text enters the grammar
 * (`readShellText`). The result is a `ReadText`, and only text derived from one
 * may be cut into segments: a piece cut from a line has lost what decides
 * whether a `#` in it opens a comment (` # } > f`, cut out of
 * `${x:-a; # } > f`), so no scan below the entry looks for one, and the type
 * keeps unread text out. The closers do read comments, inside the span they
 * are asked about.
 *
 * A COMMENT WRONGLY SEEN HIDES COMMANDS, so one is erased only where the walk
 * is certain: every construct open around it is plain command text (`isPlain`).
 * Inside a condition, an array, a `case`, a pattern, an expansion or anything
 * ambiguous, only the characters of it that quote are blanked, and whatever
 * bash may run of it stays visible.
 *
 * The rules, each measured against bash 5.3
 * (tests/core/shell-line-lexer.differential.test.ts):
 *
 *  - `#` opens a comment only where a word would start: at the text's start,
 *    or after an unquoted space, tab, newline or `;` `&` `|` `(` `)` `<` `>`.
 *    No other blank counts (`\r`, `\v` and a no-break space are word text), a
 *    backslash-newline is nothing at all, and the `)` of `$(…)`, `<(…)` or
 *    `a=(…)` ends no word (`$(x)#y`).
 *  - A comment runs to the newline, whatever it holds: a quote, a `)`, a
 *    backslash before the newline.
 *  - Bash reads `${…}`, `$((…))`, `((…))`, `$[…]`, an extended glob, a regex
 *    group of `[[ … =~ … ]]` and the subscript of an assignment (`a[k #]=1`)
 *    to their close without looking for comments, so a `#` there is text. A
 *    `$(…)` inside one is command text again.
 *  - `$((` is arithmetic when its matching close is `))` and the parentheses
 *    between pair up as bash counts them (`pairsUp`); else it is a `$(` that
 *    starts with a subshell. `((` as a command needs the `))` only.
 *  - Single quotes keep no `$(…)` in arithmetic from running
 *    (`(( '$(cmd)' ))`). No reader below follows that, so the text is
 *    `unclosed`.
 *  - `!(` where a command may start is a negated subshell, or, with extended globs on,
 *    a pattern: the text does not say, so the walk is not certain in it.
 *  - The word after `=~` runs on over a `|` and a `(…)` (`[[ a =~ x|( #) ]]`).
 *  - A reserved word is one only where a command starts, not after an
 *    assignment or a redirect (`x=1 [[` runs a command named `[[`), and no word
 *    of a `case` pattern but a first `esac` is.
 *  - An operator inside `a=(…)` is a syntax error, after which bash drops the
 *    line and runs the next one. The walk does not follow it there: the text is
 *    `unclosed`, and a guard refuses it.
 *  - A backslash-newline outside single quotes is nothing at all, between two
 *    words and inside one alike. `readShellText` removes each before anything
 *    else reads the text, so no word reader meets one at the head of a command
 *    (`true && \` + newline + `cmd` runs `cmd`). One between
 *    backticks goes when their body is read (core/shell-substitution): there it
 *    joins lines even in single quotes and in a comment.
 *  - `$'…'` is ANSI-C quoted only where the `$` is itself unquoted, unescaped
 *    and not the second of `$$`. `$"…"` is a double quote. Inside a span
 *    (`"…"`, `${…}`) the second `$` of `$$` does open a `$(` or `${`: bash
 *    finds the span's end that way.
 *
 * A `((`, a `$((` and a here-document's delimiter are decided by a walk of their
 * own, one inside another where they nest. All walks of one reading share one
 * allowance (`Work`): text that nests past `MAX_NESTING`, or costs more than
 * `STEPS_PER_CHARACTER` a character, is `unclosed` and read no further.
 *
 * Pure module: no I/O, no clock, no randomness.
 */

import { decodeAnsiC, findAnsiCClose } from "./shell-ansi-c";

declare const READ: unique symbol;

/**
 * Shell text whose comments are gone and whose continued lines are joined: a
 * whole text `readShellText` read, or one derived from such a text
 * (`rewriteRead`). A `#` in it is text.
 */
export type ReadText = string & { readonly [READ]: true };

const asRead = (text: string): ReadText => text as ReadText;

/** `text` cut or rebuilt by `rewrite`, which may drop text and put stand-ins in
 *  its place but adds no comment and no continued line. */
export const rewriteRead = (text: ReadText, rewrite: (text: string) => string): ReadText => asRead(rewrite(text));

/** One `<<`/`<<-` operator: from its first `<` through its delimiter word. */
type HeredocOperator = Readonly<{
  start: number;
  end: number;
  /** `<<-`: leading tabs are stripped from body and terminator lines. */
  minus: boolean;
  /** The delimiter with its quotes removed, and whether any of it was quoted
   *  (the body is then literal). Null when the operator has no word: a syntax
   *  error to bash. */
  word: Readonly<{ delimiter: string; quoted: boolean }> | null;
}>;

/** A here-document: its operator and the span of its body (without the terminator line). */
export type Heredoc = HeredocOperator & Readonly<{ body: Readonly<{ start: number; end: number }> }>;

/**
 * The here-documents one command line opens. The line is `[start, end)`: `end`
 * is the newline bash reads the bodies after, which a quote, a `$(…)` or a
 * backslash-newline on the line may put well past the first one. `next` is
 * where command text resumes. `groups` are the line's pipe-chains, cut where
 * `;`, `&`, `&&` or `||` separates commands outside every compound the line
 * opens: a here-document inside `{ …; } | sh` belongs to the whole chain.
 */
export type HeredocLine = Readonly<{
  start: number;
  end: number;
  next: number;
  heredocs: readonly Heredoc[];
  groups: readonly TextSpan[];
}>;

/** A stretch `[start, end)` of a text. */
export type TextSpan = Readonly<{ start: number; end: number }>;

/** A command text as bash reads it. */
export type ShellText = Readonly<{
  /** The text with its continued lines joined and its comments blanked. */
  text: ReadText;
  /** The here-documents `text` itself opens, by offsets in it; those inside a substitution are read with its body. */
  heredocLines: readonly HeredocLine[];
  /** Bash may not parse the text as this walk did: a substitution or expansion
   *  or condition never closes, or closes on a here-document bash versions read
   *  differently; an array holds an operator; arithmetic quotes a
   *  substitution; a `$((` ends in two places; or the text nests too deep. A
   *  quote that never closes is not one: it is one quoted region to the end,
   *  for every reader alike. */
  unclosed: boolean;
}>;

/**
 * Where the next word stands:
 *  - `command` — it may be a command or a reserved word;
 *  - `assigned` — it may be a command, but follows an assignment or a redirect;
 *  - `argument`;
 *  - `name`, `named` — it names a function or coprocess, or follows that name
 *    (and may open its body);
 *  - `case-word`, `case-in`, `pattern`, `in-pattern` — the word of a `case`, its
 *    `in`, the first word of a pattern (or `esac`), or the rest of one.
 */
type Position = "command" | "assigned" | "argument" | "name" | "named" | "case-word" | "case-in" | "pattern" | "in-pattern";

/** What command text the walk is in: the whole text's, `$(…)` or `<(…)`,
 *  `${ …; }`, a subshell, or `a=(…)`. */
type CommandShape = "line" | "substitution" | "braces" | "subshell" | "array";

/** The character that closes each shape (null: the text's end does). */
const CLOSER: Readonly<Record<CommandShape, ")" | "}" | null>> =
  Object.freeze({ line: null, substitution: ")", braces: "}", subshell: ")", array: ")" });

type CommandFrame = {
  readonly kind: "command";
  readonly shape: CommandShape;
  /** Inside a substitution, whose here-documents belong to its own body. */
  readonly nested: boolean;
  /** Bash may read this stretch otherwise: a `!(` or `((` that may be another
   *  construct, a `(` where no subshell can start, a `${ …; }` an older bash rejects. */
  readonly uncertain: boolean;
  /** Here-documents opened and not yet read; a subshell shares its line's. */
  readonly pending: HeredocOperator[];
  /** Inside `[[ … ]]`. */
  condition: boolean;
  position: Position;
  /** Where the word in progress starts. */
  wordFrom: number | null;
  previousWord: string;
  /** The next word is a redirect's operand. */
  redirected: boolean;
  /** Open `case`s: their patterns end in a `)` that closes nothing. */
  cases: number;
  /** Open `{ …; }` groups: their `}` does not close a `${ …; }` around them. */
  groups: number;
  /** Open `if`s and loops. */
  blocks: number;
};

/** Text bash reads to its matching close: `open` nests (null when it does not). */
type PairFrame = {
  readonly kind: "pair";
  readonly open: string | null;
  readonly close: string;
  depth: number;
};

type Frame = CommandFrame | PairFrame | Readonly<{ kind: "double" }>;

/** How deep a text may nest before it is nobody's command. */
const MAX_NESTING = 200;
/** What the walks of one reading may cost: enough for a command's own nested
 *  arithmetic, each level of which is walked a few times. */
const STEPS_PER_CHARACTER = 64;

/** The allowance the walks of one reading share. */
type Work = { steps: number; readonly limit: number; walks: number; exhausted: boolean };

const newWork = (text: string): Work =>
  ({ steps: 0, limit: STEPS_PER_CHARACTER * (text.length + 1), walks: 0, exhausted: false });

/** One walk in progress, local to `walkFrom`. */
type Walk = {
  readonly text: string;
  readonly stack: Frame[];
  readonly work: Work;
  readonly comments: Readonly<{ start: number; end: number; certain: boolean }>[];
  readonly heredocLines: HeredocLine[];
  /** Where each backslash-newline that joins two lines of command text starts. */
  readonly continuations: number[];
  /** Whether the `((` at an index is arithmetic, decided once per index. */
  readonly arithmetic: Map<number, boolean>;
  /** Over a whole command text, whose `unclosed` is read; else in search of one close. */
  readonly whole: boolean;
  lineStart: number;
  /** The operators that cut the current line's pipe-chains, and the fewest
   *  compounds open at an operator of it so far: one deeper cuts nothing. */
  cuts: TextSpan[];
  lineDepth: number;
  unclosed: boolean;
};

const DOUBLE: Frame = Object.freeze({ kind: "double" });

const pair = (open: string | null, close: string, depth = 1): PairFrame => ({ kind: "pair", open, close, depth });

type FrameContext = Pick<CommandFrame, "nested" | "uncertain" | "pending" | "condition" | "position">;

const commandFrame = (shape: CommandShape, context: FrameContext): CommandFrame =>
  ({ kind: "command", shape, ...context, wordFrom: null, previousWord: "", redirected: false, cases: 0, groups: 0, blocks: 0 });

const wholeLine = (): CommandFrame =>
  commandFrame("line", { nested: false, uncertain: false, pending: [], condition: false, position: "command" });

/** `$(…)`, `<(…)` or `>(…)`; `uncertain` where the `(` after it may make it arithmetic. */
const substitution = (uncertain = false): CommandFrame =>
  commandFrame("substitution", { nested: true, uncertain, pending: [], condition: false, position: "command" });

const braces = (): CommandFrame =>
  commandFrame("braces", { nested: true, uncertain: true, pending: [], condition: false, position: "command" });

const subshell = ({ nested, pending, condition }: CommandFrame, uncertain: boolean): CommandFrame =>
  commandFrame("subshell", { nested, uncertain, pending, condition, position: "command" });

const arrayOf = ({ nested, pending }: CommandFrame): CommandFrame =>
  commandFrame("array", { nested, uncertain: false, pending, condition: false, position: "argument" });

/** Is this stretch command text and nothing else, so that a `#` at the start of
 *  a word opens a comment whatever else the walk has wrong? */
function isPlain(frame: Frame): boolean {
  switch (frame.kind) {
    case "double":
      return true;
    case "pair":
      return false;
    case "command":
      return frame.shape !== "array" && !frame.uncertain && !frame.condition && frame.cases === 0;
    default:
      return assertNever(frame);
  }
}

/** Reserved words the next word is still read as a command or a reserved word after. */
const COMMAND_FOLLOWS: ReadonlySet<string> =
  new Set(["if", "then", "elif", "else", "while", "until", "do", "!", "{", "time", "-p", "--", "fi", "done", "esac"]);
const OPENS_BLOCK: ReadonlySet<string> = new Set(["if", "while", "until", "for", "select"]);
const CLOSES_BLOCK: ReadonlySet<string> = new Set(["fi", "done"]);
/** Where a `(` may start a subshell. */
const SUBSHELL_AT: ReadonlySet<Position> = new Set<Position>(["command", "named"]);
/** Where a reserved word may open a compound. */
const RESERVED_AT: ReadonlySet<Position> = new Set<Position>(["command", "name", "named"]);
/** Words that end at a `(` fused to them; `(` after any other word is part of it. */
const ENDS_AT_PAREN: ReadonlySet<string> = new Set([...COMMAND_FOLLOWS, "for"]);
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*(?:\[[^]*\])?\+?=/;
const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** A word a redirect directly after it takes as its descriptor. */
const DESCRIPTOR = /^(?:[0-9]+|\{[A-Za-z_][A-Za-z0-9_]*\})$/;

const isBlank = (char: string | undefined): boolean => char === " " || char === "\t";

// ── The walk ────────────────────────────────────────────────────────────────

/** Walk from `start` inside `first` until it closes: the index of its last
 *  character, or -1 when the text or the allowance ends first. */
function walkFrom(walk: Walk, start: number, first: Frame): number {
  const { text, stack, work } = walk;
  stack.push(first);
  let i = start;
  while (i < text.length) {
    const frame = stack.at(-1);
    if (frame === undefined) return i - 1;
    work.steps++;
    if (work.steps > work.limit || stack.length > MAX_NESTING) work.exhausted = true;
    if (work.exhausted) return -1;
    i = step(walk, frame, i);
  }
  return stack.length === 0 ? i - 1 : -1;
}

const newWalk = (text: string, work: Work = newWork(text), whole = false): Walk => ({
  text, work, whole, stack: [], comments: [], heredocLines: [], continuations: [], arithmetic: new Map(),
  lineStart: 0, cuts: [], lineDepth: 0, unclosed: false,
});

/** Where the span `first` opened just before `start` closes, by a walk of its
 *  own on `walk`'s allowance and with what it knows of the text. */
function closeWithin({ text, work, arithmetic }: Walk, start: number, first: Frame, comments: Walk["comments"] = []): number {
  work.walks++;
  if (work.walks > MAX_NESTING) work.exhausted = true;
  const close = walkFrom({ ...newWalk(text, work), arithmetic, comments }, start, first);
  work.walks--;
  return close;
}

/** Read one unit at `i` in `frame`; the index after it. */
function step(walk: Walk, frame: Frame, i: number): number {
  switch (frame.kind) {
    case "command":
      return commandStep(walk, frame, i);
    case "pair":
      return pairStep(walk, frame, i);
    case "double":
      if (walk.text[i] === "\\") return escape(walk, i);
      if (walk.text[i] !== '"') return expansion(walk, i) ?? i + 1;
      walk.stack.pop();
      return i + 1;
    default:
      return assertNever(frame);
  }
}

/** Past the escape at `i`, noting one that joins two lines. */
function escape(walk: Walk, i: number): number {
  if (walk.text[i + 1] === "\n") walk.continuations.push(i);
  return i + 2;
}

const assertNever = (value: never): never => {
  throw new Error(`unreachable: ${JSON.stringify(value)}`);
};

function pairStep(walk: Walk, frame: PairFrame, i: number): number {
  const char = walk.text[i];
  if (char === frame.close) {
    frame.depth--;
    if (frame.depth === 0) walk.stack.pop();
    return i + 1;
  }
  if (char === frame.open) {
    frame.depth++;
    return i + 1;
  }
  const next = quotedOrExpansion(walk, i) ?? i + 1;
  if (char === "'" && frame.open === "(" && LIVE_IN_ARITHMETIC.test(walk.text.slice(i, next))) walk.unclosed = true;
  return next;
}

/** What bash expands in arithmetic although single quotes stand around it. */
const LIVE_IN_ARITHMETIC = /\$[({]|`/;

/** Past a quote that ends at `close`, or to the end of a text it never closes in. */
const pastQuote = (text: string, close: number): number => (close === -1 ? text.length : close + 1);

/** An escape, a quote or an expansion opening at `i`, outside double quotes:
 *  the index its reading goes on at, or null when none opens there. */
function quotedOrExpansion(walk: Walk, i: number): number | null {
  const { text } = walk;
  const char = text[i];
  if (char === "\\") return escape(walk, i);
  if (char === "'") return pastQuote(text, text.indexOf("'", i + 1));
  if (char === "$" && text[i + 1] === "'") return pastQuote(text, findAnsiCClose(text, i + 2));
  if (char === '"') {
    walk.stack.push(DOUBLE);
    return i + 1;
  }
  return expansion(walk, i);
}

/** A backtick, `$$`, `$(…)`, `$((…))`, `${…}` or `$[…]` opening at `i`, live
 *  inside double quotes too, as `quotedOrExpansion` answers. */
function expansion(walk: Walk, i: number): number | null {
  const { text } = walk;
  if (text[i] === "`") {
    const close = closingBacktick(text, i + 1);
    if (close === -1) walk.unclosed = true;
    return pastQuote(text, close);
  }
  if (text[i] !== "$") return null;
  const next = text[i + 1];
  // The pid. Inside a span bash is still looking for the end of, the second `$` opens one all the same.
  if (next === "$") return walk.stack.at(-1)?.kind === "command" ? i + 2 : null;
  const fused = walk.whole && next === "(" && text[i + 2] === "(";
  const opened = fused ? fusedFrame(walk, i + 2) : expansionFrame(next, text[i + 2]);
  if (opened === null) return null;
  walk.stack.push(opened);
  return i + 2;
}

/**
 * The frame of the `$((` whose second `(` is at `i`: arithmetic, or a
 * substitution that starts with a subshell. Bash finds its end by matching
 * parentheses and, when it expands it, may read it again as commands. A
 * comment with a `)` in it ends the two in different places, and the text is
 * `unclosed`. Arithmetic without a comment is not: there the two differ only
 * where the second takes a `<<` for a here-document.
 */
function fusedFrame(walk: Walk, i: number): Frame {
  const close = closeWithin(walk, i, pair("(", ")"));
  const arithmetic = readsAsArithmetic(walk, i - 2, close);
  const comments: Walk["comments"] = [];
  const differ = closeWithin(walk, i, substitution(), comments) !== close;
  if (differ && (!arithmetic || comments.length > 0)) walk.unclosed = true;
  return arithmetic ? pair("(", ")") : substitution(true);
}

/** `isArithmeticExpansion`, on `walk`'s allowance. */
function readsAsArithmetic(walk: Walk, opener: number, close: number): boolean {
  if (walk.text[opener + 2] !== "(" || close === -1) return false;
  if (closeWithin(walk, opener + 3, pair("(", ")")) !== close - 1) return false;
  walk.work.steps += close - opener;
  return pairsUp(walk.text.slice(opener + 3, close - 1));
}

/** Do the parentheses of an arithmetic expression pair up as bash counts them
 *  before it evaluates one: past escapes and quotes, and blind to every
 *  expansion and comment? When they do not, it runs the text as commands. */
function pairsUp(expression: string): boolean {
  let depth = 0;
  for (let i = 0; i < expression.length && depth >= 0;) {
    const char = expression[i];
    if (char === "(") depth++;
    if (char === ")") depth--;
    if (char === "\\") i += 2;
    else if (char === "'") i = pastQuote(expression, expression.indexOf("'", i + 1));
    else if (char === '"') i = pastQuote(expression, closingDoubleQuote(expression, i + 1));
    else i++;
  }
  return depth === 0;
}

/** What `$` followed by `opener` and then `inner` opens, or null. `$((` is
 *  read to its matching parentheses (`fusedFrame` checks that reading over the
 *  whole text); `${ cmd; }` and `${|cmd; }` run their text as commands (bash 5.3). */
function expansionFrame(opener: string | undefined, inner: string | undefined): Frame | null {
  if (opener === "(") return inner === "(" ? pair("(", ")") : substitution();
  if (opener === "[") return pair("[", "]");
  return opener === "{" ? braceFrame(inner) : null;
}

/** Does a `${` followed by `inner` run its text as commands (`${ cmd; }`, `${|cmd; }`, bash 5.3)? */
export const runsCommands = (inner: string | undefined): boolean => isBlank(inner) || inner === "\n" || inner === "|";

const braceFrame = (inner: string | undefined): Frame => (runsCommands(inner) ? braces() : pair(null, "}"));

// ── Command text ────────────────────────────────────────────────────────────

function commandStep(walk: Walk, frame: CommandFrame, i: number): number {
  const { text } = walk;
  const char = text[i];
  const next = text[i + 1];
  if (char === "\n") return newline(walk, frame, i);
  if (isBlank(char)) {
    endWord(walk, frame, i);
    return i + 1;
  }
  if (char === "#" && frame.wordFrom === null) return comment(walk, i);
  if (char === "\\" && next === "\n") return escape(walk, i);
  if (char === "}" && frame.wordFrom === null && frame.position === "command" && (frame.groups > 0 || frame.shape === "braces")) {
    return closeBrace(walk, frame, i);
  }
  if (frame.shape === "array" && breaksArray(walk, i)) walk.unclosed = true;
  if (inRegex(frame) && (char === "|" || char === "(")) return regexUnit(walk, frame, i);
  if ((char === "<" || char === ">") && next !== "(") return redirect(walk, frame, i);
  if (char === "&" && next === ">") {
    endWord(walk, frame, i);
    frame.redirected = true;
    return i + (text[i + 2] === ">" ? 3 : 2);
  }
  if (char === ";" || char === "&" || char === "|") return operator(walk, frame, i);
  if (char === "(") return openParen(walk, frame, i);
  if (char === ")") return closeParen(walk, frame, i);
  return wordUnit(walk, frame, i);
}

/** The `}` at `i`, where a command may start: it ends a group, or the `${ …; }`
 *  around it. */
function closeBrace(walk: Walk, frame: CommandFrame, i: number): number {
  if (frame.groups === 0) {
    walk.stack.pop();
    return i + 1;
  }
  frame.groups--;
  return wordUnit(walk, frame, i);
}

/** Is the word at hand the operand of `=~`? */
const inRegex = (frame: CommandFrame): boolean => frame.condition && frame.previousWord === "=~";

/** A `|` or a `(…)` of a regex, which are word text there. */
function regexUnit(walk: Walk, frame: CommandFrame, i: number): number {
  frame.wordFrom ??= i;
  if (walk.text[i] === "(") walk.stack.push(pair("(", ")"));
  return i + 1;
}

/** The control operator at `i`: it ends a command, or, in a `case` pattern, a word of it. */
function operator(walk: Walk, frame: CommandFrame, i: number): number {
  const two = walk.text.slice(i, i + 2);
  endWord(walk, frame, i);
  if (frame.position === "in-pattern" && two[0] === "|") return i + 1;
  startCommand(frame);
  if (frame.cases > 0 && (two === ";;" || two === ";&")) {
    frame.position = "pattern";
    const end = i + (two === ";;" && walk.text[i + 2] === "&" ? 3 : 2);
    cutLine(walk, frame, { start: i, end });
    return end;
  }
  const end = i + (two === "&&" || two === "||" || two === "|&" ? 2 : 1);
  cutLine(walk, frame, two[0] === "|" && two !== "||" ? null : { start: i, end });
  return end;
}

/** Note that `at` (null: a pipe, which links) ends a pipe-chain of the current
 *  line, unless it stands deeper in compounds than an operator before it. */
function cutLine(walk: Walk, frame: CommandFrame, at: TextSpan | null): void {
  if (frame.nested) return;
  const depth = compoundDepth(walk);
  if (depth <= walk.lineDepth && at !== null) walk.cuts.push(at);
  walk.lineDepth = Math.min(walk.lineDepth, depth);
}

/** How many compounds are open around command text no substitution holds. */
const compoundDepth = ({ stack }: Walk): number =>
  stack.reduce((depth, frame) =>
    (frame.kind === "command" ? depth + 1 + frame.groups + frame.cases + frame.blocks + Number(frame.condition) : depth + 1), 0);

/** Is the character at `i` an operator that bash accepts nowhere in `a=(…)`?
 *  A group there is a pattern only with extended globs on, which the text need
 *  not say. */
function breaksArray({ text }: Walk, i: number): boolean {
  const char = text.charAt(i);
  if (char === "<" || char === ">") return text[i + 1] !== "(";
  return char === "(" || char === ";" || char === "&" || char === "|";
}

function comment(walk: Walk, start: number): number {
  const newlineAt = walk.text.indexOf("\n", start);
  const end = newlineAt === -1 ? walk.text.length : newlineAt;
  walk.comments.push({ start, end, certain: walk.stack.every(isPlain) });
  return end;
}

/** The next word may be a command (inside `[[ … ]]` none is). */
function startCommand(frame: CommandFrame): void {
  frame.redirected = false;
  if (!frame.condition) frame.position = "command";
}

/** End the word in progress before `end` and place the word after it. */
function endWord({ text }: Walk, frame: CommandFrame, end: number): void {
  if (frame.wordFrom === null) return;
  const word = text.slice(frame.wordFrom, end);
  frame.wordFrom = null;
  if (frame.redirected) {
    frame.redirected = false;
    if (frame.position === "command") frame.position = "assigned";
    return;
  }
  frame.previousWord = word;
  if (frame.condition) {
    frame.condition = word !== "]]";
    if (!frame.condition) startCommand(frame);
    return;
  }
  if (RESERVED_AT.has(frame.position)) countCompound(frame, word);
  if (word === "esac" && (frame.position === "command" || frame.position === "pattern") && frame.cases > 0) frame.cases--;
  frame.position = positionAfter(frame.position, word);
}

/** Open or close the compound that `word` does where a command may start. */
function countCompound(frame: CommandFrame, word: string): void {
  if (word === "[[") frame.condition = true;
  if (word === "{") frame.groups++;
  if (word === "case") frame.cases++;
  if (OPENS_BLOCK.has(word)) frame.blocks++;
  if (CLOSES_BLOCK.has(word) && frame.blocks > 0) frame.blocks--;
}

/** Where the word after `word`, itself at `position`, stands. */
function positionAfter(position: Position, word: string): Position {
  switch (position) {
    case "command":
    case "name":
    case "named":
      if (word === "case") return "case-word";
      if (COMMAND_FOLLOWS.has(word)) return "command";
      if (position !== "command") return position === "name" ? "named" : "argument";
      if (word === "function" || word === "coproc") return "name";
      return ASSIGNMENT.test(word) ? "assigned" : "argument";
    case "assigned":
      return ASSIGNMENT.test(word) ? "assigned" : "argument";
    case "case-word":
      return "case-in";
    case "case-in":
      return word === "in" ? "pattern" : "argument";
    case "pattern":
      return word === "esac" ? "argument" : "in-pattern";
    case "in-pattern":
    case "argument":
      return position;
    default:
      return assertNever(position);
  }
}

/** The character at `i` as part of a word. */
function wordUnit(walk: Walk, frame: CommandFrame, i: number): number {
  const { text } = walk;
  const char = text[i];
  const subscript = char === "[" && opensSubscript(walk, frame, i);
  frame.wordFrom ??= i;
  if (subscript) {
    walk.stack.push(pair("[", "]"));
    return i + 1;
  }
  if (char === "<" || char === ">") {
    walk.stack.push(substitution());
    return i + 2;
  }
  return quotedOrExpansion(walk, i) ?? i + 1;
}

/** Does the `[` at `i` open an assignment's subscript: `a[…]` where a command
 *  or assignment may stand, or `[…]=` inside `a=(…)`? */
function opensSubscript({ text }: Walk, frame: CommandFrame, i: number): boolean {
  if (frame.wordFrom === null) return frame.shape === "array";
  const mayAssign = frame.position === "command" || frame.position === "assigned";
  return mayAssign && !frame.condition && !frame.redirected && NAME.test(text.slice(frame.wordFrom, i));
}

/** The redirect operator at `i`: past it, and past a here-document's delimiter word. */
function redirect(walk: Walk, frame: CommandFrame, i: number): number {
  const { text } = walk;
  if (frame.wordFrom !== null && DESCRIPTOR.test(text.slice(frame.wordFrom, i))) frame.wordFrom = null;
  endWord(walk, frame, i);
  if (text.startsWith("<<", i) && text[i + 2] !== "<") {
    const opened = heredocOperator(walk, i);
    frame.pending.push(opened);
    return opened.end;
  }
  frame.redirected = true;
  if (text.startsWith("<<<", i)) return i + 3;
  const fused = text[i] === ">" ? [">", "&", "|"] : ["&", ">"];
  return i + (fused.includes(text[i + 1] ?? "") ? 2 : 1);
}

function openParen(walk: Walk, frame: CommandFrame, i: number): number {
  const word = frame.wordFrom === null ? "" : walk.text.slice(frame.wordFrom, i);
  if (word === "in" || (frame.position === "command" && ENDS_AT_PAREN.has(word))) endWord(walk, frame, i);
  if (frame.wordFrom !== null) return parenInWord(walk, frame, word, i);
  if (frame.position === "pattern") {
    frame.position = "in-pattern";
    return i + 1;
  }
  if (!frame.condition && isArithmetic(walk, i)) {
    startCommand(frame);
    walk.stack.push(pair("(", ")", 2));
    return i + 2;
  }
  const uncertain = word === "!" || walk.text[i + 1] === "(" || !SUBSHELL_AT.has(frame.position);
  walk.stack.push(subshell(frame, uncertain));
  return i + 1;
}

/** A `(` fused to the word before it: `f()`, `a=(…)`, or a pattern's group. */
function parenInWord(walk: Walk, frame: CommandFrame, word: string, i: number): number {
  let close = i + 1;
  while (isBlank(walk.text[close])) close++;
  if (walk.text[close] === ")") {
    frame.wordFrom = null;
    startCommand(frame);
    return close + 1;
  }
  walk.stack.push(word.endsWith("=") ? arrayOf(frame) : pair("(", ")"));
  return i + 1;
}

/** Is `text` from its start the arithmetic command `((…))`, not two subshells (`((a); b)`)? */
export const startsArithmeticCommand = (text: string): boolean => text.startsWith("(") && isArithmetic(newWalk(text), 0);

/** Is the `((` at `i` an arithmetic command: does its matching close end in
 *  `))`? Otherwise bash reads two subshells. */
function isArithmetic(walk: Walk, i: number): boolean {
  const { text, arithmetic } = walk;
  if (text[i + 1] !== "(") return false;
  const known = arithmetic.get(i);
  if (known !== undefined) return known;
  const close = closeWithin(walk, i + 2, pair("(", ")"));
  const answer = close !== -1 && text[close + 1] === ")";
  arithmetic.set(i, answer);
  return answer;
}

function closeParen(walk: Walk, frame: CommandFrame, i: number): number {
  endWord(walk, frame, i);
  if (CLOSER[frame.shape] !== ")" || frame.cases > 0) {
    startCommand(frame);
    return i + 1;
  }
  walk.stack.pop();
  const parent = walk.stack.at(-1);
  if (frame.shape === "subshell") {
    if (parent?.kind === "command") startCommand(parent);
  } else if (frame.shape === "substitution" && frame.pending.length > 0) {
    // `$(cat <<EOF)`: bash 5.3 reads the body after the outer line, an older one has none.
    walk.unclosed = true;
  }
  return i + 1;
}

// ── Here-documents ──────────────────────────────────────────────────────────

/** The newline at `i`: the bodies of the here-documents its line opened follow it. */
function newline(walk: Walk, frame: CommandFrame, i: number): number {
  endWord(walk, frame, i);
  if (frame.position !== "case-in" && frame.position !== "pattern") startCommand(frame);
  const next = frame.pending.length === 0 ? i + 1 : readBodies(walk, frame, i);
  if (!frame.nested) {
    walk.lineStart = next;
    walk.cuts = [];
    walk.lineDepth = compoundDepth(walk);
  }
  return next;
}

/** The pipe-chains of the line from `walk.lineStart` to `end`. */
function lineGroups({ lineStart, cuts }: Walk, end: number): readonly TextSpan[] {
  const starts = [lineStart, ...cuts.map((cut) => cut.end)];
  return starts.map((start, k) => ({ start, end: cuts[k]?.start ?? end }));
}

/** Read the bodies of `frame`'s pending here-documents, in order, from after
 *  the line's end at `end`; where command text resumes. */
function readBodies(walk: Walk, frame: CommandFrame, end: number): number {
  const { text } = walk;
  let next = Math.min(end + 1, text.length);
  const heredocs = frame.pending.splice(0).map((operator): Heredoc => {
    const start = next;
    const terminator = findTerminator(text, start, operator, frame.nested);
    next = terminator.next;
    return { ...operator, body: { start, end: terminator.at } };
  });
  if (!frame.nested) walk.heredocLines.push({ start: walk.lineStart, end, next, heredocs, groups: lineGroups(walk, end) });
  return next;
}

/**
 * The line that ends a here-document's body from `from`: where it starts and
 * where text resumes after it (both the text's end when none does). Under an
 * unquoted delimiter a backslash-newline joins two lines. Inside a `$(…)` the
 * delimiter may be followed by the `)` that closes it.
 */
function findTerminator(
  text: string,
  from: number,
  { word, minus }: HeredocOperator,
  nested: boolean,
): Readonly<{ at: number; next: number }> {
  let lineStart = from;
  while (word !== null && lineStart < text.length) {
    const { line, end } = bodyLine(text, lineStart, word.quoted);
    const shown = minus ? line.replace(/^\t+/, "") : line;
    if (shown === word.delimiter) return { at: lineStart, next: Math.min(end + 1, text.length) };
    if (nested && shown.startsWith(`${word.delimiter})`)) {
      return { at: lineStart, next: end - shown.length + word.delimiter.length };
    }
    lineStart = end + 1;
  }
  return { at: text.length, next: text.length };
}

/** The body line at `start` as bash compares it with the delimiter, and the index it ends at. */
function bodyLine(text: string, start: number, quoted: boolean): Readonly<{ line: string; end: number }> {
  let line = "";
  let from = start;
  for (;;) {
    const newlineAt = text.indexOf("\n", from);
    const end = newlineAt === -1 ? text.length : newlineAt;
    const piece = text.slice(from, end);
    const backslashes = piece.length - piece.replace(/\\+$/, "").length;
    if (quoted || newlineAt === -1 || backslashes % 2 === 0) return { line: line + piece, end };
    line += piece.slice(0, -1);
    from = end + 1;
  }
}

const DELIMITER_END = /[ \t\n;&|()<>]/;
/** The characters a backslash escapes inside double quotes. */
const DOUBLE_QUOTE_ESCAPE = /\\([$`"\\])/g;

/** One piece of a delimiter word: its text, the index after it, and whether it is quoted. */
type DelimiterPiece = Readonly<{ text: string; end: number; quoted: boolean }>;

/** The here-document operator at `start` and its delimiter word. */
function heredocOperator(walk: Walk, start: number): HeredocOperator {
  const { text } = walk;
  const minus = text[start + 2] === "-";
  const operatorEnd = start + (minus ? 3 : 2);
  let i = operatorEnd;
  while (isBlank(text[i]) || text.startsWith("\\\n", i)) i += isBlank(text[i]) ? 1 : 2;
  const wordStart = i;
  let delimiter = "";
  let quoted = false;
  while (i < text.length && !DELIMITER_END.test(text.charAt(i))) {
    const piece = delimiterPiece(walk, i);
    if (piece === null) return { start, end: operatorEnd, minus, word: null };
    delimiter += piece.text;
    quoted ||= piece.quoted;
    i = piece.end;
  }
  if (i === wordStart) return { start, end: operatorEnd, minus, word: null };
  return { start, end: i, minus, word: { delimiter, quoted } };
}

/** The delimiter piece at `i`: a quoted span or an escape with its quoting
 *  removed, an expansion as written (bash expands none here), or one
 *  character. Null when a span never closes. */
function delimiterPiece(walk: Walk, i: number): DelimiterPiece | null {
  const { text } = walk;
  const char = text.charAt(i);
  const next = text[i + 1];
  if (char === "\\") {
    return next === "\n" ? { text: "", end: i + 2, quoted: false } : { text: next ?? "", end: i + 2, quoted: true };
  }
  const span = (close: number, start: number, value: (inner: string) => string, quoted: boolean): DelimiterPiece | null =>
    close === -1 ? null : { text: value(text.slice(start, close)), end: close + 1, quoted };
  if (char === "'") return span(text.indexOf("'", i + 1), i + 1, (inner) => inner, true);
  if (char === "$" && next === "'") return span(findAnsiCClose(text, i + 2), i + 2, decodeAnsiC, true);
  if (char === '"' || (char === "$" && next === '"')) {
    const start = char === "$" ? i + 2 : i + 1;
    return span(closeWithin(walk, start, DOUBLE), start, (inner) => inner.replace(DOUBLE_QUOTE_ESCAPE, "$1"), true);
  }
  const opener = char === "`" ? char : text.slice(i, i + 2);
  if (opener === "`") return span(closingBacktick(text, i + 1), i, (inner) => `${inner}\``, false);
  if (opener === "$(") return span(closeWithin(walk, i + 2, parenFrame(text, i + 2)), i, (inner) => `${inner})`, false);
  if (opener === "${") return span(closeWithin(walk, i + 2, braceFrame(text[i + 2])), i, (inner) => `${inner}}`, false);
  return { text: char, end: i + 1, quoted: false };
}

// ── What the walk answers ───────────────────────────────────────────────────

/** What the `$(`, `<(` or `>(` opened just before `start` holds. */
const parenFrame = (text: string, start: number): Frame =>
  (text[start] === "(" && text[start - 2] === "$" ? pair("(", ")") : substitution());

/** Index of the `)` closing a `$(`, `<(` or `>(` opened just before `start`; -1 when it never closes. */
export const closingParen = (text: string, start: number): number => walkFrom(newWalk(text), start, parenFrame(text, start));

/** Does the `$(` at `opener`, closing at `close`, read `$((…))` as arithmetic:
 *  is the inner pair closed by the `)` next to the last one, and does what it
 *  holds pair up? */
export const isArithmeticExpansion = (text: string, opener: number, close: number): boolean =>
  readsAsArithmetic(newWalk(text), opener, close);

/** Index of the `}` closing a `${` opened just before `start`; -1 when it never closes. */
export const closingBrace = (text: string, start: number): number => walkFrom(newWalk(text), start, braceFrame(text[start]));

/** Index of the `"` closing a double quote opened just before `start`, past
 *  every expansion inside it; -1 when it never closes. */
export const closingDoubleQuote = (text: string, start: number): number => walkFrom(newWalk(text), start, DOUBLE);

/** Index of the backtick closing one opened just before `start`; -1 when it never closes. */
export function closingBacktick(text: string, start: number): number {
  for (let i = start; i < text.length; i++) {
    if (text[i] === "\\") i++;
    else if (text[i] === "`") return i;
  }
  return -1;
}

/** A comment as spaces, or, where bash may not read one, without the characters that quote. */
const blanked = (comment: string, certain: boolean): string =>
  (certain ? " ".repeat(comment.length) : comment.replace(/['"`\\]/g, " "));

/** The walk of one whole command text, to its end. */
function walkWhole(text: string, work: Work): Walk {
  const walk = newWalk(text, work, true);
  const line = wholeLine();
  walk.lineDepth = 1;
  walkFrom(walk, 0, line);
  endWord(walk, line, text.length);
  if (line.pending.length > 0) readBodies(walk, line, text.length);
  if (line.condition || walk.stack.some((frame) => frame.kind === "pair" || (frame.kind === "command" && frame.nested))) walk.unclosed = true;
  return walk;
}

/** `walk`'s text with its comments blanked, the same length. */
function uncommented({ text, comments }: Walk): string {
  let kept = "";
  let from = 0;
  for (const { start, end, certain } of comments) {
    kept += text.slice(from, start) + blanked(text.slice(start, end), certain);
    from = end;
  }
  return kept + text.slice(from);
}

/** `walk`'s text with every continued line joined to the next. */
function joinedLines({ text, continuations }: Walk): string {
  let kept = "";
  let from = 0;
  for (const at of continuations) {
    kept += text.slice(from, at);
    from = at + 2;
  }
  return kept + text.slice(from);
}

/** The walk of a whole command text once no line of it continues. */
function walkJoined(command: string): Walk {
  const work = newWork(command);
  let walk = walkWhole(command, work);
  // A joined line may open what its halves did not (`$` + `(`), so it is read again.
  while (walk.continuations.length > 0 && !work.exhausted) walk = walkWhole(joinedLines(walk), work);
  return walk;
}

/** Read one whole command text: its lines joined, its comments blanked, its here-documents located. */
export function readShellText(command: string): ShellText {
  const walk = walkJoined(command);
  return Object.freeze({
    text: asRead(uncommented(walk)),
    heredocLines: Object.freeze(walk.heredocLines),
    unclosed: walk.unclosed || walk.work.exhausted,
  });
}

/** How many steps reading `command` takes: bounded by a multiple of its length, whatever it holds. */
export const readingSteps = (command: string): number => walkJoined(command).work.steps;
