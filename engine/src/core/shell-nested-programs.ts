/**
 * The shell texts one command of a line hands to a shell of its own: the one
 * place that says which there are, for every Bash guard. A guard judges each
 * by the function it judges the typed line with, so a rule that holds for a
 * typed command holds for it on every route and at every depth.
 *
 * - `wordPrograms`: from the command's own words (`bash -c`, `eval`, `xargs`,
 *   `find -exec`, `env -S`), behind wrappers;
 * - `trapActions`: the action of a `trap`;
 * - `stdinTexts`: what a shell that reads its program from stdin gets from a
 *   here-string or a pipe;
 * - `printedTexts`: what a substitution prints, where its output is part of a
 *   program or is the script (`readsPrinted`).
 *
 * `nestedShellTexts` is all of a line's, and `deferredShellTexts` those that
 * are not tied to the place of the segment that names them.
 *
 * Each text is what the receiving shell reads: the quotes of the outer word are
 * gone and those inside the text are not, so `bash -c 'rm "a"/b'` hands on
 * `rm "a"/b`. Here-documents are core/shell-heredoc's. A text that is not on
 * the line as a literal (a variable, a file) is not found here.
 *
 * Pure.
 */

import { stripComment } from "./shell-command";
import {
  analyzeCommandHead,
  ASSIGNMENT_WORD,
  headBase,
  pipeChains,
  resolvedCommand,
  shellWords,
  splitFusedRedirect,
  unquote,
  withoutDefinition,
  withoutQuotes,
  withoutReservedWords,
} from "./shell-command-head";
import { heredocsAsLines } from "./shell-heredoc";
import { readInterpreter, receivedPrograms, runsStdin, scriptWords, type InterpreterReading } from "./shell-inline-program";
import { namesLongOption } from "./option-words";
import { holdsAnyTag } from "./shell-word-parts";

/** A segment's command as the shell runs it: its literal head (for `cd` and
 *  executed paths), the head and arguments behind any wrapper, and how that
 *  head reads them when it is an interpreter (null: it is none). */
export type SegmentCommand = Readonly<{ literalHead: string; head: string; args: readonly string[]; reading: InterpreterReading | null }>;

export function segmentCommand(segment: string): SegmentCommand {
  const analyzed = analyzeCommandHead(segment, "head-judgment");
  const resolved = analyzed === null ? null : resolvedCommand(analyzed);
  const { head, args } = resolved ?? analyzed ?? { head: "", args: [] };
  return { literalHead: analyzed?.head ?? "", head, args, reading: readInterpreter(head, args) };
}

/** A segment's words as the shell splits them, its comment dropped: the ONE
 *  tokenising every per-segment reading shares. */
export const segmentWords = (segment: string): readonly string[] => shellWords(stripComment(segment).trim());

// ── Redirects ────────────────────────────────────────────────────────────────

/** One redirect of a segment: the text fused before its operator (an fd
 *  number, empty, or a word the redirect is glued to), the operator, and its
 *  operand — the rest of the word, or else the next word (consumed). */
type RedirectOperand = Readonly<{ fd: string; operator: string; operand: string | undefined }>;

/** Every redirect operator, longest first. */
const REDIRECT_OPERATOR = /^(?:<<<|<<-|<<|&>>|&>|>>|>\||<>|>&|<&|>|<)/;

/**
 * Every redirect of one segment, in order, each with its operand. The ONE
 * walk over a segment's redirect words: output targets, here-strings and
 * input files are filters over it. An operator with no inline operand takes
 * the next word whatever the operator is — after a redirect operator bash
 * reads a word, so a following operator word is a syntax error, never a
 * redirect of its own.
 */
export function redirectOperands(segment: string): readonly RedirectOperand[] {
  const words = segmentWords(segment);
  const redirects: RedirectOperand[] = [];
  for (let index = 0; index < words.length; index++) {
    const { head: fd, rest } = splitFusedRedirect(words[index]) ?? { head: "", rest: "" };
    const operator = REDIRECT_OPERATOR.exec(rest)?.[0];
    if (operator === undefined) continue;
    const inline = rest.slice(operator.length);
    redirects.push({ fd, operator, operand: inline !== "" ? inline : words[++index] });
  }
  return redirects;
}

/** The text of every here-string (`<<< word`) of a segment. */
export const hereStrings = (segment: string): readonly string[] =>
  redirectOperands(segment).flatMap(({ operator, operand }) =>
    operator === "<<<" && operand !== undefined ? [...new Set([unquote(operand), withoutQuotes(operand)])] : []);

/** The files a segment's `<` input redirects read (`< f`, `0<f`). */
export const inputRedirectFiles = (segment: string): readonly string[] =>
  redirectOperands(segment).flatMap(({ fd, operator, operand }) =>
    /^0?$/.test(fd) && operator === "<" && operand !== undefined ? [unquote(operand)] : []);

