/**
 * The plain spelling of a command text (`plainReading`, ADR-0179): the commands
 * bash runs in it, written so that the guards' grammar finds the same ones.
 *
 * That grammar (core/shell-heredoc, core/shell-substitution, core/shell-command)
 * is a set of scanners, each of which knows quotes and little else. They
 * disagree with bash about what stands in a comment, between backticks, in
 * `$((…))` or on a here-document's line, and each disagreement hides commands:
 * `# it's` made every line below it one quoted word. This module is the ONE walk
 * that knows where in a text bash is (which quote, which `$(…)`, `${…}` or
 * `((…))`, and whether a word is in progress), and it rewrites what the scanners
 * misread instead of teaching each of them. A guard judges the text as written
 * AND in its plain spelling, and refuses when either is refused, so this walk
 * can add a refusal and never take one away.
 *
 * What is spelled otherwise:
 *
 *  - a comment is blanks; a continued line is joined to the next;
 *  - `` `cmd` ``, `${ cmd; }` and `${|cmd; }` are `$( cmd )`, the first with its
 *    own backslashes gone; a `$((` or `((` that opens a subshell is `$( (` or `( (`;
 *  - a word with a brace group is the words bash makes of it (`{git,add}` is
 *    `git add`); one with more words than `EXPANSION_ROOM` holds, or with others in
 *    another version of bash, leaves the command `unspelled`; not where no word of it
 *    can name what runs: in a loop's list, or as paths behind a variable
 *    (`$dir/{a,b}`) among a command's arguments;
 *  - `$'…'` is the word it decodes to; a quote, a parenthesis or a backslash
 *    quoted within double quotes that hold another quote is a backslash and it;
 *  - a `case` pattern has its opening `(`; a `;`, `&`, `|` or `<<` that is text of an
 *    expansion, a pattern, a subscript or arithmetic is escaped, and so is a `#`
 *    that opens no comment after a blank (`${x:- #}`, `a\ #b`); a newline there, or
 *    in `a=(…)`, is a blank;
 *  - a `then`, `do`, `else`, `elif` or `{` right after a compound (`for ((;;)) do`)
 *    has a `;` before it;
 *  - `<&` is `0>&`, `<&3-` is `0>&3`, and a blank follows `>&-`;
 *  - a here-document has a delimiter of one plain word, alone on the body's last
 *    line; inside a substitution, its body pairs up its quotes and parentheses;
 *  - the line that opens one holds no other newline: a quoted one is `$'\n'`, and
 *    a substitution that spans lines runs on a line of its own before it.
 *
 * A COMMENT WRONGLY SEEN HIDES COMMANDS, so one is blanked only where the walk
 * is certain: every construct open around it is plain command text (`isPlain`).
 * Inside a condition, an array, a `case`, a pattern, an expansion or anything
 * ambiguous its words stay and are judged, but nothing in it may open what its
 * line does not close: `# $(cat <<E` would make the commands below it a
 * here-document's data. `comment` holds the rule.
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
 *  - Single quotes keep no `$(…)` in arithmetic from running: in `((…))`,
 *    `$((…))` and `$[…]`, in a subscript (`a['$(cmd)']=1`, `${a['$(cmd)']}`), in
 *    the offset of `${x:…}`, and in a subscript that `let` or `[[ … -eq … ]]`
 *    evaluates. No scanner follows that, so the text is `unclosed`. In a
 *    regex group or an extended glob quotes do quote (`PairHolds`).
 *  - A `((` that turns out to open a subshell runs the body of a here-document in
 *    it as commands: such a text is `unclosed`.
 *  - `>&-` and `<&-` are whole: a `#` or a word right after them starts anew.
 *  - `!(` where a command may start is a negated subshell, or, with extended globs on,
 *    a pattern: the text does not say, so the walk is not certain in it, and a
 *    comment there that opens anything leaves the text `unclosed`.
 *  - The word after `=~` runs on over a `|` and a `(…)` (`[[ a =~ x|( #) ]]`).
 *  - A reserved word is one only where a command starts, not after an
 *    assignment or a redirect (`x=1 [[` runs a command named `[[`), and no word
 *    of a `case` pattern but a first `esac` is.
 *  - An operator inside `a=(…)` is a syntax error, after which bash drops the
 *    line and runs the next one. The walk does not follow it there: the text is
 *    `unclosed`, and a guard refuses it.
 *  - A backslash-newline outside single quotes is nothing at all, between two
 *    words and inside one alike. Between backticks it joins lines even in single
 *    quotes and in a comment.
 *  - `$'…'` is ANSI-C quoted only where the `$` is itself unquoted, unescaped
 *    and not the second of `$$`. `$"…"` is a double quote. Inside a span
 *    (`"…"`, `${…}`) the second `$` of `$$` does open a `$(` or `${`: bash
 *    finds the span's end that way.
 *
 * A `((`, a `$((` and a here-document's delimiter are decided by a walk of their
 * own, one inside another where they nest. All walks of one reading share one
 * allowance (`Work`): text that nests past `MAX_NESTING`, or costs more than
 * `STEPS_PER_CHARACTER` a character, is read no further. It is `unclosed`, and
 * where it holds a brace, which may begin a word nobody wrote out, `unspelled`.
 *
 * Pure module: no I/O, no clock, no randomness.
 */

import { append } from "./append";
import { decodeAnsiC, findAnsiCClose } from "./shell-ansi-c";
import { braceExpansion, isBraceSyntax, isWhole, type BraceWords } from "./shell-brace-expansion";
import { CONTINUE, openQuoteAfter, quoteShellArgument, scanUnquoted, SHELL_QUOTE_CHARS, type ShellQuoteChar } from "./shell-quoting";
import { COMMAND_WRAPPERS } from "./tool-vocabulary";

/** A stretch `[start, end)` of a text. */
type TextSpan = Readonly<{ start: number; end: number }>;

/** A stretch of a text and what is put in its place. */
type Replacement = TextSpan & Readonly<{ text: string }>;

/** `text` with each of `replacements`, which stand apart, made. */
function replaced(text: string, replacements: readonly Replacement[]): string {
  let kept = "";
  let from = 0;
  for (const { start, end, text: instead } of replacements.toSorted((a, b) => a.start - b.start || a.end - b.end)) {
    kept += text.slice(from, start) + instead;
    from = end;
  }
  return kept + text.slice(from);
}

/** One `<<`/`<<-` operator: from its first `<` through its delimiter word. */
type HeredocOperator = Readonly<{
  start: number;
  end: number;
  /** `<<-`: leading tabs are stripped from body and terminator lines. */
  minus: boolean;
  /** The delimiter with its quotes removed, and whether any of it was quoted
   *  (the body is then literal). Null when the operator has no word, a syntax
   *  error to bash, or one that spans lines. */
  word: Readonly<{ delimiter: string; quoted: boolean }> | null;
}>;

/**
 * A command text in its plain spelling: a text that runs the same commands on
 * the same paths, with what the guards' grammar is known to read differently
 * (above) spelled so that it does not. It is for reading, never for running: an
 * escaped `|` is no operator of arithmetic any more.
 * `unreadable` when bash may not parse the text as this walk did: a
 * substitution, an expansion or a condition never closes, or closes on a
 * here-document bash versions read differently; an array holds an operator, or
 * stands where bash takes none; a group of a pattern spans lines;
 * arithmetic quotes a substitution; a `$((` ends in two places; a `<<` has no
 * word; what may be a comment, or may be text, opens something its line does
 * not close; or the text nests too deep. No quote, comment or here-document in
 * such a text can be trusted to be data, so a guard searches all of it for the
 * names it protects, in each of `spellings`. A quote that never closes is not
 * one: it is one quoted region to the end, for every reader alike.
 * `unspelled` when some words of a command are not known, for the `reason`: what
 * runs may be anything, so there is no text to judge, and a guard refuses the
 * command, whatever it is and wherever the words are missing. `shown` is only for
 * who collects what a command that ran says of itself, and is no whole answer.
 */
export type PlainReading =
  | Readonly<{ kind: "readable"; text: string }>
  | Readonly<{ kind: "unspelled"; reason: string; shown: string }>
  | Readonly<{ kind: "unreadable"; text: string; spellings: readonly string[] }>;

/** How to write a command that a guard refuses as `unspelled`. */
export const UNSPELLED_ADVICE = "Write the words out, or go through them in a `for` loop, and split the command into smaller ones.";

