/**
 * The here-document layer of the shell grammar: which heredoc bodies are
 * inert data and which are executed (a body fed to an interpreter that reads
 * its program from stdin, or an unquoted body's live substitutions), and
 * whether an executed body is shell text or another interpreter's code
 * (`HeredocBody`).
 *
 *  - openerLineGroups — heredoc opener-line group cut at depth 0 on
 *    `; && || &` with compound tracking ({ }, ( ), if/fi, while…done,
 *    case…esac, [[ ]]); pipe members stay in ONE group.
 *  - scanPastHeredocSpans / parseHeredocDelimiter / scanHeredocBodySubstitutions
 *    — the heredoc pre-pass; bodies are data unless the owning group EXECUTES
 *    stdin (commandsExecuteStdin, which recurses into inline `-c` programs
 *    because they inherit the command's stdin).
 *  - stdinUse — what one command does with its stdin. The group's answer is
 *    made of it (runTogether), and so is that of a pipe, a here-string and a
 *    redirect (core/shell-nested-programs).
 *  - unquoted-heredoc bodies are scanned quote-INSENSITIVELY (only `\` escapes),
 *    because quote chars are literal data there.
 *
 * Pure. Extracted from core/guard-state-file (see its walker map) so every Bash
 * guard strips heredoc bodies the same way.
 */

import { match } from "ts-pattern";
import { append } from "./append";
import { givesOnlyArguments } from "./shell-argument-commands";
import { findClosingBacktick, findClosingParen, scanSubstitutions } from "./shell-substitution";
import { OPERATOR_WALK_START, readShellOperator, splitCommandSegmentsWithOps, type ShellOperator } from "./shell-command";
import { analyzeCommandHead, calledCommand, headBase, resolvedCommand, withoutDefinition, withoutQuotes } from "./shell-command-head";
import { inlinePrograms, isShell, mayNameDescriptor, readInterpreter, receivedPrograms, runsStdin, type InlineProgram, type InterpreterFamily } from "./shell-inline-program";
import { DELIMITER_END, plainReading } from "./shell-line-lexer";
import { holdsAnyTag, OPAQUE_PART, renderWordParts } from "./shell-word-parts";

/** A substitution's output as the code an interpreter receives shows it: the
 *  opaque tag, any text. */
const OPAQUE_OUTPUT = renderWordParts([OPAQUE_PART]);

/** Substitution nesting deeper than this on a guarded line is nobody's
 *  legitimate command — fail closed rather than recurse further. */
export const MAX_SUBSTITUTION_DEPTH = 5;

/**
 * One here-document construct found in a command: the `<<`/`<<-` operator
 * through the end of its delimiter word (the body lives on later lines).
 */
interface HeredocOpener {
  /** Position of the first `<` of the `<<` operator. */
  readonly start: number;
  /** Position just past the delimiter word. */
  readonly end: number;
  /** The delimiter word, quote-stripped (`'EOF'`, `"EOF"`, `\EOF` → `EOF`). */
  readonly delimiter: string;
  /** True when any character of the delimiter word was quoted: the body is
   *  opaque literal data — no substitutions, no quoting, no chains. */
  readonly quoted: boolean;
  /** `<<-`: leading tabs are stripped from body and terminator lines. */
  readonly minus: boolean;
  /** Who reads the body (`heredocFeeds`): a shell or another interpreter runs
   *  it as a program — even under a QUOTED delimiter — or it is data. */
  readonly feed: HeredocFeed;
}

/** A run that hands its stdin to another interpreter as its program. */
type CodeRun = Readonly<{ kind: "code"; interpreter: string }>;

/**
 * What a run of commands does with its stdin:
 *  - `data` — input, not a program;
 *  - `code` — another interpreter's program (`python3 - << 'EOF'`);
 *  - `shell` — shell text: a shell's script, `xargs` arguments, a reader +
 *    executor compound, or a route the scan cannot read (nesting too deep).
 * `shell` outranks `code`, which outranks `data` (`strongest`): a program read
 * as shell text is the fail-closed reading, so a body two members may run is
 * read as the stronger one.
 */
export type StdinRun = Readonly<{ kind: "data" }> | CodeRun | Readonly<{ kind: "shell" }>;

/** What the commands that own a heredoc do with its body: their stdin run,
 *  a `code` run also keeping its `reader`, the opener's pipe-chain group. */
type HeredocFeed = Exclude<StdinRun, CodeRun> | (CodeRun & Readonly<{ reader: string }>);

const DATA_RUN: Readonly<{ kind: "data" }> = Object.freeze({ kind: "data" });
const SHELL_RUN: Readonly<{ kind: "shell" }> = Object.freeze({ kind: "shell" });

const RUN_RANK: Readonly<Record<StdinRun["kind"], number>> = { data: 0, code: 1, shell: 2 };

/** The stronger of two runs, by `StdinRun`'s order; the first of those that rank the same. */
const stronger = (all: StdinRun, run: StdinRun): StdinRun => (RUN_RANK[run.kind] > RUN_RANK[all.kind] ? run : all);

/** The strongest of some runs, by `StdinRun`'s order, and of none that nothing runs; the first of those that rank the
 *  same, so the first interpreter met is the one a code run names. */
export const strongest = (...runs: readonly StdinRun[]): StdinRun => runs.reduce(stronger, DATA_RUN);

/** `strongest` over an iterable, without spreading a command-bounded list into call arguments. */
const strongestOf = (runs: Iterable<StdinRun>): StdinRun => {
  let all: StdinRun = DATA_RUN;
  for (const run of runs) all = stronger(all, run);
  return all;
};

declare const HEREDOC_CODE: unique symbol;

/**
 * The program another interpreter (`interpreter`, in the command group
 * `reader`) reads from a here-document body. `text` is the body as written.
 * Under an unquoted delimiter the shell first runs the substitutions in it
 * (`substitutions`, shell text), and the interpreter receives `program`: the
 * body with each one replaced by its output, the opaque tag. Minted only by
 * `codeBody`, so `program` and `substitutions` are always `text`'s.
 */