// ── From the command's own words ─────────────────────────────────────────────

/** The long options of GNU `xargs` that must have a value; `--replace`, `--max-lines` and `--eof` take one only after `=`. */
const XARGS_VALUE_OPTIONS: readonly string[] = ["arg-file", "delimiter", "max-args", "max-chars", "max-procs", "process-slot-var"];
/**
 * A bundle of short `xargs` options whose last letter needs a value it does not
 * hold (`-n`, `-0n`): the first letter that may take one is the last of all.
 * GNU's `-i`, `-l` and `-e` take only a value fused to them; `-J`, `-R` and
 * `-S` are BSD's.
 */
const XARGS_VALUE_BUNDLE = /^-[^adEILnPsJRSeil-]*[adEILnPsJRS]$/;

/** Does this option of `xargs` take the next word as its value? */
function takesNextWord(option: string): boolean {
  if (!option.startsWith("--")) return XARGS_VALUE_BUNDLE.test(option);
  return option !== "--" && !option.includes("=") && namesLongOption(option, XARGS_VALUE_OPTIONS);
}

/** The command `xargs` runs: its words after its own options and their values. */
function xargsCommand(args: readonly string[]): readonly string[] {
  for (let index = 0; index < args.length; index++) {
    const word = unquote(args[index]);
    if (!word.startsWith("-")) return args.slice(index);
    if (takesNextWord(word)) index++;
  }
  return [];
}

/** `find` actions that run the words after them as a command, up to `;`/`+`. */
const FIND_EXEC_ACTIONS: ReadonlySet<string> = new Set(["-exec", "-execdir", "-ok", "-okdir"]);