/**
 * Where the next word stands:
 *  - `command` — it may be a command or a reserved word;
 *  - `assigned`, `led` — it may be a command, but follows an assignment, or a
 *    redirect that led the command;
 *  - `trailing` — it follows a redirect behind an assignment: one more may
 *    follow, in which bash reads no subscript and no array (`x=1 >f a[1;cmd ]`);
 *  - `argument`;
 *  - `name`, `named` — it names a function or coprocess, or follows that name
 *    (and may open its body);
 *  - `variable`, `loop` — it names the variable of a `for` or `select`, or follows
 *    that name: `in`, or the `do` or `{` that opens the body;
 *  - `looped` — it is one of the words the loop goes through;
 *  - `case-word`, `case-in`, `pattern`, `in-pattern` — the word of a `case`, its
 *    `in`, the first word of a pattern (or `esac`), or the rest of one.
 */
type Position = "command" | "assigned" | "led" | "trailing" | "argument" | "name" | "named" | "variable" | "loop" | "looped" | "case-word" | "case-in" | "pattern" | "in-pattern";

/** What command text the walk is in: the whole text's, `$(…)` or `<(…)`,
 *  `${ …; }`, a subshell, or `a=(…)`. */
type CommandShape = "line" | "substitution" | "braces" | "subshell" | "array";

/**
 * How else bash may take a stretch the walk reads as commands:
 *  - `none`;
 *  - `rejected` — not at all, or as another construct: a `((` that may be
 *    arithmetic, a `(` where no subshell can start, a `${ …; }` before bash 5.3;
 *  - `pattern` — as text: a `!(` that may be an extended glob.
 */
type Doubt = "none" | "rejected" | "pattern";

/**
 * The line of command text being read. The guards' grammar takes the text's next newline for the end of a line that
 * opens a here-document, and its last one for the start, whatever quote or substitution that newline stands in.
 */
type Line = {
  from: number;
  /** Here-documents opened and not yet read. */
  readonly pending: HeredocOperator[];
  /** Each newline inside a word of the line, and how the same word is spelled without it. */
  readonly breaks: Replacement[];
  /** Each substitution of the line that spans lines itself. */
  readonly spanning: TextSpan[];
};

const newLine = (from: number): Line => ({ from, pending: [], breaks: [], spanning: [] });

type CommandFrame = {
  readonly kind: "command";
  readonly shape: CommandShape;
  /** Where the text's opener stands, `$(` or `(`. */
  readonly opener: number;
  /** Inside a substitution, whose here-documents belong to its own body. */
  readonly nested: boolean;
  readonly doubt: Doubt;
  /** A subshell and an array share the line they stand in. */
  readonly line: Line;
  /** Inside `[[ … ]]`. */
  condition: boolean;
  position: Position;
  /** Where the word in progress starts. */
  wordFrom: number | null;
  /** Where the characters stand that brace expansion reads in that word. */
  readonly braceSyntax: Set<number>;
  previousWord: string;
  /** The command is `let`, whose words are arithmetic once their quotes are gone. */
  evaluates: boolean;
  /** The command is a builtin that takes assignments for arguments (`declare a=(1)`). */
  declares: boolean;
  /** The command is, or may be, a wrapper: a later word names the command it runs (`env -i $dir/sh`). Said by the word that
   *  its arguments follow, and asked only among those. */
  wraps: boolean;
  /** The next word is a redirect's operand. */
  redirected: boolean;
  /** A compound command has just closed: a `then` or `do` may follow with no `;` before it. */
  closed: boolean;
  /** Open `case`s: their patterns end in a `)` that closes nothing. */
  cases: number;
  /** Open `{ …; }` groups: their `}` does not close a `${ …; }` around them. */
  groups: number;
};

/**
 * What a stretch bash reads to its matching close holds:
 *  - `arithmetic` — `((…))`, `$((…))`, `$[…]` or the offset of `${x:…}`;
 *  - `subscript` — of an assignment or an expansion: arithmetic too, unless the
 *    name is an associative array's, which the text need not say;
 *  - `group` — of a regular expression or an extended glob.
 */
type PairHolds = "arithmetic" | "subscript" | "group";

/** Text bash reads to its matching close: `open` nests (null when it does not). */
type PairFrame = {
  readonly kind: "pair";
  readonly holds: PairHolds;
  readonly open: string | null;
  readonly close: string;
  depth: number;
};

/** A `${…}` that expands a parameter. */
type ParameterFrame = {
  readonly kind: "parameter";
  /** Where the parameter's name ends, and with it what may be a subscript or an
   *  offset; `next` is wherever the subscript just opened closes. */
  nameEnd: number | "next";
};

/** `double`: inside `"…"`. `document`: a here-document's body, where a quote is a character like every other. */
type Frame = CommandFrame | PairFrame | ParameterFrame | Readonly<{ kind: "double" | "document" }>;

/** How deep a text may nest before it is nobody's command. */
const MAX_NESTING = 200;
/** What the walks of one reading may cost: enough for a command's own nested
 *  arithmetic, each level of which is walked a few times. */
const STEPS_PER_CHARACTER = 64;

/** How many characters the brace groups of one reading may be spelled out to. */
const EXPANSION_ROOM = 65_536;

/** What the walks of one reading share: their allowance; whether they write brace words out, the room for these, and whether
 *  some of them are not known; and the here-document delimiters they have made up. */
type Work = {
  steps: number; limit: number; walks: number; exhausted: boolean;
  writesWords: boolean; room: number; missesWords: boolean;
  readonly command: string; delimiters: number;
};

const newWork = (text: string): Work => ({
  steps: 0, limit: STEPS_PER_CHARACTER * (text.length + 1), walks: 0, exhausted: false,
  writesWords: true, room: EXPANSION_ROOM, missesWords: false,
  command: text, delimiters: 0,
});

/** One walk in progress, local to `walkFrom`. */
type Walk = {
  readonly text: string;
  /** What the text stands in, when it is what backticks of another run. */
  readonly around: readonly Frame[];
  readonly stack: Frame[];
  readonly work: Work;
  /** What the plain spelling writes differently, apart from one another; gathered by a walk over a whole text only. */
  readonly respelled: Replacement[];
  /** Where each comment starts. */
  readonly comments: number[];
  /** Where each backslash-newline that joins two lines of command text starts. */
  readonly continuations: number[];
  /** Each line with a here-document and substitutions that span lines, which move to a line of their own before it. */
  readonly hoisted: Pick<Line, "from" | "spanning">[];
  /** Each word with a brace group and the words bash makes of it, or its `$'…'` decoded; none inside another. */
  readonly expanded: Replacement[];
  /** Whether the `((` at an index is arithmetic, decided once per index. */
  readonly arithmetic: Map<number, boolean>;
  /** Over a whole command text, whose `unclosed` is read; else in search of one close. */
  readonly whole: boolean;
  unclosed: boolean;
};

const DOUBLE: Frame = Object.freeze({ kind: "double" });
const DOCUMENT: Frame = Object.freeze({ kind: "document" });

const pair = (holds: PairHolds, open: string | null, close: string, depth = 1): PairFrame => ({ kind: "pair", holds, open, close, depth });

/** Arithmetic in parentheses, `depth` of them open. */
const arithmeticParens = (depth = 1): PairFrame => pair("arithmetic", "(", ")", depth);

const subscript = (): PairFrame => pair("subscript", "[", "]");

/** The `(…)` of a regular expression or an extended glob. */
const patternGroup = (): PairFrame => pair("group", "(", ")");

type FrameContext = Pick<CommandFrame, "opener" | "nested" | "doubt" | "line" | "condition" | "position">;

const commandFrame = (shape: CommandShape, context: FrameContext): CommandFrame =>
  ({ kind: "command", shape, ...context, wordFrom: null, braceSyntax: new Set(), previousWord: "", evaluates: false, declares: false, wraps: false, redirected: false, closed: false, cases: 0, groups: 0 });

const wholeLine = (): CommandFrame =>
  commandFrame("line", { opener: 0, nested: false, doubt: "none", line: newLine(0), condition: false, position: "command" });

/** `$(…)`, `<(…)` or `>(…)`; in `doubt` where the `(` after it may make it arithmetic. */
const substitution = (opener: number, doubt: Doubt = "none"): CommandFrame =>
  commandFrame("substitution", { opener, nested: true, doubt, line: newLine(opener + 2), condition: false, position: "command" });

const braces = (opener: number): CommandFrame =>
  commandFrame("braces", { opener, nested: true, doubt: "rejected", line: newLine(opener + 3), condition: false, position: "command" });

