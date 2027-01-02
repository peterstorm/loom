/**
 * The simple-command layer of the shell grammar: how one segment of a command
 * line resolves to the command it runs and whether it can write a file.
 *
 *  - commandWords / splitFusedRedirect / unquote — the simple-command
 *    tokenizer feeding analyzeCommandHead; treats `( ) { }` as standalone
 *    tokens so compound syntax never hides a head.
 *  - redirectIn — the one parse of a word's redirect, for the head walk and
 *    for core/shell-redirects.
 *  - analyzeCommandHead — the head walker. The caller names the cut its
 *    argument words are read in (`WordCut`: `head-judgment` or
 *    `as-bash-splits`), and the cut travels with the words.
 *  - resolvedInterpreter / resolvedCommand — the wrapper unwrap (`sudo`,
 *    `env`, `timeout`, …) to the command a wrapper actually launches;
 *    resolvedCommand keeps an analyzed command's cut.
 *  - hasReadOnlyHead — one half of "this segment cannot write a file": a
 *    head from READ_ONLY_STATE_COMMANDS (the other half, no output redirect
 *    except an fd dup or the exact stderr discard, is core/shell-redirects).
 *    Where a segment moves the shell is core/shell-directory-moves, built on
 *    the head walker here.
 *  - pipeChains / placedPipeChains — segments grouped into pipe-chains, the
 *    trust unit a guard judges together (placed: with the separators around
 *    each segment, which say whether and where it runs); viewedPipeChains
 *    cuts a line's substitution views once and gives each segment both.
 *
 * Pure. Extracted from core/guard-state-file so every Bash guard (the
 * state-file guard, the subagent authority guard) judges commands through ONE
 * grammar; tests/core/guard-state-file-walkers.test.ts pins its contracts.
 */

import { append } from "./append";
import { COMMAND_WRAPPERS, READ_ONLY_STATE_COMMANDS } from "./tool-vocabulary";
import { isReadOnlyAwkInvocation } from "./read-only-awk";
import { FILTER_INERT_ENVIRONMENT, isReadOnlyFilterInvocation } from "./read-only-filters";
import { GH_INERT_ENVIRONMENT, isReadOnlyGhInvocation } from "./read-only-gh";
import { isReadOnlyGitInvocation } from "./read-only-git";
import { decodeAnsiC } from "./shell-ansi-c";
import { plainReading, REDIRECT_DESCRIPTOR } from "./shell-line-lexer";
import { CONTINUE, halt, scanUnquoted, skip } from "./shell-quoting";
import { collapseVariants, hasRuntimePart, literalSpelling, PARSED_COST, spend, type ReadingBudget } from "./shell-match-views";
import { namesLongOption } from "./option-words";
import type { RenderedBodies, SubstitutionViews } from "./shell-substitution";
import {
  splitCommandSegmentsWithOps,
  stripComment,
  stripEnvPrefix,
  type SegmentOp,
} from "./shell-command";

/** Strip one layer of surrounding quotes from a token (`"…"` / `'…'`). */
export function unquote(token: string): string {
  const first = token[0];
  if ((first === '"' || first === "'") && token.endsWith(first) && token.length >= 2) {
    return token.slice(1, -1);
  }
  return token;
}

/** A quoted span or an escape of a word: what `'…'`, `$'…'`, `"…"` or a backslash holds, in that order. */
const QUOTED_UNIT = /'([^']*)'|\$'((?:[^'\\]|\\[^])*)'|\$?"((?:[^"\\]|\\[^])*)"|\\([^])/g;

/**
 * The text of `word` once bash has removed its quotes, every expansion in it left as written: what a shell receives
 * as its program (`bash -c "echo \"it's\""` runs `echo "it's"`), and the NAME that a command's first word is looked up by
 * (`\loom`, `l\oom` and `"rm"` are `loom` and `rm`). Every judgment of a head in this module reads the name so, since a
 * quote or an escape that stays in it hides it, wherever in the word it stands. `unquote` takes one pair of quotes off.
 */