export type HeredocCode = Readonly<{
  kind: "code";
  text: string;
  program: string;
  interpreter: string;
  reader: string;
  substitutions: readonly string[];
}> & { readonly [HEREDOC_CODE]: true };

/**
 * One heredoc body a judgment reads as a program:
 *  - `shell` — text a shell runs: a shell's script body, or a substitution
 *    live in an unquoted data body;
 *  - `code` — another interpreter's program (`HeredocCode`).
 */
export type HeredocBody = Readonly<{ kind: "shell"; text: string }> | HeredocCode;

/**
 * What a command, resolved through its wrapper chain, does with its stdin
 * (`segment`, as written, is where it stands). `xargs` turns stdin lines into
 * command arguments, so it runs them as a shell does, unless its command runs
 * nothing of what it is given (`givesOnlyArguments`). An interpreter answers by
 * its one reading (`readInterpreter`): a shell's program, another
 * interpreter's code, or data — which its inline program may still run. awk's
 * inline program is no command line and is not followed.
 */
function stdinRun({ head, args }: Readonly<{ head: string; args: readonly string[] }>, segment: string, depth: number): StdinRun | "executes-variable" {
  if (head === "xargs") return givesOnlyArguments(segment) ? DATA_RUN : SHELL_RUN;
  const reading = readInterpreter(head, args);
  if (reading === null) return DATA_RUN;
  const { family } = reading;
  const program = runsStdin(reading);
  if (program && family === "shell") return SHELL_RUN;
  const inherited = family === "awk" ? DATA_RUN : inlineProgramRun(family, inlinePrograms(reading), segment, depth);
  if (!program) return inherited;
  // It runs stdin beside its inline program (`python3 -ic '…'`): the stronger run is the body's.
  return inherited === "executes-variable" ? SHELL_RUN : strongest({ kind: "code", interpreter: head }, inherited);
}

/** Is an inline program a VARIABLE reference (`bash -c "$l"`)? In a
 *  reader+executor compound, a variable-fed inline program executes the very
 *  lines a preceding `read` pulled from the heredoc body — the inner
 *  interpreter runs the body even though its own stdin is not the program.
 *
 *  A variable-fed program is only ONE way an inline program can execute the
 *  body. A LITERAL inline program inherits the command's stdin and may read
 *  it as ITS OWN program source (`bash -c 'sh'`, `bash -c 'python3'`) or
 *  read+exec it (`bash -c 'eval "$(cat)"'`) — commandsExecuteStdin recurses
 *  into the inline program text for those cases, so `bash -c 'echo hi'`
 *  stays data while `bash -c 'sh'` is a script. */
const holdsVariable = (programs: readonly InlineProgram[]): boolean => programs.some(({ text }) => text.startsWith("$") || holdsAnyTag(text));

/** Command heads that pull stdin into a variable (the body lines become
 *  data a LATER command can execute). */
const READER_HEADS = new Set(["read", "mapfile", "readarray"]);

/** Command heads whose stdin, when read inside a $() substitution, becomes
 *  the substitution's OUTPUT — which an executor (`eval "$(cat)"`) then
 *  runs. The same class as READER_HEADS, but reached through a command
 *  substitution instead of a variable. */
const SUBSTITUTION_READER_HEADS = new Set([
  "cat", "head", "tail", "sed", "awk", "tee", "tr", "read", "mapfile", "readarray",
]);

/** Command heads that execute their ARGUMENT as shell code (the body lines,
 *  once read). `sh -c "$l"` is caught by the holdsVariable rule and
 *  `bash -c 'eval "$(cat)"'` by the inline-program recursion in
 *  commandsExecuteStdin. */
const EXECUTOR_HEADS = new Set(["eval", "source", "."]);

/** Index of the `}` closing a `${` opened before `start`; -1 when unclosed.
 *  Skips quoted spans, `$(…)`/backticks, `$((…))` arithmetic, and nested
 *  `${…}`. */