const subshell = ({ nested, line, condition }: CommandFrame, opener: number, doubt: Doubt): CommandFrame =>
  commandFrame("subshell", { opener, nested, doubt, line, condition, position: "command" });

const arrayOf = ({ nested, line }: CommandFrame, opener: number): CommandFrame =>
  commandFrame("array", { opener, nested, doubt: "none", line, condition: false, position: "argument" });

/** Is this stretch command text and nothing else, so that a `#` at the start of
 *  a word opens a comment whatever else the walk has wrong? */
function isPlain(frame: Frame): boolean {
  switch (frame.kind) {
    case "double":
    case "document":
      return true;
    case "pair":
    case "parameter":
      return false;
    case "command":
      return frame.shape !== "array" && frame.doubt === "none" && !frame.condition && frame.cases === 0;
    default:
      return assertNever(frame);
  }
}

/** Reserved words the next word is still read as a command or a reserved word after. */
const COMMAND_FOLLOWS: ReadonlySet<string> =
  new Set(["if", "then", "elif", "else", "while", "until", "do", "!", "{", "time", "fi", "done", "esac", "}"]);
/** Options of `time`, which a command follows too; anywhere else they are a command's name. */
const TIME_OPTIONS: ReadonlySet<string> = new Set(["-p", "--"]);
/** Builtins whose arguments bash reads as assignments. */
const DECLARES: ReadonlySet<string> = new Set(["declare", "typeset", "local", "export", "readonly", "alias"]);
/** Words that open the next list of commands of a compound. */
const OPENS_LIST: ReadonlySet<string> = new Set(["then", "do", "else", "elif", "{"]);
/** Loops that take a name before their `in` or `do`. */
const NAMES_A_VARIABLE: ReadonlySet<string> = new Set(["for", "select"]);
/** Where a `(` may start a subshell. */
const SUBSHELL_AT: ReadonlySet<Position> = new Set<Position>(["command", "named"]);
/** Where bash reads an assignment with its subscript or its array. */
const ASSIGNS_AT: ReadonlySet<Position> = new Set<Position>(["command", "assigned", "led"]);
/** Where a reserved word may open a compound. */
const RESERVED_AT: ReadonlySet<Position> = new Set<Position>(["command", "name", "named", "loop"]);
/** Words that end at a `(` fused to them; `(` after any other word is part of it. */
const ENDS_AT_PAREN: ReadonlySet<string> = new Set([...COMMAND_FOLLOWS, ...TIME_OPTIONS, "for"]);
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*(?:\[[^]*\])?\+?=/;
const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** A word a redirect directly after it takes as its descriptor. */
export const REDIRECT_DESCRIPTOR = /^(?:[0-9]+|\{[A-Za-z_][A-Za-z0-9_]*\})$/;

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

const newWalk = (text: string, work: Work, whole: boolean, around: readonly Frame[] = []): Walk => ({
  text, work, whole, around, stack: [], respelled: [], comments: [], continuations: [], hoisted: [], expanded: [], arithmetic: new Map(), unclosed: false,
});

/** Where the span `first` opened just before `start` closes, by a walk of its
 *  own on `walk`'s allowance and with what it knows of the text. */
function closeWithin({ text, work, arithmetic }: Walk, start: number, first: Frame, comments: Walk["comments"] = []): number {
  work.walks++;
  if (work.walks > MAX_NESTING) work.exhausted = true;
  const close = walkFrom({ ...newWalk(text, work, false), arithmetic, comments }, start, first);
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
    case "parameter":
      return parameterStep(walk, frame, i);
    case "double":
      return doubleQuotedStep(walk, i);
    case "document":
      return walk.text[i] === "\\" ? escape(walk, i) : expansion(walk, i) ?? i + 1;
    default:
      return assertNever(frame);
  }
}

/**
 * One unit between double quotes. The guards' grammar looks for the end of a span by quotes alone, blind to what
 * nests: in `"$("it's")"` it takes the `'` for unquoted. So a quote or a parenthesis that stands in quotes within
 * quotes is spelled by a backslash, which every reader skips; and so is what ends a command or opens a comment, within
 * the quotes of the same word (`"${x:-"a; b"}"`).
 */