export const withoutQuotes = (word: string): string =>
  word.replace(QUOTED_UNIT, (_, literal?: string, ansi?: string, double?: string, escaped?: string) => {
    if (ansi !== undefined) return decodeAnsiC(ansi);
    if (double !== undefined) return double.replace(/\\([$`"\\\n])/g, (_unit, kept: string) => (kept === "\n" ? "" : kept));
    return literal ?? (escaped === "\n" ? "" : escaped ?? "");
  });

/** The words `eval` runs of those it is given: a `--` before them ends its options. */
export const evaluatedWords = (words: readonly string[]): readonly string[] =>
  words.length > 0 && withoutQuotes(words[0]) === "--" ? words.slice(1) : words;

/** `eval`'s program: its words, each without its quotes, joined. */
export const evaluatedText = (words: readonly string[]): string => evaluatedWords(words).map(withoutQuotes).join(" ");

/**
 * Does the segment write no local file and run no program, by its head? Either
 * a read-only head (READ_ONLY_STATE_COMMANDS) or a read-only git/gh invocation
 * (`isReadOnlySubcommandInvocation`). Exact-name
 * membership (no basename resolution — `./cat` must not inherit `cat`'s
 * trust), after env-prefix stripping so `CI=1 jq …` matches. A pure
 * assignment (`F=active_task_graph.json`) strips to an empty head and
 * therefore fails the check: binding a guarded path to a variable is the
 * seed of every cross-segment indirection, and a read never needs it.
 *
 * The head is the segment's LITERAL first shell word, resolved to a name by
 * the same rule analyzeCommandHead applies (withoutQuotes), so an escaped read
 * (`\cat`) is judged as the command bash runs. It deliberately does NOT walk
 * past compound syntax the way analyzeCommandHead does: that walker
 * over-resolves on purpose (finding MORE interpreters is its fail-closed
 * direction), and an allowlist must under-resolve. Skipping a function-
 * definition prefix would read `cat() { rm <state>` — a definition whose body
 * is the write — as a `cat` read; skipping `(`/`{`/`!` would trust what the
 * compound wraps. Any such head is simply not read-only.
 */
export function hasReadOnlyHead(segment: string, spell: WordSpelling): boolean {
  const head = shellWords(stripEnvPrefix(segment))[0];
  return head !== undefined && (READ_ONLY_STATE_COMMANDS.has(withoutQuotes(head)) || isReadOnlySubcommandInvocation(segment, spell));
}

/** The caller's static spelling of one word, or null when it has none: a decision's own spends from its budget (`spellingWithin`). */
type WordSpelling = (word: string) => string | null;

/**
 * One audited read-only classifier: the environment names its command may be
 * prefixed with (a name outside the set may make it write or run), and its
 * verdict on the command's words after that prefix. Each entry prepares its
 * own words, so no entry can be paired with another's spelling.
 */
type ReadOnlyClassifier = Readonly<{
  environment: ReadonlySet<string>;
  reads: (words: readonly string[], spell: WordSpelling) => boolean;
}>;

/** A classifier judging each word as the caller spells it. */
const asSpelledByCaller =
  (classify: (spellings: readonly (string | null)[]) => boolean) =>
  (words: readonly string[], spell: WordSpelling): boolean =>
    classify(words.map(spell));

/** awk reads each word by its literal value, with redirections removed: its
 *  program is single-quoted text holding `$1`, which a static spelling
 *  refuses, and a redirect is no awk operand (the guards judge redirects on
 *  their own). A word the caller could pin has no literal value here. */
const readsAwkLiterally = (words: readonly string[]): boolean =>
  isReadOnlyAwkInvocation(withoutRedirects(words).map(literalSpelling));

/** Each classifier owns its prefix rule: none for git (`GIT_EXTERNAL_DIFF=…`
 *  runs a program), credentials and host for gh (its pager, browser and editor
 *  variables run programs), the locale for the filters (`TMPDIR` is where
 *  `sort` spills) and for awk (AWKPATH and AWKLIBPATH name the programs and
 *  extensions it loads). */
const READ_ONLY_CLASSIFIERS: readonly ReadOnlyClassifier[] = [
  { environment: new Set<string>(), reads: asSpelledByCaller(isReadOnlyGitInvocation) },
  { environment: GH_INERT_ENVIRONMENT, reads: asSpelledByCaller(isReadOnlyGhInvocation) },
  { environment: FILTER_INERT_ENVIRONMENT, reads: asSpelledByCaller(isReadOnlyFilterInvocation) },
  { environment: FILTER_INERT_ENVIRONMENT, reads: readsAwkLiterally },
];

/** A command's words without its redirections: an operator word and the
 *  target after it, and a word fused with its target (`2>/dev/null`, `<in`). A
 *  redirect glued to a word (`helper>/dev/null`, `-c>`) keeps the word before
 *  the redirect and, when the operand is a separate word, skips that word too. */
function withoutRedirects(words: readonly string[]): readonly string[] {
  const kept: string[] = [];
  for (let index = 0; index < words.length;) {
    const parsed = redirectsInWord(words[index]);
    if (parsed === null) {
      kept.push(words[index]);
      index++;
      continue;
    }
    if (parsed.before !== "") kept.push(parsed.before);
    index += parsed.redirects.at(-1)?.inline === "" ? 2 : 1;
  }
  return kept;
}

/** The names a run of `NAME=value` words assigns. */
const assignmentNames = (words: readonly string[]): readonly string[] =>
  words.map((word) => word.slice(0, word.indexOf("=")));

/**
 * Is the segment a `git`, `gh`, `sort`, `uniq`, `find` or `awk` invocation
 * that writes no local file and runs no program? Every word after the
 * environment prefix is judged by one static spelling (a word the shell could
 * complete into an option at runtime is not admitted), the prefix by the
 * classifier's own environment set, and the verdict is the audited
 * classifier's: `isReadOnlyGitInvocation` (#177), `isReadOnlyGhInvocation`,
 * `isReadOnlyFilterInvocation` (#216) or `isReadOnlyAwkInvocation` (#282).
 * git, gh and the filters read each word under `spell`: the state guard spells
 * words as written (`spellingWithin`); the subagent authority guard first pins
 * the values its line binds. awk reads each word literally (`readsAwkLiterally`).
 */
export function isReadOnlySubcommandInvocation(segment: string, spell: WordSpelling): boolean {
  const line = stripComment(segment).trim();
  const raw = shellWords(line);
  const prefixLength = raw.length - shellWords(stripEnvPrefix(line)).length;
  const words = raw.slice(prefixLength);
  if (words.length === 0) return false;
  const prefixNames = assignmentNames(raw.slice(0, prefixLength));
  return READ_ONLY_CLASSIFIERS.some(({ environment, reads }) =>
    prefixNames.every((name) => environment.has(name)) && reads(words, spell));
}

/** Names the shell itself reads: assigning one changes where `~`, `cd`, a
 *  command or a word resolves, so a guard never treats its assignment as inert. */
export const SHELL_STATE_NAMES: ReadonlySet<string> = new Set([
  "HOME", "CDPATH", "PWD", "OLDPWD", "PATH", "ENV", "BASH_ENV", "IFS", "SHELLOPTS", "BASHOPTS",
  "GLOBIGNORE", "DIRSTACK", "BASH_XTRACEFD", "PROMPT_COMMAND", "PS4",
]);

/** Names bash sets itself, whatever the environment or a line gives them: the
 *  working directory and its predecessor, the nesting level, word splitting,
 *  and the dynamic and informational variables. */
const SHELL_SET_NAMES: ReadonlySet<string> = new Set([
  "PWD", "OLDPWD", "SHLVL", "_", "IFS", "SHELLOPTS", "PPID", "UID", "EUID", "GROUPS", "RANDOM", "SRANDOM",
  "SECONDS", "LINENO", "EPOCHSECONDS", "EPOCHREALTIME", "HISTCMD", "OPTIND", "OPTARG", "REPLY", "PIPESTATUS",
  "DIRSTACK", "FUNCNAME", "HOSTNAME", "HOSTTYPE", "MACHTYPE", "OSTYPE",
]);

/** Does bash set `name` itself? It sets every `BASH…` name too. */
export const isSetByShell = (name: string): boolean => SHELL_SET_NAMES.has(name) || name.startsWith("BASH");

/** `text` as a pattern matching exactly itself, every regex metacharacter escaped. */
export const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** May `text` set `name` — an assignment, an `export`, a `read`/`printf -v`
 *  target, an indirection naming it? Any mention but a plain `$name` /
 *  `${name}` read counts. */
export function mayRebind(text: string, name: string): boolean {
  const literal = escapeRegExp(name);
  return new RegExp(`(?<![A-Za-z0-9_$])${literal}(?![A-Za-z0-9_])`).test(text.replace(new RegExp(`\\$\\{${literal}\\}`, "g"), ""));
}

/** Builtins that rebind a command name (`hash`, `alias`, `enable`), run a file
 *  in this shell that may (`source`, `.`), or run shell text later in this
 *  shell (`trap` before a command, `mapfile -C` per line read). */
const REBINDING_HEADS: ReadonlySet<string> = new Set(["hash", "alias", "enable", "source", ".", "trap", "mapfile", "readarray"]);

/** Variables that decide which program a command name runs, or inject code
 *  into every program: the search path, bash's command and alias tables, the
 *  dynamic loaders' preload and search variables, and bun's own options (its
 *  `--preload` among them). */
const RESOLUTION_VARIABLES: readonly string[] = ["PATH", "BASH_CMDS", "BASH_ALIASES"];
const LOADER_VARIABLE = /(?<![A-Za-z0-9_$])(?:(?:LD|DYLD)_[A-Z_]+|BUN_OPTIONS)/;

/** How deep a literal `eval` is followed into the text it runs; deeper fails closed. */
export const MAX_EVAL_DEPTH = 4;

/**
 * May `text` set a variable whose name the guard does not see written: a
 * builtin that assigns a name it is given (`read "$n"`, `printf -v`,
 * `declare`, `export`, …), `eval`, a sourced file, arithmetic?
 */
export const mayBindUnseenName = (text: string): boolean => RUNTIME_NAMED_BINDING.test(text);

const RUNTIME_NAMED_BINDING =
  /(?:^|[;&|(`\n{!]|\$\(|\b(?:then|do|else|elif|if|while|until|time|command|builtin)\s)\s*(?:eval|source|\.|read|mapfile|readarray|printf|declare|typeset|local|export|readonly|let|getopts|unset)(?=[\s;&|)]|$)|\(\(/;

/**
 * May a command name on this line run something other than the program it
 * names (loom#216)? Judged per segment by the command each one runs, as the
 * head walker resolves it (`analyzeCommandHead`: behind reserved words, case
 * patterns, assignment prefixes, quotes and backslashes; then behind
 * `command`, `builtin`, `time` and the other wrappers):
 *
 * - a rebinding builtin (`REBINDING_HEADS`) or a function definition
 *   (`name()`, `name ( )`, `function name`, with any compound body);
 * - an `eval` of runtime-built text, or of literal text that does either;
 * - in any spelling bash may give the line (`collapseVariants`), a mention of
 *   `PATH`, `BASH_CMDS` or `BASH_ALIASES` other than a plain read, or of an
 *   `LD_*`/`DYLD_*` variable.
 *
 * On such a line no guard trusts a head by its name: `cat(){ rm "$1"; }; cat
 * <state>` is not a read. The one rule both Bash guards apply. A line the
 * `budget` does not hold may do so too.
 */
export function commandNamesRebound(line: string, budget: ReadingBudget): boolean {
  return reboundAt(line, 0, budget);
}

/** A line of its own, as written or in its plain spelling; one that bash may not parse, or whose words are not all known, may
 *  do anything. */
function reboundAt(line: string, depth: number, budget: ReadingBudget): boolean {
  if (!spend(budget, line.length * PARSED_COST)) return true;
  const plain = plainReading(line);
  return plain.kind !== "readable" || readingRebinds(line, depth, budget) || (plain.text !== line && readingRebinds(plain.text, depth, budget));
}

function readingRebinds(line: string, depth: number, budget: ReadingBudget): boolean {
  if (depth > MAX_EVAL_DEPTH) return true;
  const views = collapseVariants(line, budget);
  if (views === null) return true;
  const resolutionChanged = [line, ...views].some((text) =>
    RESOLUTION_VARIABLES.some((name) => mayRebind(text, name)) || LOADER_VARIABLE.test(text));
  return resolutionChanged || pipeChains(line).flat().some((segment) => segmentRebinds(segment, depth, budget));
}

/** Does this one simple command rebind a command name, or run text that may? */
function segmentRebinds(segment: string, depth: number, budget: ReadingBudget): boolean {
  if (definesFunction(commandWords(withoutReservedWords(segment)))) return true;
  const analyzed = analyzeCommandHead(segment, "head-judgment");
  if (analyzed === null) return false;
  const { head, args } = resolvedCommand(analyzed) ?? analyzed;
  if (REBINDING_HEADS.has(head)) return true;
  if (head !== "eval") return false;
  const words = analyzeCommandHead(segment, "as-bash-splits");
  const received = words === null ? "" : evaluatedText((resolvedCommand(words) ?? words).args);
  return [...new Set([evaluatedWords(args).join(" "), received])].some((program) => hasRuntimePart(program) || reboundAt(program, depth + 1, budget));
}

/** A name word directly followed by `(` `)` (`cat()`, `cat ( )`), or the
 *  `function` keyword at the head: a function definition, whatever its body. */
const definesFunction = (words: readonly string[]): boolean =>
  unquote(words[0] ?? "") === "function" ||
  words.some((word, index) => words[index + 1] === "(" && words[index + 2] === ")" && /^[\\A-Za-z_][\\\w.:-]*$/.test(word));

/** Reserved words that open or continue a compound command; the command after one is still judged. */
const LEADING_RESERVED = /^(?:if|then|else|elif|while|until|do|!|\{)(?=\s|$)\s*/;
/** Reserved words that close a compound; whatever follows one is redirect syntax or nothing. */
const CLOSING_RESERVED = /^(?:done|fi|\})(?=\s|$|[<>])\s*/;

/** What opens the definition of a function, or of one in another, up to its body: `g() `, `function g `. */
const DEFINITION = /^\s*(?:(?:function\s+[^\s(){}]+(?:\s*\(\s*\))?|[^\s(){}]+\s*\(\s*\))\s*)+/;

/** A segment without its comment and without any of `openings` before its command, however many stand there. */
function withoutOpenings(segment: string, openings: readonly RegExp[]): string {
  let rest = stripComment(segment).trim();
  for (;;) {
    const next = openings.reduce((text, opening) => text.replace(opening, ""), rest);
    if (next === rest) return rest;
    rest = next;
  }
}

/**
 * A segment with the reserved words around its command removed: `do cat "$f"`
 * is `cat "$f"`, `if grep -q x f` is `grep -q x f`, `done > out` is `> out`.
 * Never a function-definition prefix (`cat() { rm …` keeps its head); a line
 * holding one is refused by `commandNamesRebound`.
 */
export const withoutReservedWords = (segment: string): string => withoutOpenings(segment, [LEADING_RESERVED, CLOSING_RESERVED]);

/** The command of a segment behind its reserved words and each definition of a function it opens: `f() { sh` runs `sh` when
 *  `f` is called, and so does `f() { g() { sh`. */
export const calledCommand = (segment: string): string => withoutOpenings(segment, [LEADING_RESERVED, CLOSING_RESERVED, DEFINITION]);

/** `segment` without the definition its command opens: `g() { sh` runs `sh` when it is called. */
export const withoutDefinition = (segment: string): string => segment.replace(DEFINITION, "");

/** A shell variable name. */
const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** The header of a `for` loop: the name it binds and the words whose values it takes in turn. */
export type LoopHeader = Readonly<{ name: string; values: readonly string[] }>;

/** A segment's shell words as a `for NAME [in WORDS]` header, or null for any
 *  other segment (an arithmetic `for ((…))` included). */
export function loopHeader(words: readonly string[]): LoopHeader | null {
  const name = words[1];
  if (words[0] !== "for" || name === undefined || !NAME.test(name)) return null;
  if (words.length === 2) return { name, values: [] };
  return words[2] === "in" ? { name, values: words.slice(3) } : null;
}

/**
 * The variable names a segment binds when binding is all it does, else null:
 * only `NAME=value` words (`F=a G="b c"`), `for NAME [in WORDS]`, or
 * `read [-r] [-s] NAME…`. Such a segment writes no file; what it binds may
 * reach a write elsewhere on its line, which a guard judges there.
 */
export function bindingNames(segment: string): readonly string[] | null {
  const line = stripComment(segment).trim();
  if (line === "") return null;
  if (stripEnvPrefix(line).trim() === "") {
    return shellWords(line).map((word) => word.slice(0, word.indexOf("=")));
  }
  const words = shellWords(line);
  const loop = loopHeader(words);
  if (loop !== null) return [loop.name];
  if (words[0] === "read") {
    const names = words.slice(1).filter((word) => word !== "-r" && word !== "-s");
    return names.length > 0 && names.every((word) => NAME.test(word)) ? names : null;
  }
  return null;
}

/**
 * Is the segment, once its compound syntax is removed, only redirects — the
 * `done > out` or `} < in` that closes a compound command?
 */
export const isRedirectsOnly = (text: string): boolean => withoutRedirects(commandWords(text)).length === 0;

/**
 * One simple command of a pipe-chain with the separators around it. The one
 * before decides WHETHER it runs (`&&` only after a success, `||` only after a
 * failure); the one after decides WHERE its effects land — a segment followed
 * by `|` or `&` runs in a subshell of its own, so a `cd` there moves nothing.
 * Null at either end of the line. `start` is where `text` starts in the line,
 * so the same span of an aligned rendering of the line is the same segment
 * (`viewedPipeChains`).
 */
export type PlacedSegment = Readonly<{ text: string; start: number; opBefore: SegmentOp | null; opAfter: SegmentOp | null }>;

/** A segment of a line's opaque view (`SubstitutionViews`), with its known
 *  view: the same span of the known text. */
export type ViewedSegment = PlacedSegment & Readonly<{ known: string }>;

/**
 * A line's one cut, made on its opaque view, each segment with its known view
 * (core/shell-substitution `substitutionViews`). The views are cut here, from
 * their own opaque text, so a segment is only ever read against the views it
 * was cut from; their equal length (checked where they are made) makes each
 * segment's span of the known text total.
 */
export const viewedPipeChains = (views: SubstitutionViews): readonly (readonly ViewedSegment[])[] =>
  placedPipeChains(views.opaque).map((chain) =>
    chain.map((segment) => ({ ...segment, known: views.known.slice(segment.start, segment.start + segment.text.length) })));

/** Segments grouped into pipe-chains, each with its separators: `|` links
 *  segments into one chain (data flows through it), every other separator
 *  starts a new chain. Empty segments drop out; a trailing `&` still marks the
 *  segment before it. */
export function placedPipeChains(command: string): readonly (readonly PlacedSegment[])[] {
  const segments = splitCommandSegmentsWithOps(command);
  const chains: PlacedSegment[][] = [];
  segments.forEach(({ text, start, opBefore }, index) => {
    const uncommented = stripComment(text);
    const leading = uncommented.length - uncommented.trimStart().length;
    const placed = { text: uncommented.trim(), start: start + leading, opBefore, opAfter: segments[index + 1]?.opBefore ?? null };
    if (opBefore === "|" && chains.length > 0) chains[chains.length - 1].push(placed);
    else chains.push([placed]);
  });
  return chains.map((chain) => chain.filter(({ text }) => text !== "")).filter((chain) => chain.length > 0);
}

/** A segment with the text of each substitution that stands in it, in order. */
export type SegmentWithBodies = Readonly<{ text: string; bodies: readonly string[] }>;

/**
 * Each segment of `chains`, which are in the order of the text they were cut
 * from, with its own of that text's substitutions. One that stands in no
 * segment, in a comment, is `unplaced`.
 */
export function placeBodies<Segment extends Pick<PlacedSegment, "text" | "start">>(
  chains: readonly (readonly Segment[])[],
  { bodies, starts }: Pick<RenderedBodies, "bodies" | "starts">,
): Readonly<{ chains: readonly (readonly (Segment & SegmentWithBodies)[])[]; unplaced: readonly string[] }> {
  const unplaced: string[] = [];
  let next = 0;
  /** The substitutions still to place that start before `end`. */
  const takeUntil = (end: number): readonly string[] => {
    const from = next;
    while (next < starts.length && starts[next] < end) next++;
    return bodies.slice(from, next);
  };
  const placed = chains.map((chain) => chain.map((segment) => {
    append(unplaced, takeUntil(segment.start));
    return { ...segment, bodies: takeUntil(segment.start + segment.text.length) };
  }));
  return { chains: placed, unplaced: [...unplaced, ...takeUntil(Infinity)] };
}

/** Segment texts grouped into pipe-chains (`placedPipeChains` without the separators). */
export function pipeChains(command: string): string[][] {
  return placedPipeChains(command).map((chain) => chain.map(({ text }) => text));
}

export const headBase = (token: string): string => {
  const base = token.slice(token.lastIndexOf("/") + 1);
  return base.length > 0 && base !== "." && base !== ".." ? base : token;
};

/** Wrapper options that CONSUME the next token, so it must not be mistaken
 *  for the wrapped command (`sudo -u root bash`, `timeout -s KILL 5 bash`).
 *  BOOLEAN flags are deliberately ABSENT from this table: `sudo -S` (read
 *  password from stdin), `env -0`/`--null`, `env -v`/`--debug`, and
 *  `watch -d`/`--differences` take no value. Listing one here makes
 *  `unwrapWrapper` swallow the wrapped interpreter (`env -0 bash` → `[]`),
 *  resolution lands off the interpreter set, and a quoted heredoc body is
 *  judged opaque DATA instead of a script — the fail-open direction this
 *  guard exists to close (round-3 reviewer, upheld by the refutation panel).
 *  Boolean flags instead take the plain flag-skip below, leaving the
 *  wrapped command to be resolved as usual. A wrapper with no value-taking
 *  option (`command`, `builtin`, `setsid`, `nohup`) has no row: `COMMAND_WRAPPERS`
 *  is the closed set of wrappers, and a missing row means "consumes nothing". */
const WRAPPER_FLAG_ARGS: Readonly<Record<string, readonly string[]>> = {
  sudo: ["-u", "-g", "-C", "-p", "-T", "-R", "-r", "-D"],
  timeout: ["-s", "-k", "--signal", "--kill-after"],
  nice: ["-n"],
  stdbuf: ["-i", "-o", "-e"],
  taskset: ["-c", "-p"],
  ionice: ["-c", "-n", "-p"],
  chrt: ["-p"],
  watch: ["-n"],
  exec: ["-a", "-c"],
  env: ["-u", "--unset", "-C", "--chdir", "--argv0", "-S", "--split-string"],
  // `time -p cmd` (bash keyword and /usr/bin/time): `-f`/`-o` take a value.
  time: ["-f", "--format", "-o", "--output"],
};

/** The short option with which a launcher runs its command in another
 *  directory (`env -C DIR`, `sudo -D DIR`); both also spell it `--chdir`. */
const LAUNCHER_DIRECTORY_OPTION: Readonly<Record<string, string>> = { env: "C", sudo: "D" };
const LONG_DIRECTORY_OPTION = "--chdir";

/** One wrapper unwrapped: the wrapped command's tokens, and the directories its
 *  own directory options name. */
type Unwrapped = Readonly<{ tokens: readonly string[] }> & Pick<ResolvedCommand, "directories">;

/** A bundle of short `env` options that ends in `-S`; `-u`, `-C` and `-a` take what is fused to them. */
const SPLIT_BUNDLE = /^-[^-CuaS]*S/;

/** What is fused to the option with which `env` splits text into a command line (`-S`, `-iS…`, `--split-string=…` and
 *  every abbreviation of it), empty when that text is the next word, or null when `word` is another word. */
function splitOptionValue(word: string): string | null {
  const bundle = SPLIT_BUNDLE.exec(word)?.[0];
  if (bundle !== undefined) return word.slice(bundle.length);
  return namesLongOption(word, ["split-string"]) ? word.slice(2).split("=").slice(1).join("=") : null;
}

/**
 * The command line that the first `env -S` among a command's `words` splits, as env receives it, with the words after it;
 * null without one. An `env` counts wherever it stands, since a command that no list knows may run its operands
 * (`flock l env -S '…'`), and an operand may be called `env` too (`chroot /env env -S '…'`). A second `env -S` is a part of
 * that command line, and is found when it is read. Each word is looked at once.
 */
/** One `env` option word and how many words it takes, or null for a word that is no option. GNU env admits bundled
 *  short options (`-vu`, `-iC`), `-a`, and abbreviated long options (`--u`, `--c`); a value fused into the word takes
 *  no following word. `directory` is the value of `-C`/`--chdir`, null when it cannot be read. */
type EnvOption = Readonly<{ width: 1 | 2; directory?: Readonly<{ value: string | null; fused: boolean }> }>;

function envOption(word: string, next: string | undefined): EnvOption | null {
  if (word === "--" || word === "-" || !word.startsWith("-")) return null;
  if (word.startsWith("--")) {
    const equals = word.indexOf("=");
    const hasValue = equals !== -1;
    const value = hasValue ? word.slice(equals + 1) : null;
    if (word.slice(2, equals === -1 ? undefined : equals) === "") return null;
    if (namesLongOption(word, ["chdir"])) {
      return hasValue ? { width: 1, directory: { value, fused: true } } : { width: 2, directory: { value: next ?? null, fused: false } };
    }
    if (namesLongOption(word, ["unset", "argv0", "split-string"])) return hasValue ? { width: 1 } : { width: 2 };
    return { width: 1 };
  }
  const body = word.slice(1);
  for (let index = 0; index < body.length; index++) {
    const letter = body[index];
    if (letter === "u" || letter === "C" || letter === "a") {
      const rest = body.slice(index + 1);
      if (letter === "C") {
        if (rest !== "") return { width: 1, directory: { value: index === 0 ? rest : null, fused: true } };
        return { width: 2, directory: { value: index === 0 ? next ?? null : null, fused: false } };
      }
      return rest === "" ? { width: 2 } : { width: 1 };
    }
  }
  return { width: 1 };
}

/**
 * The command line that the first `env -S` among a command's `words` splits, as env receives it, with the words after it;
 * null without one. An `env` counts wherever it stands, since a command that no list knows may run its operands
 * (`flock l env -S '…'`), and an operand may be called `env` too (`chroot /env env -S '…'`). A second `env -S` is a part of
 * that command line, and is found when it is read. Each word is looked at once.
 */
export function envSplitText(words: readonly string[]): string | null {
  const plain = words.map(withoutQuotes);
  let readsOptions = false;
  for (let at = 0; at < plain.length; at++) {
    const word = plain[at] ?? "";
    if (headBase(word) === "env") {
      readsOptions = true;
      continue;
    }
    if (!readsOptions) continue;
    if (word === "--") {
      readsOptions = false;
      continue;
    }
    if (ASSIGNMENT_WORD.test(word)) continue;
    if (word === "-" || !word.startsWith("-")) {
      readsOptions = false;
      continue;
    }
    const fused = splitOptionValue(word);
    if (fused !== null) return [fused, ...plain.slice(at + 1)].join(" ").trim();
    const option = envOption(word, plain[at + 1]);
    if (option === null) readsOptions = false;
    else if (option.width === 2) at++;
  }
  return null;
}

/** The directory a launcher's option word names (`-C DIR`, `-CDIR`,
 *  `--chdir DIR`, `--chdir=DIR`), how many words it takes, or null when the
 *  word is no directory option of `head`. */
function directoryOption(head: string, word: string, next: string | undefined): Readonly<{ directory: string | null; width: number }> | null {
  const letter = LAUNCHER_DIRECTORY_OPTION[head];
  if (letter === undefined) return null;
  if (word === `-${letter}` || word === LONG_DIRECTORY_OPTION) return { directory: next ?? null, width: 2 };
  if (word.startsWith(`${LONG_DIRECTORY_OPTION}=`)) return { directory: word.slice(LONG_DIRECTORY_OPTION.length + 1), width: 1 };
  if (word.startsWith(`-${letter}`)) return { directory: word.slice(2), width: 1 };
  return /^-[A-Za-z]+$/.test(word) && word.includes(letter) ? { directory: null, width: 1 } : null;
}

/** Take one `env` option word, recording a directory it names: the words it takes, or null when it is no option. */
function consumeEnvOption(
  normalized: string,
  next: string | undefined,
  written: string,
  t: string,
  directories: (string | null)[],
): 1 | 2 | null {
  const option = envOption(normalized, next);
  if (option === null) return null;
  if (option.directory !== undefined) {
    // A value fused into a quoted option word (`"-Cdir"`) lost its quoting with the option's: the guard cannot spell it as written.
    directories.push(option.directory.fused && written !== t ? null : option.directory.value);
  }
  return option.width;
}

/** Unwrap one leading wrapper: skip its options (and option arguments) and
 *  return the wrapped command's tokens, or null when `tokens` does not
 *  START with a recognized wrapper. `env -S 'cmd…'` re-splits the option
 *  value as a command line. */
function unwrapWrapper(tokens: readonly string[]): Unwrapped | null {
  const head = headBase(withoutQuotes(tokens[0] ?? ""));
  if (!COMMAND_WRAPPERS.has(head)) return null;
  const consume = WRAPPER_FLAG_ARGS[head] ?? [];
  const directories: (string | null)[] = [];
  let i = 1;
  while (i < tokens.length) {
    // Options are matched after quote removal (`env "-C" d` is `env -C d`);
    // the words returned are as the caller passed them.
    const written = tokens[i] as string;
    const t = unquote(written);
    if (t === "--") { i++; break; }
    const normalized = head === "env" ? withoutQuotes(written) : t;
    const fused = head === "env" ? splitOptionValue(normalized) : null;
    if (fused !== null) {
      // `env -S 'bash -c …'` / `env --split-string '…'`: the option VALUE is
      // the whole command line, so it must be re-split. Split-string is an
      // ENV semantic — `sudo -S` (read password from stdin) is a BOOLEAN
      // flag: it is not in WRAPPER_FLAG_ARGS above, so it takes the flag-skip
      // and the following token is the wrapped command, not its value. env,
      // not bash, splits that value, so it is split the same way whichever
      // cut (`WordCut`) the words it came from were read in.
      const after = tokens.slice(i + 1);
      return {
        tokens: [fused, ...after.map(unquote)].join(" ").split(/\s+/).filter((w) => w !== ""),
        directories,
      };
    }
    if (head === "env") {
      const width = consumeEnvOption(normalized, tokens[i + 1], written, t, directories);
      if (width !== null) { i += width; continue; }
    }
    const directory = directoryOption(head, t, tokens[i + 1]);
    if (directory !== null) {
      // A value fused into a quoted option word (`"-Cdir"`) lost its quoting
      // with the option's: the guard cannot spell it as written.
      directories.push(directory.width === 2 || written === t ? directory.directory : null);
      i += directory.width;
      continue;
    }
    if (t.startsWith("-") && consume.includes(t)) { i += 2; continue; }
    if (t.startsWith("-")) { i++; continue; }
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) { i++; continue; } // `sudo VAR=1 bash`
    // Positional (non-option) arguments of specific wrappers: `timeout 5
    // cmd` and `nice 5 cmd` take the value BEFORE the wrapped command.
    if (head === "timeout" && /^\d+(?:\.\d+)?[smhd]?$/.test(t)) { i++; continue; }
    if (head === "nice" && /^-?\d+$/.test(t)) { i++; continue; }
    break;
  }
  return { tokens: tokens.slice(i), directories };
}

/** A command resolved through its wrapper chain: the program it runs, and
 *  the directories the chain's launcher options run it in. */
export type ResolvedCommand = Readonly<{
  head: string;
  args: readonly string[];
  /** Each directory a launcher option of the chain names, in order (`env -C
   *  DIR`, `sudo -D DIR`, `--chdir`); null for one the guard cannot read (a
   *  cluster such as `-iC`, an option with no value, a value fused into a
   *  quoted option word). */
  directories: readonly (string | null)[];
}>;

/** Resolve a simple command's head through the wrapper chain to the
 *  interpreter it actually runs, or null when the chain does not land on a
 *  recognized head. Same unwrap the heredoc stdin verdicts use — exposed
 *  so the inline-program checks (`inlinePrograms`, variable detection,
 *  stdin-inheritance recursion) apply to the RESOLVED interpreter rather
 *  than the wrapper that merely fronted it (`sudo bash -c 'sh'`,
 *  `env -S 'bash -c "sh"'`). A launcher's directory option (`env -C DIR`,
 *  `sudo -D DIR`) is returned beside it (`directories`): the program runs
 *  there, not where the shell is. */
export function resolvedInterpreter(head: string, args: readonly string[]): ResolvedCommand | null {
  let tokens: readonly string[] = [head, ...args];
  const directories: (string | null)[] = [];
  for (let guard = 0; guard < 8 && tokens.length > 0; guard++) {
    const unwrapped = unwrapWrapper(tokens);
    if (unwrapped === null || unwrapped.tokens.length === 0) break;
    tokens = unwrapped.tokens;
    directories.push(...unwrapped.directories);
  }
  if (tokens.length === 0) return null;
  // The head may carry a fused redirect when it reached the wrapper chain as
  // an ARG (the analyzeCommandHead head position splits its own word):
  // `sudo bash<<'EOF'` unwraps to head `bash<<EOF`. Split it so the
  // interpreter resolves. (This runs on the unquoted token; a word QUOTED
  // around its operator — a command literally named `bash<<x` — mis-splits
  // to `bash`, which only errs fail-closed: the body is judged as a script.)
  const rawHead = unquote(tokens[0]);
  const split = splitFusedRedirect(rawHead);
  return { head: headBase(withoutQuotes(split?.head ?? rawHead)), args: tokens.slice(1), directories };
}

/**
 * The two cuts of a simple command's argument words. The head walker reads the
 * head once; the words after it are cut one of two ways, each for its own
 * readers:
 *
 *  - `head-judgment`: cut as commandWords cuts them (`(`, `)`, `{` and `}`
 *    stand alone, even fused) with one layer of quotes off. Every judgment of
 *    a command by its head reads it: the wrapper unwrap, interpreters and their
 *    inline programs, executed programs, helpers, rebinding builtins.
 *  - `as-bash-splits`: as written and as bash splits them (shellWords: a
 *    `${…}` span, a brace expansion and a quoted word each stay one word with
 *    their quotes; a subshell's close is cut off). A directory move's operand
 *    is spelled from it (core/shell-directory-moves).
 *
 * Both drop redirect operators with their targets and compound closes. On
 * words that hold no brace, paren or `${…}` span they agree word for word once
 * one quote layer is off (tests/core/shell-command-head-cuts.property.test.ts).
 */
export type WordCut = "head-judgment" | "as-bash-splits";

/** A command's head and its argument words under one cut. The cut travels
 *  with the words, so a reader of one cut cannot be handed the other. */
export type CutCommand<Cut extends WordCut> = Readonly<{ cut: Cut; head: string; args: readonly string[] }>;

/** A simple command as the head walker reads it, under one cut, and whether
 *  an assignment prefix (`X=1 cmd`) steers it. */
export type AnalyzedCommand<Cut extends WordCut> = CutCommand<Cut> & Readonly<{ prefixed: boolean }>;

/**
 * `command` resolved through its wrapper chain (`resolvedInterpreter`), its
 * words still under its cut: the builtin behind `time` or `command -p` reads
 * the same words as the builtin alone. Null when the chain lands on no head.
 */
export function resolvedCommand<Cut extends WordCut>(command: CutCommand<Cut>): (CutCommand<Cut> & Pick<ResolvedCommand, "directories">) | null {
  const resolved = resolvedInterpreter(command.head, command.args);
  return resolved === null ? null : { cut: command.cut, ...resolved };
}

/** A command behind its wrappers, its words as bash splits them. `head` is the program's name; `written` is the word that
 *  names it, with its path, or the name again where the wrapper made the word itself (`env -S`). */
export type SplitCommand = Readonly<{ head: string; written: string; args: readonly string[] }>;

/** The command a segment runs, or null when it runs none. */
export function commandAsSplit(segment: string): SplitCommand | null {
  const analyzed = analyzeCommandHead(segment, "as-bash-splits");
  if (analyzed === null) return null;
  const { head, args } = resolvedCommand(analyzed) ?? analyzed;
  // A wrapper takes words from the front: the program's own word stands right before its arguments.
  const written = [analyzed.head, ...analyzed.args].at(-1 - args.length) ?? head;
  return { head, args, written: headBase(withoutQuotes(written)) === head ? written : head };
}

/** A `NAME=value` word: an assignment — before the head, a prefix of the command. */
export const ASSIGNMENT_WORD = /^[A-Za-z_][A-Za-z0-9_]*=/;

/** Leading words that are compound syntax, never a command head. */
const HEAD_KEYWORDS = new Set([
  "if", "then", "else", "elif", "while", "until", "for", "do", "done",
  "case", "esac", "in", "{", "}", "(", ")", "!", "[[", "((", "function",
]);

/**
 * The shell WORDS of one simple-command slice, as bash splits them before
 * expansion: unquoted whitespace separates, quoted regions and `${…}`
 * parameter spans (including their nested braces) stay inside one word. Unlike
 * commandWords, `{`/`}`/`(`/`)` are NOT split out, so `${RUN}/ledger.json` stays
 * one word whose expansion a guard can model. Built on the one quote scan.
 */
export function shellWords(text: string): readonly string[] {
  // The scan visits only UNQUOTED characters (never a quote or escape), so it
  // records where words are cut; the words are the text between the cuts.
  const separators: number[] = [];
  let braceDepth = 0;
  scanUnquoted<never>(text, 0, (char, index) => {
    if (char === "$" && text[index + 1] === "{") {
      braceDepth++;
      return skip(index + 2);
    }
    if (char === "}" && braceDepth > 0) braceDepth--;
    else if (/\s/.test(char) && braceDepth === 0) separators.push(index);
    return CONTINUE;
  });
  const words: string[] = [];
  let start = 0;
  for (const separator of [...separators, text.length]) {
    if (separator > start) words.push(text.slice(start, separator));
    start = separator + 1;
  }
  return words;
}

/** A segment's words as the shell splits them, its comment dropped: the ONE
 *  tokenising every per-segment reading shares. */
export const segmentWords = (segment: string): readonly string[] => shellWords(stripComment(segment).trim());

/**
 * Quote-aware word split of one simple-command slice for HEAD resolution:
 * unquoted `(`/`)`/`{`/`}` are standalone tokens so compound syntax never
 * hides a head (`(bash`, `{ sh`), but for the `{name}` that a redirect opens
 * its descriptor in (`NAMED_DESCRIPTOR`). Quoted regions and escape pairs stay
 * inside their word, verbatim.
 *
 * Why two tokenizers on the one quote scan: shellWords models what a word
 * EXPANDS to, so a `${…}` span with its braces must stay one word
 * (`${RUN}/ledger.json`); commandWords models which word is a COMMAND, so a
 * brace or paren must split even when fused (`{bash`), and `${` gets no
 * special treatment — a head never starts with a parameter span the guard
 * could model anyway. Same quote alphabet and escape rule (scanUnquoted);
 * different cut points.
 */
export function commandWords(text: string): readonly string[] {
  return commandTokens(text).map((token) => token.word);
}

/** One commandWords word and the offset just past it in the text it was cut from. */
type CommandToken = Readonly<{ word: string; end: number }>;

/** The `{name}` of a redirect that opens its descriptor in a variable: the one brace that is part of a word here. */
const NAMED_DESCRIPTOR = /\{[A-Za-z_][A-Za-z0-9_]*\}(?=[<>])/y;

function commandTokens(text: string): readonly CommandToken[] {
  const tokens: CommandToken[] = [];
  let start = 0;
  const cut = (end: number): void => {
    if (end > start) tokens.push({ word: text.slice(start, end), end });
  };
  scanUnquoted<never>(text, 0, (char, index) => {
    NAMED_DESCRIPTOR.lastIndex = index;
    if (/\s/.test(char)) {
      cut(index);
      start = index + 1;
    } else if (start === index && NAMED_DESCRIPTOR.test(text)) {
      return skip(NAMED_DESCRIPTOR.lastIndex);
    } else if (char === "(" || char === ")" || char === "{" || char === "}") {
      cut(index);
      tokens.push({ word: char, end: index + 1 });
      start = index + 1;
    }
    return CONTINUE;
  });
  cut(text.length);
  return tokens;
}

/** `word` up to its first unquoted `)` that closes no `(` opened in it — the
 *  close of a subshell around the command (`(cd x)`), which bash reads as an
 *  operator, never word text. */
export function beforeCloser(word: string): string {
  let depth = 0;
  const at = scanUnquoted<number>(word, 0, (char, index) => {
    if (char === "(") depth++;
    else if (char === ")") {
      if (depth === 0) return halt(index);
      depth--;
    }
    return CONTINUE;
  });
  return at === null ? word : word.slice(0, at);
}

/** First UNQUOTED redirect operator inside a raw word, split off from its
 *  prefix: `bash<<'EOF'` → head `bash` + rest `<<'EOF'`; `2>/dev/null` →
 *  head `2` + rest `>/dev/null`; `2>&1` → head `2` + rest `>&1`. Every
 *  redirect operator starts at an unquoted `<` or `>`, or is `&>`/`&>>`. A
 *  quoted operator (`'a<<b'`) is literal word text and never splits. Returns
 *  null when the word contains no unquoted redirect. */
export function splitFusedRedirect(word: string): { readonly head: string; readonly rest: string } | null {
  const at = scanUnquoted<number>(word, 0, (c, i) =>
    c === "<" || c === ">" || (c === "&" && word[i + 1] === ">") ? halt(i) : CONTINUE);
  return at === null ? null : { head: word.slice(0, at), rest: word.slice(at) };
}

/** Every redirect operator, longest first. */
const REDIRECT_OPERATORS = ["<<<", "<<-", "<<", "&>>", "&>", ">>", ">|", "<>", ">&", "<&", ">", "<"] as const;
export type RedirectOperator = (typeof REDIRECT_OPERATORS)[number];

/**
 * The first redirect of a raw word: `before`, the word it is glued to when that
 * is none of the redirect (`bash` of `bash<<'EOF'`, the `}` of `}<f`); its
 * descriptor, a number or a `{name}`, or empty; its operator; and what the word
 * holds of its operand, empty when that is the next word.
 */
export type WordRedirect = Readonly<{ before: string; fd: string; operator: RedirectOperator; inline: string }>;

/** The redirect operators whose first unquoted character begins a redirect in a word. */
const nextRedirectAt = (word: string, from: number): number | null =>
  scanUnquoted<number>(word, from, (char, index) =>
    char === "<" || char === ">" || (char === "&" && word[index + 1] === ">") ? halt(index) : CONTINUE);

/** Every redirect of a raw word, in order, with the word's prefix before the first. A word can hold several redirects
 *  fused together (`2>/dev/null<<<'x'`): the first is read as the head parse, and every one is read for `redirectOperands`. */
export function redirectsInWord(word: string): Readonly<{ before: string; redirects: readonly WordRedirect[] }> | null {
  const first = nextRedirectAt(word, 0);
  if (first === null) return null;
  const beforeText = word.slice(0, first);
  const redirects: WordRedirect[] = [];
  let at: number | null = first;
  while (at !== null) {
    const rest = word.slice(at);
    const operator = REDIRECT_OPERATORS.find((one) => rest.startsWith(one));
    if (operator === undefined) break;
    const isFirst = at === first;
    const isDescribed = isFirst && !operator.startsWith("&") && REDIRECT_DESCRIPTOR.test(beforeText);
    const afterOperator = at + operator.length;
    const next = nextRedirectAt(word, afterOperator);
    const inline = beforeCloser(word.slice(afterOperator, next ?? word.length));
    redirects.push({
      before: isFirst ? (isDescribed ? "" : beforeText) : "",
      fd: isDescribed ? beforeText : "",
      operator,
      inline,
    });
    at = next;
  }
  return redirects.length === 0 ? null : { before: redirects[0]?.before ?? "", redirects };
}

/** The first redirect of a raw word, or null when it holds none. A quoted `<` or `>` is word text, so
 *  `perl -e '<STDIN>; …'` keeps its program word. */
export function redirectIn(word: string): WordRedirect | null {
  return redirectsInWord(word)?.redirects[0] ?? null;
}

/** How many of `words` the redirect that opens the one at `at` takes, its operand counted: none when no redirect opens it. */
function redirectWords(words: readonly string[], at: number): 0 | 1 | 2 {
  const parsed = redirectsInWord(words[at]);
  if (parsed === null || parsed.before !== "") return 0;
  return parsed.redirects.at(-1)?.inline === "" ? 2 : 1;
}

/** The argument words among the words after a head: redirect operators and
 *  their targets/delimiters are consumed (`<< 'EOF'`, `3>file`, `2>&1`), and
 *  compound-closing `)`/`}` words (or the empty word left where a close was cut
 *  off) are syntax junk, never script-file arguments. */
const argumentWords = (words: readonly string[]): readonly string[] =>
  withoutRedirects(words).filter((word) => word !== "" && word !== ")" && word !== "}");

/** Each cut's argument words of the command whose head is `tokens[at]` of
 *  `text`. Total over WordCut, so a new cut does not compile until it says how
 *  it cuts. */
const ARGUMENT_CUTS: { readonly [Cut in WordCut]: (text: string, tokens: readonly CommandToken[], at: number, skip: number) => readonly string[] } = {
  "head-judgment": (_text, tokens, at, skip) => argumentWords(tokens.slice(at + 1 + skip).map((token) => token.word)).map(unquote),
  "as-bash-splits": (text, tokens, at, skip) => argumentWords(shellWords(text.slice(tokens[at + skip]?.end ?? text.length)).map(beforeCloser)),
};

/** The analyzed command whose head is `tokens[at]` of `text`, its words cut by `cut`; `skip` words after the head are
 *  redirect operands. */
const analyzedCommand = <Cut extends WordCut>(
  cut: Cut,
  head: string,
  text: string,
  tokens: readonly CommandToken[],
  at: number,
  prefixed: boolean,
  skip = 0,
): AnalyzedCommand<Cut> => ({ cut, head: withoutQuotes(head), args: ARGUMENT_CUTS[cut](text, tokens, at, skip), prefixed });

/** How many tokens an assignment word takes: one, and one more for the operand of a redirect glued to it when inline. */
function assignmentTokens(word: string): number {
  const redirect = redirectsInWord(word);
  return 1 + (redirect !== null && redirect.redirects.at(-1)?.inline === "" ? 1 : 0);
}

/** The head token (and remaining argument words, in the cut the caller
 *  names) of a simple-command slice, after comments, env assignments, compound keywords, `case`
 *  words/patterns, and `name()` function-definition prefixes are stripped.
 *  Redirect operators (and their targets/delimiters) are removed from the
 *  args so `<< 'EOF'` never reads as a script-file argument; fused
 *  redirects (`3>file`, `2>&1`, `<<'EOF'`) are dropped whole. A redirect
 *  FUSED INTO the head word (`bash<<'EOF'`) or standing before it
 *  (`2>/dev/null bash<<'EOF'`) is split off so the interpreter resolves
 *  (review finding F1); compound-closing `)`/`}` words are syntax, never
 *  interpreter arguments, and are dropped (F2); `case` patterns — a word
 *  immediately followed by a standalone `)` that has a real word after it —
 *  are skipped with their `)` (F3), while a `)` followed only by redirects
 *  stays a subshell close and does NOT consume its word as a pattern.
 *  `(( … ))` arithmetic is not a command and yields null. An assignment
 *  word anywhere before the head (`X=1 cmd`, `(X=1 cmd`, `if X=1 cmd`) is a
 *  prefix of the command, never its head; `prefixed` says the command has
 *  one. Null when nothing but syntax remains. */
export function analyzeCommandHead<Cut extends WordCut>(segment: string, cut: Cut): AnalyzedCommand<Cut> | null {
  const comment = stripComment(segment).trim();
  const stripped = stripEnvPrefix(comment);
  if (stripped === "") return null;
  let prefixed = stripped !== comment;
  // `(( … ))` is arithmetic/`((`-test syntax, never a command; its internals
  // must not read as a head (`(( bash )) << 'EOF'` stdin is unused).
  if (stripped.replace(/^!\s*/, "").startsWith("((")) return null;
  const tokens = commandTokens(stripped);
  const words = tokens.map((token) => token.word);
  let i = 0;
  let inCase = false;
  // Every branch below that continues consumes at least one word.
  while (i < words.length) {
    const raw = words[i];
    const w = unquote(raw);
    if (w === "case") { inCase = true; i++; continue; }
    // `coproc cmd …` runs cmd; `coproc NAME { …; }` / `coproc NAME ( … )`
    // names the coprocess first, then a compound whose body is the command.
    if (w === "coproc") { i += words[i + 2] === "{" || words[i + 2] === "(" ? 2 : 1; continue; }
    if (inCase) {
      if (w === "in") inCase = false; // `case … in` — patterns follow
      i++;
      continue;
    }
    // `case` PATTERN: a word immediately followed by a standalone `)` with
    // a real word after it. A `)` followed only by redirects is a subshell
    // close (`( x ) << 'EOF'`), not a pattern terminator.
    if (words[i + 1] === ")" && i + 2 < words.length && words[i + 2] !== ")" && redirectWords(words, i + 2) === 0) {
      i += 2;
      continue;
    }
    if (HEAD_KEYWORDS.has(w) || /^[A-Za-z_][A-Za-z0-9_]*\(\)$/.test(w)) { i++; continue; }
    if (ASSIGNMENT_WORD.test(raw)) { prefixed = true; i += assignmentTokens(raw); continue; }
    // A fused redirect on the head word: `bash<<'EOF'` → head `bash`, the
    // remainder is redirect syntax and is discarded. A redirect before the
    // head (`2>/dev/null`, `> log`, `{fd}<x`) is skipped with its operand.
    const taken = redirectWords(words, i);
    if (taken > 0) { i += taken; continue; }
    const glued = redirectsInWord(raw);
    if (glued !== null) {
      const skip = glued.redirects.at(-1)?.inline === "" ? 1 : 0;
      return analyzedCommand(cut, glued.before, stripped, tokens, i, prefixed, skip);
    }
    break;
  }
  if (i >= words.length) return null;
  return analyzedCommand(cut, words[i] as string, stripped, tokens, i, prefixed);
}