function findClosingBrace(text: string, start: number): number {
  let depth = 1;
  let quote: '"' | "'" | null = null;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (quote !== null) {
      if (quote !== "'" && c === "\\") { i++; continue; }
      if (c === quote) quote = null;
      continue;
    }
    if (c === "\\") { i++; continue; }
    if (c === '"' || c === "'") { quote = c; continue; }
    if (c === "$" && text[i + 1] === "(") {
      const close = findClosingParen(text, i + 2);
      if (close === -1) return -1;
      i = close;
      continue;
    }
    if (c === "`") {
      const close = findClosingBacktick(text, i + 1);
      if (close === -1) return -1;
      i = close;
      continue;
    }
    if (c === "$" && text[i + 1] === "{") { depth++; i++; continue; }
    if (c === "}") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** One pipe-chain of an opener line: text between depth-0 separators
 *  (`;` `&&` `||` `&` newline). `|` links members WITHIN one group — the
 *  shell evaluates the group as one trust unit. */
interface OpenerGroup { readonly start: number; readonly end: number; }

/** Quote/substitution/compound-aware walk of an opener line, yielding the
 *  pipe-chain groups that own heredoc positions. Compound internals
 *  (`{ …; }`, `( …; )`, `if …; then …; fi`, `while …; do …; done`,
 *  `case …;; esac`) never cut a group: their `;`/`&&` bind inside the
 *  compound, so a heredoc inside one can still feed a LATER pipeline member
 *  (`{ cat << 'EOF'; } | bash` executes the body). Unparseable spans
 *  (unclosed `$(…)`, backticks, `${…}`) fail closed: the opener line is
 *  judged as one group (conservative — script bodies block on guarded
 *  mentions, data bodies are still judged by the normal machinery). */
function openerLineGroups(line: string): readonly OpenerGroup[] {
  const groups: OpenerGroup[] = [];
  let groupStart = 0;
  const compound: string[] = [];
  let quote: '"' | "'" | null = null;
  let walk = OPERATOR_WALK_START;
  let i = 0;
  const n = line.length;
  while (i < n) {
    const c = line[i];
    if (quote === "'") { if (c === "'") quote = null; i++; continue; }
    if (quote === '"') {
      if (c === "\\") { i += 2; continue; }
      if (c === '"') quote = null;
      i++;
      continue;
    }
    if (c === "\\") { i += 2; continue; }
    if (c === "'" || c === '"') { quote = c; i++; continue; }
    const pastSpan = pastSubstitutionSpan(line, i);
    if (pastSpan === -1) return [{ start: groupStart, end: n }]; // fail closed: one group
    if (pastSpan !== null) { i = pastSpan; continue; }
    const pastCompound = pastCompoundSyntax(line, i, compound);
    if (pastCompound !== null) { i = pastCompound; continue; }
    const read = readShellOperator(line, i, walk);
    walk = read.walk;
    const { operator } = read;
    if (operator !== null) {
      if (cutsGroup(operator) && compound.length === 0) {
        groups.push({ start: groupStart, end: i });
        groupStart = i + operator.width;
      }
      i += operator.width;
      continue;
    }
    i++;
  }
  groups.push({ start: groupStart, end: n });
  return groups;
}

/** Past a `${…}`, `$(…)`, `<(…)`/`>(…)` or backtick span opening at `i`: the
 *  index just after its close, -1 when it never closes, or null when no such
 *  span opens at `i`. */
function pastSubstitutionSpan(line: string, i: number): number | null {
  const c = line[i];
  const next = line[i + 1];
  let close: number;
  if (c === "$" && next === "{") close = findClosingBrace(line, i + 2);
  else if ((c === "$" || c === "<" || c === ">") && next === "(") close = findClosingParen(line, i + 2);
  else if (c === "`") close = findClosingBacktick(line, i + 1);
  else return null;
  return close === -1 ? -1 : close + 1;
}

/** Is `pos` outside the line or a word-boundary character? */
const isWordBoundary = (line: string, pos: number): boolean =>
  pos < 0 || pos >= line.length || /\s/.test(line[pos]) || ";&|(){}".includes(line[pos]);

/** Close the innermost open compound of `kind` and everything nested in it. */
function popCompoundUntil(compound: string[], kind: string): void {
  for (let k = compound.length - 1; k >= 0; k--) {
    if (compound[k] === kind) { compound.length = k; return; }
  }
}

/** Past the compound syntax at `i` — braces, parens, `[[ ]]`, or a word that
 *  opens/closes `if`/loop/`case` — pushing or popping `compound` (the
 *  caller's open-compound stack); null when `i` starts none of them. */
function pastCompoundSyntax(line: string, i: number, compound: string[]): number | null {
  const c = line[i];
  const top = compound[compound.length - 1];
  if (c === "{") { compound.push("{"); return i + 1; }
  if (c === "}") { if (top === "{") compound.pop(); return i + 1; }
  if (c === "(") { compound.push("("); return i + 1; }
  // A `)` closes a subshell ONLY when a `(` is open; in `case x in a)` it
  // terminates a PATTERN and must not uncut the case compound.
  if (c === ")") { if (top === "(") compound.pop(); return i + 1; }
  // `[[ … ]]` test brackets: `&&` inside is a test operator, not a chain cut.
  if (c === "[" && line[i + 1] === "[") { compound.push("[["); return i + 2; }
  if (c === "]" && line[i + 1] === "]") { popCompoundUntil(compound, "[["); return i + 2; }
  if (!/[A-Za-z]/.test(c)) return null;
  const m = line.slice(i).match(/^[A-Za-z][A-Za-z0-9_-]*/);
  if (m !== null && isWordBoundary(line, i - 1) && isWordBoundary(line, i + m[0].length)) {
    const word = m[0];
    if (word === "if") compound.push("if");
    else if (word === "while" || word === "until" || word === "for") compound.push("loop");
    else if (word === "case") compound.push("case");
    else if (word === "fi") popCompoundUntil(compound, "if");
    else if (word === "done") popCompoundUntil(compound, "loop");
    else if (word === "esac") popCompoundUntil(compound, "case");
  }
  return i + (m?.[0].length ?? 1);
}

/** Does this operator cut an opener-line group at depth 0? Every separator
 *  does (`;` `&` `&&` `||` newline) EXCEPT a pipe: `|`/`|&` link members of
 *  one group, which share the body's fate. A binding `&` (redirect, fd dup)
 *  cuts nothing. The operator table and the walk that reads it are
 *  readShellOperator's, shared with the segment splitter so the two cannot
 *  disagree on what separates. */
const cutsGroup = (operator: ShellOperator): boolean =>
  operator.separator !== null && operator.separator !== "|";

/** The `$(…)` or backtick span opening at `i`: where its body starts and its
 *  closing index (-1 when it never closes), or null when none opens there. */
function commandSubstitutionAt(text: string, i: number): Readonly<{ bodyStart: number; close: number }> | null {
  if (text[i] === "$" && text[i + 1] === "(") return { bodyStart: i + 2, close: findClosingParen(text, i + 2) };
  if (text[i] === "`") return { bodyStart: i + 1, close: findClosingBacktick(text, i + 1) };
  return null;
}

/** Does any `$(…)`/backtick substitution in `text` start with a command
 *  that READS stdin? `eval "$(cat)" << 'EOF'` executes the body through the
 *  substitution's stdin channel, so the executor pair must see it as a
 *  reader. One nesting level — recursion re-enters for deeper spans. */
function textReadsStdinViaSubstitution(text: string, depth = 0): boolean {
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "\\") { i++; continue; }
    const span = commandSubstitutionAt(text, i);
    if (span === null) continue;
    const { bodyStart, close } = span;
    if (close === -1) return false;
    if (readsStdin(text.slice(bodyStart, close), depth + 1)) return true;
    i = close;
  }
  return false;
}

/** Is a substitution's output what any command of it, behind wrappers, or a substitution in it, reads from stdin? One
 *  nested too deeply may: every level is read again for the one round it. */
function readsStdin(body: string, depth: number): boolean {
  if (depth > MAX_SUBSTITUTION_DEPTH) return true;
  return splitCommandSegmentsWithOps(body).some(({ text }) => {
    const segment = calledCommand(text);
    const analyzed = analyzeCommandHead(segment, "head-judgment");
    const command = analyzed === null ? null : resolvedCommand(analyzed) ?? analyzed;
    return (command !== null && SUBSTITUTION_READER_HEADS.has(command.head)) || textReadsStdinViaSubstitution(segment, depth);
  });
}