/** The commands `xargs` or `find -exec` runs, each as its words; none for another program. */
export function launchedCommands(head: string, args: readonly string[]): readonly (readonly string[])[] {
  if (head === "xargs") {
    const command = xargsCommand(args);
    return command.length > 0 ? [command] : [];
  }
  if (head !== "find") return [];
  const commands: string[][] = [];
  for (let index = 0; index < args.length; index++) {
    if (!FIND_EXEC_ACTIONS.has(args[index])) continue;
    const command: string[] = [];
    for (index++; index < args.length && !/^(?:\\?;|\+)$/.test(args[index]); index++) command.push(args[index]);
    if (command.length > 0) commands.push(command);
  }
  return commands;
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

/** The commands `xargs` or `find -exec` runs, their words with the quotes the head judgment no longer sees:
 *  `xargs bash -c "echo \"it's\"; …"` hands on one program word. */
export function quotedCommands(segment: string): readonly string[] {
  const command = commandAsSplit(segment);
  return command === null ? [] : launchedCommands(command.head, command.args).map((words) => words.join(" "));
}

/** The option with which `env` splits a word into a command line, and what is fused to it: `-S`, `-iS…`, `--split-string=…`. */
const SPLIT_STRING = /^(?:-[^-CuS]*S|--split-string(?:=|$))/;
/** The options of `env` that take the next word. */
const ENV_VALUE_OPTIONS: ReadonlySet<string> = new Set(["-u", "--unset", "-C", "--chdir", "--argv0"]);

/** The command line each `env -S` of a segment splits, joined with the words after it. */
function splitStrings(segment: string): readonly string[] {
  const analyzed = analyzeCommandHead(segment, "as-bash-splits");
  const words = analyzed === null ? [] : [analyzed.head, ...analyzed.args].map(withoutQuotes);
  for (let at = words.findIndex((word) => headBase(word) === "env") + 1; at > 0 && at < words.length; at++) {
    const word = words[at];
    const option = SPLIT_STRING.exec(word)?.[0];
    if (option !== undefined) return [[word.slice(option.length), ...words.slice(at + 1)].join(" ").trim()];
    if (ENV_VALUE_OPTIONS.has(word)) at++;
    else if (word === "--" || !(word.startsWith("-") || ASSIGNMENT_WORD.test(word))) return [];
  }
  return [];
}

/** The programs a segment's own words hand to a shell, or to a launcher that runs them as a command. */
export const wordPrograms = (segment: string): readonly string[] =>
  [...new Set([...receivedPrograms(segment), ...quotedCommands(segment), ...splitStrings(segment)])];

/** The action a `trap` sets. `-` and an empty one run nothing, which is what they read as. */
export function trapActions(segment: string): readonly string[] {
  const command = commandAsSplit(segment);
  if (command?.head !== "trap") return [];
  return command.args.map(withoutQuotes).filter((word) => word !== "--").slice(0, 1);
}

// ── From stdin, and from what a substitution prints ──────────────────────────

/** Commands that print the words they are given. */
const PRINTERS: ReadonlySet<string> = new Set(["echo", "printf"]);
/** Pipe producers whose OUTPUT is their file arguments' content. */
const FILE_READERS: ReadonlySet<string> = new Set(["cat", "tac", "head", "tail", "less", "more"]);

/** What a command may print of the text it is given: its words, with one layer of quotes off and with all of them, and
 *  its here-strings. */
export function literalOutputs(segment: string): readonly string[] {
  const words = [segmentCommand(segment).args, (commandAsSplit(segment)?.args ?? []).map(withoutQuotes)];
  const texts = [...words.map((args) => args.join(" ").replace(/\\n/g, "\n")), ...hereStrings(segment)];
  return [...new Set(texts)].filter((text) => text.trim() !== "");
}

/** The files whose content this command prints. */
export const printedFiles = ({ head, args }: SegmentCommand): readonly string[] =>
  FILE_READERS.has(head) ? args.filter((arg) => !arg.startsWith("-")) : [];

/** What a shell that reads its program from stdin gets as literal text. */
function stdinTexts(chain: readonly string[], index: number): readonly string[] {
  const producers = chain.slice(0, index).filter((producer) => printedFiles(segmentCommand(producer)).length === 0);
  return [...hereStrings(chain[index]), ...producers.flatMap(literalOutputs)];
}

/** Is this word one substitution's output and nothing else? */
const isOutput = (word: string): boolean => {
  const text = withoutQuotes(word).trim();
  return text.length === 1 && holdsAnyTag(text);
};

/** May this segment's shell run what a substitution prints: somewhere in a program, or in the file it reads one from? */
function readsPrinted(segment: string): boolean {
  const { head, args, reading } = segmentCommand(segment);
  const isSource = head === "source" || head === ".";
  const shell = reading?.family === "shell" ? reading : null;
  const programs = [...wordPrograms(segment), ...(shell === null ? [] : hereStrings(segment))];
  const files = [...(isSource ? args.slice(0, 1) : []), ...(shell === null ? [] : [...scriptWords(shell), ...inputRedirectFiles(segment)])];
  return programs.some(holdsAnyTag) || files.some(isOutput);
}

/** What the substitutions of a line may print for a shell to run: a here-document or a here-string in one, and what
 *  `echo` or `printf` is given. */
const printedTexts = (bodies: readonly string[]): readonly string[] => [
  ...heredocsAsLines(bodies),
  ...bodies.flatMap((body) => pipeChains(body).flat()).flatMap((segment) =>
    PRINTERS.has(segmentCommand(segment).head) ? literalOutputs(segment) : hereStrings(segment)),
];

/** The command of a segment behind its reserved words and the definition of a function it opens: `f() { sh` runs `sh`. */
const calledCommand = (segment: string): string => withoutReservedWords(withoutDefinition(withoutReservedWords(segment)));

/** What the command at `index` of a pipe-chain hands to a shell from its own words and its stdin. */
function handedTexts(chain: readonly string[], index: number): readonly string[] {
  const command = chain[index];
  const { reading } = segmentCommand(command);
  return [
    ...wordPrograms(command),
    ...trapActions(command),
    ...(reading?.family === "shell" && runsStdin(reading) ? stdinTexts(chain, index) : []),
  ];
}

/** A line cut into pipe-chains, each substitution replaced by its output, and the text of each substitution. */
type CutLine = Readonly<{ chains: readonly (readonly string[])[]; bodies: readonly string[] }>;

/** What the line's substitutions print for one of its shells. Which one prints for which shell is not followed, so it is
 *  asked once for the line: once for each shell would cost the square of the line's length. */
const printedPrograms = ({ chains, bodies }: CutLine): readonly string[] =>
  bodies.length > 0 && chains.flat().map(calledCommand).some(readsPrinted) ? printedTexts(bodies) : [];

/** Every literal text a line hands to a shell of its own, now or later, each once. */
export const nestedShellTexts = (line: CutLine): readonly string[] => [...new Set([
  ...line.chains.map((chain) => chain.map(calledCommand)).flatMap((chain) => chain.flatMap((_command, index) => handedTexts(chain, index))),
  ...printedPrograms(line),
])];

/**
 * Those of `nestedShellTexts` that are not tied to the place of one segment,
 * and may run wherever the line has moved by then: the action of a trap, what
 * the first command of a function's body hands on when the function is called,
 * and what a substitution prints.
 */
export const deferredShellTexts = (line: CutLine): readonly string[] => [...new Set([
  ...line.chains.flatMap((chain) => chain.flatMap((segment, index) => {
    const command = withoutReservedWords(segment);
    return command === withoutDefinition(command) ? trapActions(command) : handedTexts(chain.map(calledCommand), index);
  })),
  ...printedPrograms(line),
])];