function doubleQuotedStep(walk: Walk, i: number): number {
  const { text, stack } = walk;
  const char = text.charAt(i);
  if (char === "\\") return escape(walk, i);
  if (char === '"') {
    stack.pop();
    return i + 1;
  }
  const reopened = betweenDoubleQuotes(stack.slice(0, -1));
  if (char === "\n" && reopened) respell(walk, i, i + 1, `"$'\\n'"`);
  else if (char === "\n") breaksLine(walk, i, `"$'\\n'"`);
  if (/['()]/.test(char) ? quotedAround(walk, stack.length - 1) : reopened && /[;&|#]/.test(char)) respell(walk, i, i + 1, `"\\${char}"`);
  return expansion(walk, i) ?? i + 1;
}

/** Do double quotes stand around what the first `depth` open frames hold? */
const quotedAround = ({ stack, around }: Walk, depth: number): boolean =>
  around.includes(DOUBLE) || stack.slice(0, depth).includes(DOUBLE);

/** Past the `'…'` at `i`; within double quotes, what the guards' grammar would read in it is spelled by a backslash. */
function literal(walk: Walk, i: number): number {
  const { text, stack } = walk;
  const close = text.indexOf("'", i + 1);
  if (close !== -1 && quotedAround(walk, stack.length)) {
    for (const { index } of text.slice(i, close).matchAll(/["\\]/g)) respell(walk, i + index, i + index + 1, `'\\${text.charAt(i + index)}'`);
  }
  const end = pastQuote(text, close);
  for (const { index } of text.slice(i, end).matchAll(/\n/g)) breaksLine(walk, i + index, "'$'\\n''");
  return end;
}

/** The line of command text that the walk is in, if it is in one. */
const lineAt = ({ stack }: Walk): Line | undefined =>
  stack.findLast((frame) => frame.kind === "command")?.line;

/** The newline at `i` stands inside a word of its line, which spells it `text` when the line opens a here-document. */
const breaksLine = (walk: Walk, i: number, text: string): unknown => lineAt(walk)?.breaks.push({ start: i, end: i + 1, text });

/** The substitution `[start, end)` has just closed: its line has it to move when it spans lines itself. */
function closeSpan(walk: Walk, start: number, end: number): void {
  if (walk.text.slice(start, end).includes("\n")) lineAt(walk)?.spanning.push({ start, end });
}

/** Write `[start, end)` as `text` in the plain spelling. */
function respell({ whole, respelled }: Walk, start: number, end: number, text: string): void {
  if (whole) respelled.push({ start, end, text });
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
  if (spellsHeld(walk, i)) return i + 1;
  const next = quotedOrExpansion(walk, i) ?? i + 1;
  if (frame.holds !== "group" && LIVE_IN_ARITHMETIC.test(singleQuoted(walk.text.slice(i, next)))) walk.unclosed = true;
  return next;
}

/**
 * Is the character at `i`, in text bash reads to its close, one the guards' grammar would end a line or a command at,
 * open a comment at, or take for a here-document's? It is spelled so that it does not: a newline as a blank, another
 * escaped. Between double quotes that grammar sees a quoted word already, but for a newline before a here-document.
 */
function spellsHeld(walk: Walk, i: number): boolean {
  const { text, stack } = walk;
  const char = text.charAt(i);
  const quoted = betweenDoubleQuotes(stack);
  if (char === "\n") {
    const frame = stack.at(-1);
    // Without extended globs a group is a syntax error, past which an interactive shell goes on with the next line.
    if (frame?.kind === "pair" && frame.holds === "group") walk.unclosed = true;
    if (quoted) breaksLine(walk, i, " ");
    else respell(walk, i, i + 1, " ");
    return true;
  }
  const held = /[;&|]/.test(char) || (char === "<" && (text[i + 1] === "<" || text[i - 1] === "<")) || looksLikeComment(text, i);
  if (held && !quoted) respell(walk, i, i + 1, `\\${char}`);
  return held;
}

/** Is there a `#` at `i` where the guards' grammar opens a comment: after whatever JavaScript calls a blank? */
const looksLikeComment = (text: string, i: number): boolean => text[i] === "#" && /\s/.test(text.charAt(i - 1));

/** Do double quotes stand open in the word that `stack` ends in, within its innermost command text? */
const betweenDoubleQuotes = (stack: readonly Frame[]): boolean =>
  stack.slice(stack.findLastIndex(({ kind }) => kind === "command") + 1).includes(DOUBLE);

/** One unit of a `${…}`: past its name, a `[` opens a subscript, and a `:` that
 *  starts no `:-`, `:=`, `:?` or `:+` an offset, arithmetic to the `}`. */
function parameterStep(walk: Walk, frame: ParameterFrame, i: number): number {
  const { text, stack } = walk;
  const char = text[i];
  if (frame.nameEnd === "next") frame.nameEnd = i;
  if (char === "}") {
    stack.pop();
    return i + 1;
  }
  if (i === frame.nameEnd && char === "[") {
    frame.nameEnd = "next";
    stack.push(subscript());
    return i + 1;
  }
  if (i === frame.nameEnd && char === ":" && !/[-=?+]/.test(text.charAt(i + 1))) {
    stack.pop();
    stack.push(pair("arithmetic", null, "}"));
    return i + 1;
  }
  // Bash runs some of these between double quotes too (`"${x-<(<<"";cmd…`), where the guards' grammar sees none.
  if (/[<>]/.test(text.charAt(i)) && text[i + 1] === "(" && betweenDoubleQuotes(stack)) walk.unclosed = true;
  return spellsHeld(walk, i) ? i + 1 : quotedOrExpansion(walk, i) ?? i + 1;
}

/** What bash expands in arithmetic although single quotes stand around it. */
const LIVE_IN_ARITHMETIC = /\$[({]|`/;

/** What single quotes hold: the text of `written` when it is a `'…'` or a `$'…'`, decoded, else nothing. */
function singleQuoted(written: string): string {
  if (written.startsWith("'")) return written.slice(1, -1);
  return written.startsWith("$'") ? decodeAnsiC(written.slice(2, -1)) : "";
}

/** Past a quote that ends at `close`, or to the end of a text it never closes in. */
const pastQuote = (text: string, close: number): number => (close === -1 ? text.length : close + 1);

/** An escape, a quote or an expansion opening at `i`, outside double quotes:
 *  the index its reading goes on at, or null when none opens there. */
function quotedOrExpansion(walk: Walk, i: number): number | null {
  const { text } = walk;
  const char = text[i];
  if (char === "\\") return escape(walk, i);
  if (char === "'") return literal(walk, i);
  if (char === "$" && text[i + 1] === "'") return ansiC(walk, i);
  if (char === '"') {
    walk.stack.push(DOUBLE);
    return i + 1;
  }
  return expansion(walk, i);
}

/** Past the `$'…'` at `i`, which is spelled as the plain word it decodes to. */
function ansiC(walk: Walk, i: number): number {
  const close = findAnsiCClose(walk.text, i + 2);
  if (close !== -1) respell(walk, i, close + 1, plainWord(walk.text.slice(i + 2, close)));
  return pastQuote(walk.text, close);
}

/** What `$'<body>'` spells, on one line: a body that decodes to several stays, but for the quote that a backslash
 *  keeps inside it, a newline written as one, and a comma or a dot written as a number, which brace expansion reads. */
function plainWord(body: string): string {
  const word = decodeAnsiC(body);
  if (!word.includes("\n")) return quoteShellArgument(word);
  return `$'${body.replace(ANSI_C_UNIT, onOneLine)}'`;
}

function onOneLine(unit: string): string {
  const escaped = ON_ONE_LINE.get(unit);
  if (escaped !== undefined) return escaped;
  if (!/^\\[xuU0-7]/.test(unit)) return unit;
  const char = decodeAnsiC(unit);
  return char === "," || char === "." ? char : unit;
}

/** One character of a `$'…'` as it is written. */
const ANSI_C_UNIT = /\\(?:x[\dA-Fa-f]{1,2}|u[\dA-Fa-f]{1,4}|U[\dA-Fa-f]{1,8}|[0-7]{1,3}|[^])|[^]/g;
const ON_ONE_LINE: ReadonlyMap<string, string> = new Map([["\\'", "\\047"], ["\n", "\\n"]]);

/** A backtick, `$$`, `$(…)`, `$((…))`, `${…}` or `$[…]` opening at `i`, live
 *  inside double quotes too, as `quotedOrExpansion` answers. */
function expansion(walk: Walk, i: number): number | null {
  const { text } = walk;
  if (text[i] === "`") return backticks(walk, i);
  if (text[i] !== "$") return null;
  const next = text[i + 1];
  // The pid. Inside a span bash is still looking for the end of, the second `$` opens one all the same.
  if (next === "$") return walk.stack.at(-1)?.kind === "command" ? i + 2 : null;
  const fused = walk.whole && next === "(" && text[i + 2] === "(";
  const opened = fused ? fusedFrame(walk, i + 2) : expansionFrame(text, i + 1);
  if (opened === null) return null;
  walk.stack.push(opened);
  if (opened.kind !== "command" || opened.shape !== "braces") return i + 2;
  const start = text[i + 2] === "|" ? i + 3 : i + 2;
  respell(walk, i, start, "$( ");
  return start;
}

/** Past the backticks that open at `i`, which are spelled as the `$(…)` they run, itself in its plain spelling. */
function backticks(walk: Walk, i: number): number {
  const { text, stack, around, work, whole } = walk;
  const close = closingBacktick(text, i + 1);
  if (close === -1) walk.unclosed = true;
  if (close === -1 || !whole) return pastQuote(text, close);
  const body = plainText(backtickBody(text.slice(i + 1, close), betweenDoubleQuotes(stack)), work, [...around, ...stack]);
  if (body.unclosed) walk.unclosed = true;
  closeSpan(walk, i, close + 1);
  // A here-document's last line holds nothing but its delimiter.
  respell(walk, i, close + 1, `$( ${body.text}${body.text.includes("<<") ? "\n" : " "})`);
  return close + 1;
}

/** The commands that `written` runs between backticks: bash drops the backslash before a backtick, a `$` or a backslash
 *  there, and before a `"` when the whole stands in double quotes, and joins continued lines even in single quotes. */
const backtickBody = (written: string, inDoubleQuotes: boolean): string =>
  written.replace(inDoubleQuotes ? /\\([`$\\"\n])|\\[^]/g : /\\([`$\\\n])|\\[^]/g, (escape, dropped?: string) =>
    (dropped === "\n" ? "" : dropped ?? escape));

/**
 * The frame of the `$((` whose second `(` is at `i`: arithmetic, or a
 * substitution that starts with a subshell. Bash finds its end by matching
 * parentheses and, when it expands it, may read it again as commands. A
 * comment with a `)` in it ends the two in different places, and the text is
 * `unclosed`. Arithmetic without a comment is not: there the two differ only
 * where the second takes a `<<` for a here-document.
 */
function fusedFrame(walk: Walk, i: number): Frame {
  const close = closeWithin(walk, i, arithmeticParens());
  const arithmetic = readsAsArithmetic(walk, i - 2, close);
  const comments: number[] = [];
  const differ = closeWithin(walk, i, substitution(i - 2), comments) !== close;
  if (differ && (!arithmetic || comments.length > 0)) walk.unclosed = true;
  if (arithmetic) return arithmeticParens();
  respell(walk, i, i, " ");
  return substitution(i - 2, "rejected");
}

/** Does the `$((` at `opener`, closing at `close`, read as arithmetic: is the inner pair closed by the `)`
 *  next to the last one, and does what it holds pair up? */
function readsAsArithmetic(walk: Walk, opener: number, close: number): boolean {
  if (closeWithin(walk, opener + 3, arithmeticParens()) !== close - 1) return false;
  return pairsUp(walk, { start: opener + 3, end: close - 1 });
}

/** Do the parentheses of the arithmetic expression at `span` pair up as bash
 *  counts them before it evaluates one: past escapes and quotes, and blind to
 *  every expansion and comment? When they do not, it runs the text as commands. */
function pairsUp(walk: Walk, { start, end }: TextSpan): boolean {
  const { text } = walk;
  let depth = 0;
  for (let i = start; i < end && depth >= 0;) {
    const char = text[i];
    if (char === "(") depth++;
    if (char === ")") depth--;
    if (char === "\\") i += 2;
    else if (char === "'") i = pastQuote(text, text.indexOf("'", i + 1));
    else if (char === '"') i = pastQuote(text, closeWithin(walk, i + 1, DOUBLE));
    else i++;
  }
  return depth === 0;
}

/** What the `$` before `at` opens there, or null. `$((` is read to its matching
 *  parentheses (`fusedFrame` checks that reading over the whole text); `${ cmd; }`
 *  and `${|cmd; }` run their text as commands (bash 5.3). */
function expansionFrame(text: string, at: number): Frame | null {
  if (text[at] === "(") return parenFrame(text, at + 1);
  if (text[at] === "[") return pair("arithmetic", "[", "]");
  return text[at] === "{" ? braceFrame(text, at + 1) : null;
}

/** Does a `${` followed by `inner` run its text as commands (`${ cmd; }`, `${|cmd; }`, bash 5.3)? */
const runsCommands = (inner: string | undefined): boolean => isBlank(inner) || inner === "\n" || inner === "|";

/** The name a `${` expands, behind the `!` of an indirection or the `#` of a length. */
const PARAMETER = /^[!#]?(?:[A-Za-z_][A-Za-z0-9_]*|[0-9]+|[@*#?$!-])/;

/** What the `${` opened just before `start` holds. */
const braceFrame = (text: string, start: number): Frame =>
  (runsCommands(text[start])
    ? braces(start - 2)
    : { kind: "parameter", nameEnd: start + (PARAMETER.exec(text.slice(start))?.[0].length ?? 0) });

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
    // The `&` of `&>` ends no command: what follows it is a redirect like every other.
    endWord(walk, frame, i);
    return i + 1;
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
    respell(walk, i, i + 1, ")");
    closeSpan(walk, frame.opener, i + 1);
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
  if (walk.text[i] === "(") walk.stack.push(patternGroup());
  else respell(walk, i, i + 1, "\\|");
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
    return i + (two === ";;" && walk.text[i + 2] === "&" ? 3 : 2);
  }
  return i + (two === "&&" || two === "||" || two === "|&" ? 2 : 1);
}

/** Is the character at `i` an operator that bash accepts nowhere in `a=(…)`?
 *  A group there is a pattern only with extended globs on, which the text need
 *  not say. */
function breaksArray({ text }: Walk, i: number): boolean {
  const char = text.charAt(i);
  if (char === "<" || char === ">") return text[i + 1] !== "(";
  return char === "(" || char === ";" || char === "&" || char === "|";
}

/**
 * The comment at `start`, to its line's end. Only one the walk is certain of
 * goes. Any other stays, since what bash may run of it must be judged; but the
 * commands below it are as real, so nothing in it may open what its line does
 * not close (`# $(cat <<E` made the next lines a here-document's data). One that
 * plainly does close all it opens stays as written; another stays without what
 * opens anything (`openingNothing`), and where bash may read it as text and so
 * run on from it, the text is `unclosed`.
 */
function comment(walk: Walk, start: number): number {
  const newlineAt = walk.text.indexOf("\n", start);
  const end = newlineAt === -1 ? walk.text.length : newlineAt;
  const written = walk.text.slice(start, end);
  const frame = walk.stack.at(-1);
  walk.comments.push(start);
  if (frame?.kind === "command" && frame.shape === "array") {
    // The array goes on over the newline (`newline`), so nothing that ends a word may stay but a blank.
    respell(walk, start, end, openingNothing(written).replace(/[;&|<>#]/g, " "));
  } else if (walk.stack.every(isPlain)) {
    respell(walk, start, end, " ".repeat(written.length));
  } else if (!CLOSES_ALL_IT_OPENS.test(written)) {
    if (walk.stack.some((frame) => frame.kind === "command" && frame.doubt === "pattern")) walk.unclosed = true;
    respell(walk, start, end, openingNothing(written));
  }
  return end;
}

/**
 * Text that plainly closes all it opens: ordinary characters, escapes, closed
 * quotes with no expansion but `$name` in them, `${name}`, and brackets around
 * ordinary characters. A substitution is never plain, nor a `<<`.
 */
const CLOSES_ALL_IT_OPENS = closedUnits("[^'\"`\\\\$<>(){}[\\]]");

/** Matches a text made of nothing but closed units, `ordinary` a character that opens and closes nothing. */
function closedUnits(ordinary: string): RegExp {
  const units = [
    ordinary, "\\\\[^]", "'[^']*'", '"(?:[^"`\\\\$]|\\\\[^]|\\$(?![({[]))*"',
    "\\$\\{[A-Za-z_][A-Za-z0-9_]*\\}", "\\$(?![({['])", "[<>](?![(<])",
    `\\(${ordinary}*\\)`, `\\{${ordinary}*\\}`, `\\[${ordinary}*\\]`,
  ];
  return new RegExp(`^(?:${units.join("|")})*$`);
}

/** `text`, as long as before, with nothing in it that opens anything. Where a
 *  substitution or a group starts or ends stands a `;`, so that a command in it
 *  is still read as one; a quote, a backslash, a brace, a bracket or a `<<` is
 *  a blank. */
const openingNothing = (text: string): string =>
  text.replace(/[$<>]?\(|\)|`/g, (end) => ";".padStart(end.length))
    .replace(/\$(?=[{['"])|<<|['"\\{}[\]]/g, (opener) => " ".repeat(opener.length));

/** The next word may be a command (inside `[[ … ]]` none is). */
function startCommand(frame: CommandFrame): void {
  frame.evaluates = false;
  frame.declares = false;
  frame.redirected = false;
  frame.closed = false;
  frame.previousWord = "";
  if (!frame.condition) frame.position = "command";
}

/** Where a brace word stays as it is written: in the name a loop binds and the word and patterns of a `case` bash expands
 *  none, and the words a loop goes through name no command. */
const BRACES_STAY_AT: ReadonlySet<Position> = new Set<Position>(["variable", "loop", "looped", "case-word", "case-in", "pattern", "in-pattern"]);

/** Are the braces of `word`, which ends here, written out? Bash expands them in no condition and no assignment. */
const expandsBraces = (frame: CommandFrame, word: string): boolean =>
  !frame.condition && (frame.redirected || !(BRACES_STAY_AT.has(frame.position) || (mayAssign(frame) && ASSIGNMENT.test(word))));

/** A plain read of a variable. */
const PLAIN_READ = /\$(?:\{\w+\}|\w+)/g;

/** Is each word that bash makes of `word` a path, behind a variable (`$dir/{a,b}`)? Of a word whose expansion was cut, only
 *  what stands before its first group is in each of them. */
const isPathsBehindVariable = (word: string, { words, olderWords, isCut }: BraceWords): boolean => {
  const read = word.replace(PLAIN_READ, "");
  return read !== word && !/[$`]/.test(read) &&
    (isCut ? word.slice(0, word.search(/(?<!\$)\{/)).includes("/") : [...words, ...(olderWords ?? [])].every((one) => one.includes("/")));
};

/** May this word name the command, or the command that a wrapper runs? */
const mayNameCommand = (frame: CommandFrame): boolean => !frame.redirected && (frame.position !== "argument" || frame.wraps);

/** May the command `word` be a wrapper: one by its name, or by what the shell makes of it? */
const mayWrap = (word: string): boolean => /[{$`]/.test(word) || COMMAND_WRAPPERS.has(word.replace(/['"\\]/g, "").replace(/^.*\//, ""));

/** The `$'…'` words from `start` on that the plain spelling writes otherwise. */
function decodedFrom({ text, respelled }: Walk, start: number): readonly Replacement[] {
  const decoded: Replacement[] = [];
  for (let at = respelled.length - 1; at >= 0; at--) {
    const one = respelled[at];
    if (one === undefined || one.start < start) break;
    if (text.startsWith("$'", one.start) && text.slice(one.start, one.end) !== one.text) decoded.push(one);
  }
  return decoded.reverse();
}

/**
 * Notes the words that bash makes of the brace word `[start, end)`, or that some of them are not known. A redirect takes one
 * word: with more, bash refuses it.
 * Bash decodes a `$'…'` before it reads the braces, and a comma or a `..` in one counts (`braceExpansion`). So a word with
 * one is first written decoded, and the walk over that text expands it.
 */
function expandWord(walk: Walk, frame: CommandFrame, start: number, end: number): void {
  const { text, work, expanded } = walk;
  /** Writes the word otherwise. What stands in a substitution of it is read again where it is written. */
  const write = (replacements: readonly Replacement[]): void => {
    while ((expanded.at(-1)?.start ?? -1) >= start) expanded.pop();
    append(expanded, replacements);
  };
  const decoded = decodedFrom(walk, start);
  if (decoded.length > 0) return write(decoded);
  const word = text.slice(start, end);
  const syntax = new Set([...frame.braceSyntax].map((at) => at - start));
  const expansion = braceExpansion(word, syntax, work.room);
  if (expansion === null) return;
  const words = expansion.words.join(" ");
  // They are spelled by now, so they take their room, also where the word stays as it is written.
  work.room -= words.length;
  // As one word it is matched in each of its spellings (`braceWords`), and none of them names what runs.
  if (!mayNameCommand(frame) && isPathsBehindVariable(word, expansion)) return;
  if (!isWhole(expansion)) {
    work.missesWords = true;
    return;
  }
  if (frame.redirected && expansion.words.length !== 1) return;
  // `{1,2}>f` names no descriptor.
  write([{ start, end, text: /[<>]/.test(text.charAt(end)) ? `${words} ` : words }]);
}

/** End the word in progress before `end` and place the word after it. */
function endWord(walk: Walk, frame: CommandFrame, end: number): void {
  const start = frame.wordFrom;
  if (start === null) return;
  const word = walk.text.slice(start, end);
  if (walk.whole && walk.work.writesWords && frame.braceSyntax.size > 0 && expandsBraces(frame, word)) expandWord(walk, frame, start, end);
  frame.braceSyntax.clear();
  // The guards' grammar finds the command after a `then` or a `do` by the `;` before it, which bash allows there.
  if ((frame.closed || frame.position === "loop") && OPENS_LIST.has(word)) respell(walk, start, start, ";");
  frame.closed = false;
  frame.wordFrom = null;
  // A `case` pattern's `)` closes nothing, unless a `(` stands before the pattern, which bash allows.
  if (frame.position === "pattern" && word !== "esac") respell(walk, start, start, "(");
  if (frame.redirected) {
    frame.redirected = false;
    frame.position = afterRedirect(frame.position);
    return;
  }
  const before = frame.previousWord;
  frame.previousWord = word;
  if (frame.condition) {
    frame.condition = word !== "]]";
    if (!frame.condition) endCompound(frame);
    return;
  }
  // `builtin let` and `\let` are `let` too; an argument spelled like it costs nothing.
  if (word.replace(/['"\\]/g, "") === "let") frame.evaluates = true;
  if (DECLARES.has(word) && mayAssign(frame)) frame.declares = true;
  if (RESERVED_AT.has(frame.position)) countCompound(frame, word);
  const reserved = frame.position === "command" || (frame.position === "pattern" && word === "esac");
  if (reserved && word === "esac" && frame.cases > 0) frame.cases--;
  const { position } = frame;
  frame.position = positionAfter(position, word, before);
  if (position !== "argument" && frame.position === "argument") frame.wraps = mayWrap(word);
  // The guards' grammar steps over a `}`, a `done` and an `esac` by itself.
  frame.closed = reserved && word === "fi";
}

/** A compound command ends: a word that opens a list, or an operator, comes next. */
function endCompound(frame: CommandFrame): void {
  startCommand(frame);
  frame.closed = !frame.condition;
}

/** Where the word after a redirect stands that itself stood at `position`. */
function afterRedirect(position: Position): Position {
  if (position === "command") return "led";
  return position === "assigned" ? "trailing" : position;
}

/** Open or close the compound that `word` does where a command may start. */
function countCompound(frame: CommandFrame, word: string): void {
  if (word === "[[") frame.condition = true;
  if (word === "{") frame.groups++;
  if (word === "case") frame.cases++;
}

/** Where the word after `word`, itself at `position` and behind `before`, stands. */
function positionAfter(position: Position, word: string, before: string): Position {
  switch (position) {
    case "command":
    case "name":
    case "named":
      if (word === "case") return "case-word";
      if (NAMES_A_VARIABLE.has(word)) return "variable";
      if (COMMAND_FOLLOWS.has(word) || (TIME_OPTIONS.has(word) && (before === "time" || TIME_OPTIONS.has(before)))) return "command";
      if (position !== "command") return position === "name" ? "named" : "argument";
      if (word === "function" || word === "coproc") return "name";
      return ASSIGNMENT.test(word) ? "assigned" : "argument";
    case "assigned":
    case "led":
      return ASSIGNMENT.test(word) ? "assigned" : "argument";
    case "trailing":
      return ASSIGNMENT.test(word) ? "trailing" : "argument";
    case "variable":
      return "loop";
    case "loop":
      return COMMAND_FOLLOWS.has(word) ? "command" : "looped";
    case "case-word":
      return "case-in";
    case "case-in":
      return word === "in" ? "pattern" : "argument";
    case "pattern":
      return word === "esac" ? "argument" : "in-pattern";
    case "in-pattern":
    case "looped":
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
  const subscripted = char === "[" && opensSubscript(walk, frame, i);
  frame.wordFrom ??= i;
  if (subscripted) {
    walk.stack.push(subscript());
    return i + 1;
  }
  if (char === "<" || char === ">") {
    walk.stack.push(substitution(i));
    return i + 2;
  }
  if (looksLikeComment(text, i)) respell(walk, i, i + 1, "\\#");
  if (isBraceSyntax(text.charAt(i))) frame.braceSyntax.add(i);
  const next = quotedOrExpansion(walk, i) ?? i + 1;
  if (evaluatesWord(frame) && runsQuotedSubscript(walk, frame.wordFrom, { start: i, end: next })) walk.unclosed = true;
  return next;
}

/** The operators of `[[ … ]]` that compare their right side as text. */
const COMPARES_TEXT: ReadonlySet<string> = new Set(["=", "==", "!=", "=~"]);

/** May bash evaluate the word at hand as arithmetic, or as an array element's name, once its quotes are gone? */
const evaluatesWord = (frame: CommandFrame): boolean =>
  frame.evaluates || (frame.condition && !COMPARES_TEXT.has(frame.previousWord));

/** Does the unit at `span` of the word from `wordFrom` quote a substitution
 *  inside a subscript (`let 'a[$(cmd)]=1'`)? Bash runs it when it evaluates the word. */
function runsQuotedSubscript({ text, work }: Walk, wordFrom: number, { start, end }: TextSpan): boolean {
  const quoted = singleQuoted(text.slice(start, end));
  if (quoted === "") return false;
  work.steps += end - wordFrom;
  const word = text.slice(wordFrom, start) + quoted;
  const opened = word.indexOf("[");
  return opened !== -1 && LIVE_IN_ARITHMETIC.test(word.slice(Math.max(opened, start - wordFrom)));
}

/** Does the `[` at `i` open an assignment's subscript: `a[…]` where a command
 *  or assignment may stand, or `[…]=` inside `a=(…)`? */
function opensSubscript(walk: Walk, frame: CommandFrame, i: number): boolean {
  if (frame.wordFrom === null) return frame.shape === "array";
  return mayAssign(frame) && NAME.test(walk.text.slice(frame.wordFrom, i));
}

/** Does bash read a subscript or an array in the word at hand, as in an assignment? */
const mayAssign = ({ position, condition, redirected }: CommandFrame): boolean =>
  !condition && !redirected && ASSIGNS_AT.has(position);

const MOVED_DESCRIPTOR = /<&\d+-(?![^\s;&|<>()])/y;

/** The redirect operator at `i`: past it, and past a here-document's delimiter word. */
function redirect(walk: Walk, frame: CommandFrame, i: number): number {
  const { text } = walk;
  const described = frame.wordFrom !== null && REDIRECT_DESCRIPTOR.test(text.slice(frame.wordFrom, i));
  if (described) frame.wordFrom = null;
  endWord(walk, frame, i);
  if (text.startsWith("<<", i) && text[i + 2] !== "<") {
    const opened = heredocOperator(walk, i);
    frame.line.pending.push(opened);
    return opened.end;
  }
  // `<&` is `0>&`, and the guards' grammar knows the `&` of the second for no operator.
  if (text.startsWith("<&", i)) respell(walk, i, i + 1, described ? ">" : " 0>");
  // `<&3-` moves a descriptor; the guards' grammar takes `3-` for a file.
  MOVED_DESCRIPTOR.lastIndex = i;
  const moved = MOVED_DESCRIPTOR.exec(text);
  if (moved !== null) respell(walk, i + moved[0].length - 1, i + moved[0].length, " ");
  if (/^[<>]&-/.test(text.slice(i, i + 3))) {
    // Closing a descriptor is all of a redirect: a word or a comment may follow at once.
    respell(walk, i + 3, i + 3, " ");
    frame.position = afterRedirect(frame.position);
    return i + 3;
  }
  frame.redirected = true;
  if (text.startsWith("<<<", i)) return i + 3;
  // `>&`, `<&` and `>|`: no control operator. `>>` and `<>` read as one redirect after another.
  return i + (/[&|]/.test(text.charAt(i + 1)) ? 2 : 1);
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
    endCompound(frame);
    walk.stack.push(arithmeticParens(2));
    return i + 2;
  }
  if (walk.text[i + 1] === "(") {
    // Bash read this for arithmetic first, and does not find a here-document's body there again: it runs it.
    if (holdsHeredoc(walk, i)) walk.unclosed = true;
    respell(walk, i + 1, i + 1, " ");
  }
  walk.stack.push(subshell(frame, i, subshellDoubt(walk, frame, word, i)));
  return i + 1;
}

/** May the `((` at `i`, which is no arithmetic, hold a here-document? */
function holdsHeredoc(walk: Walk, i: number): boolean {
  const close = closeWithin(walk, i + 1, arithmeticParens());
  return /(?<!<)<<(?!<)/.test(walk.text.slice(i, close === -1 ? undefined : close));
}

/** How else bash may take the subshell the `(` at `i` opens behind `word`. */
function subshellDoubt({ text }: Walk, { position }: CommandFrame, word: string, i: number): Doubt {
  if (word === "!") return "pattern";
  return text[i + 1] === "(" || !SUBSHELL_AT.has(position) ? "rejected" : "none";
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
  const array = word.endsWith("=");
  // Anywhere else it is a syntax error, past which an interactive shell goes on with the next line.
  if (array && !mayAssign(frame) && !frame.declares) walk.unclosed = true;
  walk.stack.push(array ? arrayOf(frame, i) : patternGroup());
  return i + 1;
}

/** Is the `((` at `i` an arithmetic command: does its matching close end in
 *  `))`? Otherwise bash reads two subshells. */
function isArithmetic(walk: Walk, i: number): boolean {
  const { text, arithmetic } = walk;
  if (text[i + 1] !== "(") return false;
  const known = arithmetic.get(i);
  if (known !== undefined) return known;
  const close = closeWithin(walk, i + 2, arithmeticParens());
  const answer = close !== -1 && text[close + 1] === ")";
  arithmetic.set(i, answer);
  return answer;
}

function closeParen(walk: Walk, frame: CommandFrame, i: number): number {
  endWord(walk, frame, i);
  if (frame.shape === "line" || frame.shape === "braces" || frame.cases > 0) {
    startCommand(frame);
    return i + 1;
  }
  walk.stack.pop();
  const parent = walk.stack.at(-1);
  if (frame.shape === "subshell") {
    // With nothing in it, it was the `()` of a function's name.
    const named = walk.text.slice(frame.opener + 1, i).trim() === "";
    if (parent?.kind === "command") (named ? startCommand : endCompound)(parent);
  } else if (frame.shape === "substitution") {
    // `$(cat <<EOF)`: bash 5.3 reads the body after the outer line, an older one has none.
    if (frame.line.pending.length > 0) walk.unclosed = true;
    closeSpan(walk, frame.opener, i + 1);
  }
  return i + 1;
}

// ── Here-documents ──────────────────────────────────────────────────────────

/** The newline at `i`: the bodies of the here-documents its line opened follow it. */
function newline(walk: Walk, frame: CommandFrame, i: number): number {
  endWord(walk, frame, i);
  if (frame.position !== "case-in" && frame.position !== "pattern") startCommand(frame);
  const { line } = frame;
  if (frame.shape === "array") {
    // One command, whose line goes on: what follows is no command of its own. Bash loses the delimiter of a
    // here-document that waits for its body here, and reads who knows how much for it.
    if (line.pending.length > 0) walk.unclosed = true;
    // After a syntax error bash drops the line and runs the next.
    if (!walk.unclosed) respell(walk, i, i + 1, " ");
    return i + 1;
  }
  const next = line.pending.length === 0 ? i + 1 : readBodies(walk, frame, i);
  line.from = next;
  line.breaks.length = 0;
  line.spanning.length = 0;
  return next;
}

/** Read the bodies of `frame`'s pending here-documents, in order, from after
 *  the line's end at `end`; where command text resumes. */
function readBodies(walk: Walk, frame: CommandFrame, end: number): number {
  let next = Math.min(end + 1, walk.text.length);
  const { from, pending, breaks, spanning } = frame.line;
  for (const { start, end: after, text } of breaks) respell(walk, start, after, text);
  if (spanning.length > 0) walk.hoisted.push({ from, spanning: [...spanning] });
  for (const operator of pending.splice(0)) {
    const body = next;
    const terminator = findTerminator(walk.text, body, operator, frame.nested);
    next = terminator.next;
    if (operator.word === null) walk.unclosed = true;
    else {
      const written = walk.text.slice(body, terminator.at);
      const plain = operator.word.quoted ? written : readDocument(walk, body, written);
      respell(walk, body, terminator.at, frame.nested || walk.around.length > 0 ? balanced(plain) : plain);
      if (!endsPlainly(walk.text, operator, body, terminator)) respellHeredoc(walk, operator, operator.word.quoted, terminator);
    }
  }
  return next;
}

/** Read what bash expands in `body`, the here-document body at `start`: its plain spelling. */
function readDocument(walk: Walk, start: number, body: string): string {
  if (!walk.whole) return body;
  const document = newWalk(body, walk.work, true);
  walkFrom(document, 0, DOCUMENT);
  if (document.unclosed || document.stack.some(neverClosed)) walk.unclosed = true;
  append(walk.continuations, document.continuations.map((at) => start + at));
  append(walk.hoisted, document.hoisted.map(({ from, spanning }) =>
    ({ from: start + from, spanning: spanning.map((span) => ({ start: start + span.start, end: start + span.end })) })));
  append(walk.expanded, document.expanded.map((word) => ({ ...word, start: start + word.start, end: start + word.end })));
  return replaced(body, document.respelled);
}

/** How far the parentheses of `text` are from pairing up, for a reader that knows quotes and nothing else. */
function unpaired(text: string): Readonly<{ opens: number; closes: number }> {
  let [opens, closes] = [0, 0];
  scanUnquoted(text, 0, (char) => {
    if (char === "(") opens++;
    if (char === ")" && opens > 0) opens--;
    else if (char === ")") closes++;
    return CONTINUE;
  });
  return { opens, closes };
}

/** The quote that reader is in after `text`, which it enters in `quote`. */
const quoteAfter = (quote: ShellQuoteChar | null, text: string): ShellQuoteChar | null => openQuoteAfter(`${quote ?? ""}${text}`, 0);

const QUOTES = ["", ...SHELL_QUOTE_CHARS];
/** Up to three quotes, which take that reader from any two quotes it can be in to any two others. */
const REBALANCING: readonly string[] = [...new Set(QUOTES.flatMap((a) => QUOTES.flatMap((b) => QUOTES.map((c) => a + b + c))))];

/**
 * `body`, of a here-document inside a substitution, with a first and a last line that pair up what is odd in it: the
 * guards' grammar looks for the substitution's end through the body, as if it were commands. The lines are data like the
 * rest, and to a shell that reads the body an open quote or parenthesis hides nothing.
 */
function balanced(body: string): string {
  const { opens, closes } = unpaired(body);
  const [plain, quoted] = [quoteAfter(null, body), quoteAfter('"', body)];
  const quotes = REBALANCING.find((added) => quoteAfter(plain, added) === null && quoteAfter(quoted, added) === '"') ?? "";
  const [first, last] = ["(".repeat(closes), quotes + ")".repeat(opens)];
  return [first, last].map((line) => (line === "" ? "" : `${line}\n`)).join(body);
}

/** A here-document whose delimiter is one word of ordinary characters, quoted whole or not at all. */
const PLAIN_OPERATOR = /^<<-?[ \t]*(['"]?)[\w.-]+\1$/;

/** Does the guards' grammar end this here-document where bash does? It ends a delimiter at a blank only, knows no
 *  expansion in one, and ends the body at the first line that is the delimiter as written. */
function endsPlainly(text: string, { start, end, minus, word }: HeredocOperator, body: number, { at, next }: Terminator): boolean {
  if (!PLAIN_OPERATOR.test(text.slice(start, end)) || !/^(?:[ \t\n]|$)/.test(text.slice(end, end + 1))) return false;
  const lines = text.slice(body, next).replace(/\n$/, "").split("\n");
  const first = lines.findIndex((line) => (minus ? line.replace(/^\t+/, "") : line) === word?.delimiter);
  const terminated = at < text.length;
  return terminated ? first === lines.length - 1 && (next === text.length || text[next - 1] === "\n") : first === -1;
}

/** The same here-document under a delimiter that is nowhere else in the command, alone on its last line. */
function respellHeredoc(walk: Walk, { start, end, minus }: HeredocOperator, quoted: boolean, { at, next }: Terminator): void {
  const { text, work } = walk;
  if (!walk.whole) return;
  let delimiter = "";
  do delimiter = `E${work.delimiters++}`; while (work.command.includes(delimiter));
  respell(walk, start, end, `<<${minus ? "-" : ""}${quoted ? `'${delimiter}'` : delimiter} `);
  if (at < text.length) respell(walk, at, next, `${delimiter}\n`);
}

/** Where the line that ends a here-document starts, and where text resumes after it. */
type Terminator = Readonly<{ at: number; next: number }>;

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
): Terminator {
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

/** The characters that end a here-document's delimiter where they stand unquoted and open no `<(…)`. */
export const DELIMITER_END = /[ \t\n;&|()<>]/;
/** A substitution that bash spells anew in a delimiter (`$(a;b)` is `$(a; b)` there): all but plain words with a blank between. */
const RESPELLED_IN_DELIMITER = /[$<>]\((?!\(|[\w./-]+(?: [\w./-]+)*\))/;
/** The characters a backslash escapes inside double quotes. */
const DOUBLE_QUOTE_ESCAPE = /\\([$`"\\])|\\\n/g;

/** Does a `<(` or `>(` open at `i`? */
const opensProcess = (text: string, i: number): boolean => /[<>]/.test(text.charAt(i)) && text[i + 1] === "(";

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
  while (i < text.length && (!DELIMITER_END.test(text.charAt(i)) || opensProcess(text, i))) {
    const piece = delimiterPiece(walk, i);
    if (piece === null) return { start, end: operatorEnd, minus, word: null };
    delimiter += piece.text;
    quoted ||= piece.quoted;
    i = piece.end;
  }
  // No line is a delimiter that holds a newline, and bash joins the lines of some. Nor is the line known for one it spells anew.
  if (i === wordStart || delimiter.includes("\n") || RESPELLED_IN_DELIMITER.test(delimiter)) return { start, end: operatorEnd, minus, word: null };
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
    return span(closeWithin(walk, start, DOUBLE), start, (inner) => inner.replace(DOUBLE_QUOTE_ESCAPE, (_, kept: string | undefined) => kept ?? ""), true);
  }
  const opener = char === "`" ? char : text.slice(i, i + 2);
  if (opener === "`") return span(closingBacktick(text, i + 1), i, (inner) => `${inner}\``, false);
  if (opener === "$[") return span(closeWithin(walk, i + 2, pair("arithmetic", "[", "]")), i, (inner) => `${inner}]`, false);
  if (opener === "$(" || opensProcess(text, i)) return span(closeWithin(walk, i + 2, parenFrame(text, i + 2)), i, (inner) => `${inner})`, false);
  if (opener === "${") return span(closeWithin(walk, i + 2, braceFrame(text, i + 2)), i, (inner) => `${inner}}`, false);
  return { text: char, end: i + 1, quoted: false };
}

// ── What the walk answers ───────────────────────────────────────────────────

/** What the `$(`, `<(` or `>(` opened just before `start` holds. */
const parenFrame = (text: string, start: number): Frame =>
  (text[start] === "(" && text[start - 2] === "$" ? arithmeticParens() : substitution(start - 2));

/** Index of the backtick closing one opened just before `start`; -1 when it never closes. */
function closingBacktick(text: string, start: number): number {
  for (let i = start; i < text.length; i++) {
    if (text[i] === "\\") i++;
    else if (text[i] === "`") return i;
  }
  return -1;
}

/** The walk of one whole command text, to its end. */
function walkWhole(text: string, work: Work, around: readonly Frame[]): Walk {
  const walk = newWalk(text, work, true, around);
  const line = wholeLine();
  walkFrom(walk, 0, line);
  endWord(walk, line, text.length);
  if (line.line.pending.length > 0) readBodies(walk, line, text.length);
  if (line.condition || walk.stack.some(neverClosed)) walk.unclosed = true;
  // What a brace word leaves open would stand in each of its words, and one backtick close the other: none is written out.
  if (walk.unclosed && walk.expanded.length > 0) {
    walk.expanded.length = 0;
    work.missesWords = true;
  }
  return walk;
}

/** Is a frame still open at the text's end one that had to close? A subshell or
 *  an array is not told apart from the line, and a quote runs to the end. */
const neverClosed = (frame: Frame): boolean => (frame.kind === "command" ? frame.nested : frame.kind !== "double" && frame.kind !== "document");

/** `command` with every continued line joined to the next. A joined line may open what its halves did not (`$` + `(`), so it
 *  is read again. What these walks spell is thrown away, so they write no brace word out, and use up no delimiter. */
function withLinesJoined(command: string, work: Work, around: readonly Frame[]): string {
  const { writesWords, delimiters } = work;
  let text = command;
  work.writesWords = false;
  while (text.includes("\\\n") && !work.exhausted) {
    const { continuations } = walkWhole(text, work, around);
    if (continuations.length === 0) break;
    text = replaced(text, continuations.map((start) => ({ start, end: start + 2, text: "" })));
  }
  work.writesWords = writesWords;
  work.delimiters = delimiters;
  return text;
}

/** `walk`'s text with each brace word as its words, or, when there is none, with every substitution that spans lines beside a
 *  here-document run on a line of its own before: `sh -s "$(⏎a⏎)" <<E` as `: $(⏎a⏎)⏎sh -s "$(:)" <<E`. */
function rewritten({ text, expanded, hoisted }: Walk): string {
  if (expanded.length > 0) return replaced(text, expanded);
  return replaced(text, hoisted.flatMap(({ from, spanning }) => [
    { start: from, end: from, text: `: ${spanning.map(({ start, end }) => text.slice(start, end)).join(" ")}\n` },
    ...spanning.map(({ start, end }) => ({ start, end, text: "$(:)" })),
  ]));
}

/** The walk of a whole command text once no line of it continues or need be moved, and no word has a brace group. */
function walkRewritten(command: string, work: Work, around: readonly Frame[] = []): Walk {
  const text = withLinesJoined(command, work, around);
  const { room } = work;
  const walk = walkWhole(text, work, around);
  if (work.exhausted || work.missesWords || walk.expanded.length + walk.hoisted.length === 0) return walk;
  // The text is read again, so of what this walk spelled only what is written into it counts.
  const written = walk.expanded.reduce((total, { text: words }) => total + words.length, 0);
  work.room = room - written;
  work.limit += STEPS_PER_CHARACTER * written;
  return walkRewritten(rewritten(walk), work, around);
}

/** What quotes or escapes a character of a word, and what groups words or ends one. */
const QUOTING = /['"\\]/g;
const GROUPING = /[`$(){}[\]<>;&|#]/g;

/** Every way to search an unreadable text for a name: as written, and with what groups a word a blank and what quotes
 *  it either gone (`/aud""its`) or a blank too (`'/audits' x`). */
const spellingsOf = (command: string): readonly string[] =>
  [command, ...["", " "].map((quote) => command.replace(QUOTING, quote).replace(GROUPING, " "))];

/** The plain spelling of `command`, whose walks cost `work`, and whether bash may not parse it as they did. */
function plainText(command: string, work: Work, around: readonly Frame[] = []): Readonly<{ text: string; unclosed: boolean }> {
  const { text, respelled, unclosed } = walkRewritten(command, work, around);
  return { text: replaced(text, respelled), unclosed: unclosed || work.exhausted };
}

/** Read one whole command text (`PlainReading`). A piece cut from a line is none: whether a `#` in it opens a comment
 *  depends on what stood before it (` # } > f`, cut out of `${x:-a; # } > f`). */
export function plainReading(command: string): PlainReading {
  const work = newWork(command);
  const { text, unclosed } = plainText(command, work);
  const unspelled = (reason: string): PlainReading => ({ kind: "unspelled", reason, shown: text });
  if (work.exhausted && command.includes("{")) return unspelled("it nests more deeply, or takes more steps to read, than the guard follows, and holds a brace");
  if (work.missesWords) {
    return unspelled("a brace expansion in it has more words than the guard reads, or others in another bash, or stands in text that bash may not parse");
  }
  return unclosed ? { kind: "unreadable", text, spellings: spellingsOf(command) } : { kind: "readable", text };
}

/** How many steps reading `command` takes: bounded by a multiple of its length, whatever it holds. */
export function readingSteps(command: string): number {
  const work = newWork(command);
  walkRewritten(command, work);
  return work.steps;
}