/** Who the commands of a heredoc opener's group have run the body: the
 *  strongest of their runs (`strongest`: shell over code over data). Shell: a shell head
 *  consuming stdin as its program; xargs (body lines become command
 *  arguments); or a compound that reads stdin into a variable — or through a
 *  substitution — and then executes it (`while read l; do eval "$l"; done`,
 *  `read x; sh -c "$x"`, `eval "$(cat)"`). Code: another interpreter head
 *  consuming stdin as its program, on no shell route. Every simple command in
 *  the group is examined — including INSIDE braces/parens/loops, because a
 *  `;` there is a compound internal, not a group cut.
 *
 *  A reader on the opener line whose executor stands after the terminator
 *  (`read x << 'EOF' … EOF` then `eval "$x"`) is not in the group this sees:
 *  core/shell-nested-programs asks the same of the whole line (`stdinUse`).
 */
/** What commands that share a stdin do with it: every read and execute any of them performs, and their strongest run. */
const joinUses = (uses: readonly StdinUse[]): StdinUse => ({
  reads: uses.some(({ reads }) => reads),
  executes: uses.some(({ executes }) => executes),
  run: runTogether(uses),
});

function commandsExecuteStdin(text: string, depth: number): StdinRun {
  return commandsExecuteStdinUse(text, depth).run;
}

/** The same for a text whose substitutions inherit its stdin: a substitution's read and execute pair with the group's. */
function commandsExecuteStdinUse(text: string, depth: number): StdinUse {
  if (depth > MAX_SUBSTITUTION_DEPTH) return { run: SHELL_RUN, reads: false, executes: false }; // recursion bound: fail closed
  // A substitution inherits the stdin of the group, the program or the function it stands in (`{ echo $(sh); } <<E`).
  // For a lone command it is not the here-document (`echo $(sh) <<E`), which this takes for one more run.
  return joinUses([
    ...ownCommandsUse(text, depth),
    ...scanSubstitutions(text, () => [OPAQUE_PART]).bodies.map((body) => commandsExecuteStdinUse(body, depth + 1)),
  ]);
}

/** The uses of the commands of `text` itself, its substitutions aside. */
const ownCommandsUse = (text: string, depth: number): readonly StdinUse[] =>
  splitCommandSegmentsWithOps(text)
    .flatMap((s) => [...new Set([s.text, withoutDefinition(s.text)])])
    .filter((t) => t.trim() !== "")
    .map((command) => commandUse(command, depth));

/**
 * What one command does with its stdin: what it runs of it by itself, whether
 * it reads it into a variable or an output (`read l`, `"$(cat)"`), and whether
 * it runs the text of one (`eval "$l"`).
 */
export type StdinUse = Readonly<{ run: StdinRun; reads: boolean; executes: boolean }>;

/** What commands that share a stdin run of it: the strongest of their runs, or, as a shell, what one of them reads and one
 *  of them then runs. */
export const runTogether = (uses: readonly StdinUse[]): StdinRun =>
  uses.some(({ reads }) => reads) && uses.some(({ executes }) => executes) ? SHELL_RUN : strongestOf(uses.map(({ run }) => run));

/** `StdinUse` of one simple command, as written. */
function commandUse(command: string, depth: number): StdinUse {
  const unused: StdinUse = { run: DATA_RUN, reads: textReadsStdinViaSubstitution(command), executes: false };
  const written = analyzeCommandHead(command, "head-judgment");
  if (written === null) return unused;
  // The wrapper chain is unwrapped ONCE, for every question: a wrapper front
  // (`sudo bash -c 'sh'`, `env -S 'bash -c "sh"'`, `command eval`) must not
  // hide who the stdin actually reaches.
  const unwrapped = resolvedCommand(written) ?? written;
  const { head, args } = unwrapped;
  if (READER_HEADS.has(head)) return { ...unused, reads: true };
  if (EXECUTOR_HEADS.has(head)) {
    // `source`/`.` reading commands from a bound descriptor (`source
    // /dev/stdin` under a heredoc, or `/dev/fd/3` under `3<<`; a word that may
    // name one errs to it) reads AND executes the body in one command.
    if (head !== "eval" && args.some(mayNameDescriptor)) return { ...unused, run: SHELL_RUN };
    // The text `eval` is given is a program with that stdin (`eval 'sh' <<E`).
    const programs = head === "eval" ? receivedPrograms(command) : [];
    return { ...unused, executes: true, run: strongestOf(programs.map((program) => programRun("shell", program, depth + 1))) };
  }
  const run = stdinRun(unwrapped, command, depth);
  return run === "executes-variable" ? { ...unused, executes: true } : { ...unused, run };
}

/** `StdinUse` of a simple command whose text shows each of its substitutions, `bodies`, as an output: they inherit its stdin. */
export function stdinUse(command: string, bodies: readonly string[]): StdinUse {
  const own = commandUse(command, 0);
  const bodyUses = bodies.map((body) => commandsExecuteStdinUse(body, 1));
  const reads = own.reads || bodyUses.some(({ reads }) => reads) || bodies.some((body) => readsStdin(body, 1));
  return { ...joinUses([{ ...own, reads }, ...bodyUses]), reads };
}

/** What an interpreter's inline programs run of the stdin they inherit, whether
 *  or not the interpreter also reads it itself: each program is judged, and the
 *  strongest run wins (`strongest`). A variable-fed program joins the reader+executor compound
 *  (`while read l; do sh -c "$l"; done`). A LITERAL program inherits the
 *  command's stdin and is recursed into: if it is itself a stdin-reading
 *  interpreter (`bash -c 'sh'`, `bash -c 'python3'`) or a reader+executor pair
 *  (`bash -c 'eval "$(cat)"'`), the heredoc body is a program even though the
 *  OUTER interpreter's stdin is data (`bash -c 'sh file.sh'` feeds the
 *  script's stdin and stays data). Verified against real bash: each such
 *  recurrence executes the body. */
function inlineProgramRun(family: InterpreterFamily, taken: readonly InlineProgram[], segment: string, depth: number): StdinRun | "executes-variable" {
  if (holdsVariable(taken)) return "executes-variable";
  const programs = new Set([...taken.map(({ text }) => text), ...receivedPrograms(segment)]);
  return strongestOf([...programs].map((program) => programRun(family, program, depth + 1)));
}

/** What one inline program of an interpreter runs of its stdin, read as written and in its plain spelling (ADR-0179).
 *  A shell's program that bash may not parse, or whose words are not all known, may run all of it. */
function programRun(family: InterpreterFamily, program: string, depth: number): StdinRun {
  const plain = plainReading(program);
  if (plain.kind !== "readable" && family === "shell") return SHELL_RUN;
  const written = commandsExecuteStdin(program, depth);
  return plain.kind === "unspelled" || plain.text === program ? written : strongest(written, commandsExecuteStdin(plain.text, depth));
}

/**
 * What a text's functions may run of the stdin they are called with. Which commands a function reaches is not followed:
 * its answer is that of every command of the text, its here-documents aside, and errs to the stronger run.
 */
export type Functions = Readonly<{ names: ReadonlySet<string>; run: () => StdinRun }>;

const NO_FUNCTIONS: Functions = Object.freeze({ names: new Set<string>(), run: () => DATA_RUN });

/** The name of a function where its definition opens, in one of two groups. */
const DEFINED = /\bfunction[ \t]+([^\s(){}]+)|(?<![^\s;&|(){}'"])([^\s;&|(){}<>'"$`]+)[ \t]*\([ \t]*\)/g;

/** The name of every function a text defines. */
export const functionNames = (text: string): ReadonlySet<string> =>
  new Set([...text.matchAll(DEFINED)].map((found) => found[1] ?? found[2] ?? ""));

function functionsOf(text: string): Functions {
  let known: StdinRun | null = null;
  return { names: functionNames(text), run: () => (known ??= commandsExecuteStdin(splitCalling(text, NO_FUNCTIONS).stripped, 0)) };
}

/** What the functions that `reader` may call run of its stdin: a shell, if one is among the words they are given
 *  (`g() { "$@"; }; g sh`). */
export function functionsRun(reader: string, functions: Functions): StdinRun {
  if (functions.names.size === 0) return DATA_RUN;
  const commands = withoutDefinition(reader);
  const words = [...commands.split(/[\s;&|(){}<>]+/).map(withoutQuotes), ...commands.split(/[\s;&|(){}<>'"\\]+/)];
  if (!words.some((word) => functions.names.has(word))) return DATA_RUN;
  return words.some((word) => isShell(headBase(word))) ? SHELL_RUN : functions.run();
}

/** Who runs the body of the here-document that opens at an index of its line. */
type FeedAt = (openerPos: number) => HeredocFeed;

/** Who runs the body of each heredoc opener of `line`, a group judged once: its pipe-chain
 *  group's stdin run. Pipe-linked members share the body's fate
 *  (`cat << 'X' | bash` really runs the body under bash); `&&`/`;`/`&` at
 *  depth 0 cut the group (`cat << 'A' && bash << 'B'` — A is data, B is a
 *  script), but compound internals never do (`{ cat << 'X'; } | bash` and
 *  `while read l; do eval \"$l\"; done << 'X'` still execute).
 *  Quote/substitution-aware so `echo "a|bash"` never classifies. */
function heredocFeeds(line: string, functions: Functions): FeedAt {
  const groups = openerLineGroups(line);
  const known = new Map<OpenerGroup, HeredocFeed>();
  return (openerPos) => {
    const group = groups.reduce((owner, next) => (next.start <= openerPos ? next : owner));
    const feed = known.get(group) ?? groupFeed(line.slice(group.start, group.end), functions);
    known.set(group, feed);
    return feed;
  };
}

function groupFeed(reader: string, functions: Functions): HeredocFeed {
  // Depth 0: the group slice is the TOP of the stdin-execution check —
  // pipe members share the body's fate, and recursion into inline `-c`
  // programs starts from here (see commandsExecuteStdin).
  const run = strongest(commandsExecuteStdin(reader, 0), functionsRun(reader, functions));
  return run.kind === "code" ? { ...run, reader: reader.trim() } : run;
}

const HEREDOC_OPERATORS = /(?<!<)<<(?!<)-?/g;

/** The texts of `bodies` that hold a here-document, its lines as lines of the text itself: what they may print, or what
 *  a shell they call may read. */
export const heredocsAsLines = (bodies: readonly string[]): readonly string[] =>
  bodies.flatMap((body) => {
    const lines = body.replace(HEREDOC_OPERATORS, " ");
    return lines === body ? [] : [lines];
  });

/** The same for those that call a function of `text` which hands its stdin to a shell (`g() { sh; }; echo $(g <<E…)`). */
export function heredocsForFunctions(text: string, bodies: readonly string[]): readonly string[] {
  const functions = functionsOf(text);
  return heredocsAsLines(bodies.filter((body) => functionsRun(body, functions).kind === "shell"));
}

/**
 * Heredoc-aware pre-pass: strips every here-document BODY (and the `<<`
 * constructs themselves) out of the command text before any other parsing,
 * so inert prose inside a heredoc can never look like live command text.
 *
 * Why this is sound: a heredoc body is STDIN DATA. For a quoted delimiter
 * (`<< 'EOF'`) bash performs NO expansion in the body at all, so the body is
 * opaque and contributes nothing to the judgment. For an unquoted delimiter
 * (`<< EOF`) substitutions (`$(…)`, backticks) DO execute — judged via
 * `bodies` — but quote characters are literal data (verified against bash:
 * `'$(x)'` still expands, `\$(x)` does not) and no line inside the body is a
 * command. The only file-write a heredoc performs is its own stdin redirect,
 * which lives on the OPENER line (`cat > /tmp/x << 'EOF'`) and stays in
 * `stripped` for normal judging.
 *
 * The returned `stripped` text keeps the opener line (minus the heredoc
 * constructs) and every newline outside bodies, so later chain/segment
 * splitting sees the command as bash would after consuming the heredocs.
 * `unparseable` marks spans the scanner could not parse (unclosed
 * `$(…)`/backtick, or an unclosed substitution inside an unquoted body) —
 * the caller fails closed on those exactly as flattenSubstitutions does.
 */
export const splitHeredocs = (text: string): HeredocSplit => splitCalling(text, functionsOf(text));

/** The here-documents of one line, `texts` being the bodies its `openers` got. An opener stands `lineAt` from where it did,
 *  less the constructs that were cut before it on its line. */
function documentsOf(openers: readonly HeredocOpener[], texts: readonly string[], lineAt: number): readonly HeredocDocument[] {
  let cut = 0;
  return texts.map((body, index) => {
    const { start, end, quoted, feed } = openers[index];
    const at = lineAt + start - cut;
    cut += end - start;
    return { at, text: feed.kind === "data" ? body : null, substitutions: liveSubstitutions(body, quoted).bodies };
  });
}

/** `splitHeredocs` for a text whose commands may call `functions`. */
function splitCalling(text: string, functions: Functions): HeredocSplit {
  const n = text.length;
  const bodies: HeredocBody[] = [];
  const documents: HeredocDocument[] = [];
  let stripped = "";
  let unparseable = false;
  let pos = 0;

  while (pos < n) {
    const scan = scanPastHeredocSpans(text, pos, n);
    if (scan.unparseable || scan.next >= n) {
      if (scan.unparseable) unparseable = true;
      stripped += text.slice(pos);
      break;
    }
    const openerPos = scan.next;
    const lineStart = text.lastIndexOf("\n", openerPos - 1) + 1;
    const lineEnd = text.indexOf("\n", openerPos);
    const lineEndAt = lineEnd === -1 ? n : lineEnd;
    const bodyStart = lineEndAt < n ? lineEndAt + 1 : n;

    const feeds = heredocFeeds(text.slice(lineStart, lineEndAt), functions);
    const feedAt: FeedAt = (at) => feeds(at - lineStart);
    const collected = collectLineOpeners(text, openerPos, lineEndAt, feedAt);
    if (collected.kind === "unparseable") {
      unparseable = true;
      stripped += text.slice(pos, lineEndAt) + (lineEndAt < n ? "\n" : "");
      stripped += text.slice(bodyStart);
      break;
    }

    // The opener line stays in the judged text, minus the heredoc constructs.
    const lineAt = stripped.length - pos;
    stripped += openerLineWithoutHeredocs(text, pos, openerPos, collected.openers, lineEndAt);
    if (lineEndAt < n) stripped += "\n";

    if (collected.dangling) {
      const harvest = danglingHeredocRemainder(text, bodyStart, feedAt(collected.cursor));
      if (harvest.unclosed) unparseable = true;
      append(bodies, harvest.bodies);
      break;
    }

    const consumed = consumeHeredocBodies(text, collected.openers, bodyStart);
    if (consumed.unparseable) unparseable = true;
    append(bodies, consumed.bodies);
    append(documents, documentsOf(collected.openers, consumed.texts, lineAt));
    pos = consumed.next;
  }

  return Object.freeze({ stripped, bodies: Object.freeze(bodies), documents: Object.freeze(documents), unparseable });
}

/**
 * Every shell text a command runs, each with its here-documents taken out and
 * each substitution shown as its opaque output: the command, the here-document
 * bodies a shell reads, itself or in a function of the text, and the substitutions of all of those, to any depth,
 * as written and in the plain spelling of each (ADR-0179). A program an
 * interpreter takes from its words (`bash -c '…'`, `eval '…'`, a here-string)
 * is not followed. It answers for a text that does not parse too, as far as its
 * pieces read. Two spellings of one text mostly hold the same nested ones, so
 * each is read once. A plain spelling is not respelled: every text still to be
 * read nests less deep than the one that held it, so the reading ends; past
 * `READINGS_PER_CHARACTER` the texts still waiting are given as written.
 */
export function executedShellTexts(command: string): readonly string[] {
  const texts = new Set<string>();
  const waiting = new Set([command]);
  let budget = READINGS_PER_CHARACTER * (command.length + 1);
  for (const written of waiting) {
    budget -= written.length;
    if (budget < 0) {
      texts.add(written);
      continue;
    }
    const plain = plainReading(written);
    for (const text of new Set([written, plain.kind === "unspelled" ? plain.shown : plain.text])) {
      const { shown, nested } = readOneText(text);
      texts.add(shown);
      for (const body of nested) waiting.add(body);
    }
  }
  return [...texts];
}

/** How often a command's length may be read for the texts it runs: far more than any nesting in use. */
const READINGS_PER_CHARACTER = 64;

/** One shell text without its here-documents and with each substitution opaque, and the shell texts it runs. */
function readOneText(text: string): Readonly<{ shown: string; nested: readonly string[] }> {
  const { stripped, bodies } = splitHeredocs(text);
  const scan = scanSubstitutions(stripped, () => [OPAQUE_PART]);
  return {
    shown: scan.unclosed ? stripped : scan.rebuilt,
    nested: [
      ...bodies.flatMap((body) => (body.kind === "shell" ? [body.text] : body.substitutions)),
      ...scan.bodies, ...heredocsForFunctions(stripped, scan.bodies),
    ],
  };
}

interface HeredocSplit {
  /** The command text with every heredoc body and `<<` construct removed. */
  readonly stripped: string;
  /** The bodies still judged as programs: shell and code script bodies, and
   *  the live substitutions of unquoted data bodies. */
  readonly bodies: readonly HeredocBody[];
  /** Every here-document, in the order of its opener. */
  readonly documents: readonly HeredocDocument[];
  /** An unclosed span was met — the caller fails closed. */
  readonly unparseable: boolean;
}

/**
 * A here-document as the redirect it is: where its opener stood in `stripped`,
 * its text, and the substitutions whose output its reader gets in it. `text` is
 * null where `bodies` holds it as a program: the commands on its opener line say
 * so. Who else its text reaches, through a compound over several lines or a
 * function, is core/shell-nested-programs's answer.
 */
export type HeredocDocument = Readonly<{ at: number; text: string | null; substitutions: readonly string[] }>;

/** `<<` with no delimiter word on its line: bash would read the delimiter
 *  from the next line; we cannot know it, so fail closed — judge the
 *  remainder as one body (full command text when the line feeds an
 *  interpreter, substitutions only otherwise). */
function danglingHeredocRemainder(
  text: string,
  bodyStart: number,
  feed: HeredocFeed,
): BodyHarvest {
  const rest = text.slice(bodyStart);
  if (rest === "") return { bodies: [], unclosed: false };
  return heredocBodyContribution(rest, { feed, quoted: false });
}

/** Every heredoc opener on one opener line, or `unparseable` when a span
 *  after one of them never closes. `dangling` marks a `<<` with no delimiter
 *  word on its line; `cursor` is then that opener's position. */
type LineOpeners =
  | Readonly<{ kind: "parsed"; openers: readonly HeredocOpener[]; dangling: boolean; cursor: number }>
  | Readonly<{ kind: "unparseable" }>;

/** Collect EVERY heredoc opener on this line: bodies attach in order to the
 *  lines that follow, so they must all be known before consumption. */
function collectLineOpeners(text: string, firstOpener: number, lineEndAt: number, feedAt: FeedAt): LineOpeners {
  const openers: HeredocOpener[] = [];
  let cur = firstOpener;
  while (cur < lineEndAt) {
    const word = parseHeredocDelimiter(text, cur, lineEndAt);
    if (word === null) return { kind: "parsed", openers, dangling: true, cursor: cur };
    openers.push({
      start: cur,
      end: word.end,
      delimiter: word.delimiter,
      quoted: word.quoted,
      minus: word.minus,
      feed: feedAt(cur),
    });
    const more = scanPastHeredocSpans(text, word.end, lineEndAt);
    if (more.unparseable) return { kind: "unparseable" };
    if (more.next >= lineEndAt) break;
    cur = more.next;
  }
  return { kind: "parsed", openers, dangling: false, cursor: cur };
}

/** The opener line's text from `from` to its end with every `<<` construct cut out. */
function openerLineWithoutHeredocs(
  text: string,
  from: number,
  openerPos: number,
  openers: readonly HeredocOpener[],
  lineEndAt: number,
): string {
  let kept = text.slice(from, openerPos);
  let last = openerPos;
  for (const g of openers) {
    kept += text.slice(last, g.start);
    last = g.end;
  }
  return kept + text.slice(last, lineEndAt);
}

type BodyHarvest = Readonly<{ bodies: readonly HeredocBody[]; unclosed: boolean }>;

/** The substitution bodies live in a heredoc body, whether one never closes,
 *  and the body with each replaced by its output (`opaque`). */
type BodySubstitutions = Readonly<{ bodies: readonly string[]; unclosed: boolean; opaque: string }>;

const shellBody = (text: string): HeredocBody => ({ kind: "shell", text });

/** The substitutions the shell runs in a body before its reader gets it, and
 *  the body as the reader receives it (`opaque`). A quoted delimiter leaves
 *  none live and the text as written. */
const liveSubstitutions = (body: string, quoted: boolean): BodySubstitutions =>
  quoted ? { bodies: [], unclosed: false, opaque: body } : scanHeredocBodySubstitutions(body);

/** The one mint of `HeredocCode`: the program an interpreter reads from
 *  `text`, its live substitutions and what it receives both derived from the
 *  text and its quoting. `unclosed` marks a substitution that never closes. */
function codeBody(
  text: string,
  quoted: boolean,
  { interpreter, reader }: Readonly<{ interpreter: string; reader: string }>,
): BodyHarvest {
  const live = liveSubstitutions(text, quoted);
  const fields: Omit<HeredocCode, typeof HEREDOC_CODE> = {
    kind: "code", text, program: live.opaque, interpreter, reader, substitutions: live.bodies,
  };
  return { bodies: [fields as HeredocCode], unclosed: live.unclosed };
}

/** What one heredoc body contributes to judging. The body is data — BUT a
 *  body a shell runs is full shell text and gets judged wholesale, never
 *  scanned; a body another interpreter runs is that interpreter's program
 *  (`codeBody`); and an UNQUOTED data body still runs its substitutions (live
 *  commands). Quoted data bodies are opaque. */
function heredocBodyContribution(
  body: string,
  { feed, quoted }: Readonly<{ feed: HeredocFeed; quoted: boolean }>,
): BodyHarvest {
  if (body === "") return { bodies: [], unclosed: false };
  return match(feed)
    .returnType<BodyHarvest>()
    .with({ kind: "shell" }, () => ({ bodies: [shellBody(body)], unclosed: false }))
    .with({ kind: "code" }, (code) => codeBody(body, quoted, code))
    .with({ kind: "data" }, () => {
      const live = liveSubstitutions(body, quoted);
      return { bodies: live.bodies.map(shellBody), unclosed: live.unclosed };
    })
    .exhaustive();
}

/** The line at or after `from` that terminates `opener`'s body (`-1` when
 *  none does) and the position just past it. */
function findHeredocTerminator(
  text: string,
  from: number,
  opener: HeredocOpener,
): Readonly<{ terminatorAt: number; nextBodyPos: number }> {
  const n = text.length;
  let search = from;
  while (search < n) {
    const nl = text.indexOf("\n", search);
    const end = nl === -1 ? n : nl;
    let line = text.slice(search, end);
    if (opener.minus) line = line.replace(/^\t+/, "");
    if (line === opener.delimiter) return { terminatorAt: search, nextBodyPos: nl === -1 ? n : nl + 1 };
    search = nl === -1 ? n : nl + 1;
  }
  return { terminatorAt: -1, nextBodyPos: n };
}

/** Consume bodies in opener order, one terminator line each. Unterminated
 *  heredocs consume to end of input. `texts` are the bodies as written, one
 *  for each opener up to there. */
function consumeHeredocBodies(
  text: string,
  openers: readonly HeredocOpener[],
  from: number,
): Readonly<{ bodies: readonly HeredocBody[]; texts: readonly string[]; unparseable: boolean; next: number }> {
  const n = text.length;
  const bodies: HeredocBody[] = [];
  const texts: string[] = [];
  let unparseable = false;
  let bodyPos = from;
  for (const g of openers) {
    if (bodyPos >= n) break;
    const { terminatorAt, nextBodyPos } = findHeredocTerminator(text, bodyPos, g);
    const body = text.slice(bodyPos, terminatorAt === -1 ? n : terminatorAt);
    const harvest = heredocBodyContribution(body, g);
    if (harvest.unclosed) unparseable = true;
    texts.push(body);
    append(bodies, harvest.bodies);
    bodyPos = nextBodyPos;
    if (terminatorAt === -1) break;
  }
  return { bodies, texts, unparseable, next: bodyPos };
}

/** Parse the delimiter word after a `<<`/`<<-` at `pos` (text[pos] is the
 *  first `<`). Returns null when no delimiter word exists before `limit` —
 *  bash would continue the line (or error); the caller treats that as an
 *  unparseable opener. Any quoted character marks the body quoted. */
function parseHeredocDelimiter(
  text: string,
  pos: number,
  limit: number,
): { delimiter: string; quoted: boolean; minus: boolean; end: number } | null {
  let i = pos + 2; // past `<<`
  let minus = false;
  if (i < limit && text[i] === "-") { minus = true; i++; }
  while (i < limit && (text[i] === " " || text[i] === "\t")) i++;
  if (i >= limit) return null;
  let delimiter = "";
  let quoted = false;
  while (i < limit) {
    const c = text[i];
    if (c === "\\") {
      if (i + 1 >= limit || text[i + 1] === "\n") return null; // continuation / EOL
      quoted = true; // `\EOF` quotes E
      delimiter += text[i + 1];
      i += 2;
      continue;
    }
    if (c === "'" || c === "\"") {
      const q = c;
      quoted = true;
      i++;
      let closed = false;
      while (i < limit) {
        if (text[i] === q) { i++; closed = true; break; }
        if (q === "\"" && text[i] === "\\" && i + 1 < limit && text[i + 1] !== "\n") {
          delimiter += text[i + 1]; // `\"` inside a double-quoted word
          i += 2;
          continue;
        }
        delimiter += text[i]; // quoted word content is part of the delimiter
        i++;
      }
      if (!closed) return null; // unclosed quote: no delimiter on this line
      continue;
    }
    // An expansion is of the word, as written: bash expands none here.
    const pastSpan = pastSubstitutionSpan(text, i);
    if (pastSpan !== null) {
      if (pastSpan === -1 || pastSpan > limit) return null;
      delimiter += text.slice(i, pastSpan);
      i = pastSpan;
      continue;
    }
    if (DELIMITER_END.test(c)) break;
    delimiter += c;
    i++;
  }
  if (delimiter === "") return null;
  return { delimiter, quoted, minus, end: i };
}

/** Scan from `from` to `limit`, skipping quoted spans, `$(…)`/backticks, and
 *  process substitutions (their contents are judged by recursion), and stop
 *  at the FIRST unquoted `<<`/`<<-` that is not a `<<<` here-string. Returns
 *  the opener position, or `limit` when none exists before the bound.
 *  `unparseable` marks an unclosed span — the caller fails closed. */
function scanPastHeredocSpans(
  text: string,
  from: number,
  limit: number,
): { next: number; unparseable: boolean } {
  let i = from;
  let quote: '"' | "'" | null = null;
  while (i < limit) {
    const c = text[i];
    if (quote === "'") {
      if (c === "'") quote = null;
      i++;
      continue;
    }
    if (quote === '"') {
      if (c === "\\") { i += Math.min(2, limit - i); continue; }
      if (c === '"') { quote = null; i++; continue; }
      if (c === "$" && text[i + 1] === "{") {
        const close = findClosingBrace(text, i + 2);
        if (close === -1) return { next: limit, unparseable: true };
        i = close + 1;
        continue;
      }
      if (c === "$" && text[i + 1] === "(") {
        const close = findClosingParen(text, i + 2);
        if (close === -1) return { next: limit, unparseable: true };
        i = close + 1;
        continue;
      }
      if (c === "`") {
        const close = findClosingBacktick(text, i + 1);
        if (close === -1) return { next: limit, unparseable: true };
        i = close + 1;
        continue;
      }
      i++;
      continue;
    }
    if (c === "\\") { i += Math.min(2, limit - i); continue; }
    if (c === "'" || c === '"') { quote = c; i++; continue; }
    // `${…}`, `$(…)`, `<(…)`/`>(…)` and backticks, classified by the one
    // span walker the opener-line grouping also uses. A `<<` inside ${…} is
    // parameter-expansion WORD text, never a heredoc opener (${x:-<<'EOF'});
    // skipping the whole span stops it from swallowing the real command text
    // that follows as a fake body.
    const pastSpan = pastSubstitutionSpan(text, i);
    if (pastSpan === -1) return { next: limit, unparseable: true };
    if (pastSpan !== null) { i = pastSpan; continue; }
    if (c === "<" && text[i + 1] === "<") {
      if (text[i + 2] === "<") { i += 3; continue; } // `<<<` here-string: no body
      return { next: i, unparseable: false };
    }
    i++;
  }
  return { next: limit, unparseable: false };
}

/** Substitution bodies inside an UNQUOTED heredoc body. Quote characters are
 *  literal data there, so openers are found quote-INSENSITIVELY (only `\`
 *  escapes `$` and `` ` `` — verified against bash); the closing `)`/backtick
 *  is still found with the quote-aware closers because the inside of a
 *  substitution is a real command context again. `opaque` is the body as the
 *  reading program receives it: each substitution replaced by its output. */
function scanHeredocBodySubstitutions(body: string): BodySubstitutions {
  const found: string[] = [];
  let opaque = "";
  let from = 0;
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (c === "\\") { i++; continue; }
    const span = commandSubstitutionAt(body, i);
    if (span === null) continue;
    if (span.close === -1) return { bodies: found, unclosed: true, opaque: opaque + body.slice(from) };
    found.push(body.slice(span.bodyStart, span.close));
    opaque += body.slice(from, i) + OPAQUE_OUTPUT;
    from = span.close + 1;
    i = span.close;
  }
  return { bodies: found, unclosed: false, opaque: opaque + body.slice(from) };
}
