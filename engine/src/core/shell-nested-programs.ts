/**
 * The texts a line hands to a program that runs them: the one place that says
 * which there are, for every Bash guard. A guard judges each shell text by the
 * function it judges the typed line with, so a rule that holds for a typed
 * command holds for it on every route and at every depth.
 *
 * `lineTexts` is the whole answer. For each segment, in the place where it runs:
 *
 * - `programs`: the shell texts of its own words (`bash -c`, `eval`, `xargs`,
 *   `find -exec`, `env -S`), behind wrappers, and what its own substitutions
 *   print where their output is part of such a program or is the script;
 * - `stdin`: what a program that is read from stdin gets from a here-string,
 *   a file or a pipe, as text or as the word that names the file.
 *
 * And what no one segment runs (`later`): the action of a trap, and what goes
 * to a shell through a group, a subshell, a loop or a branch.
 *
 * `nestedShellTexts` is every literal shell text of it, for a guard to which the
 * place of a segment is nothing.
 *
 * Each text is what the receiving shell reads: the quotes of the outer word are
 * gone and those inside the text are not, so `bash -c 'rm "a"/b'` hands on
 * `rm "a"/b`. Not here: a here-document (core/shell-heredoc), the script file
 * that a shell's own words name (`scriptWords`), and a text that only a
 * variable or a program knows.
 *
 * Pure.
 */

import {
  analyzeCommandHead,
  commandWords,
  pipeChains,
  resolvedCommand,
  unquote,
  withoutDefinition,
  withoutQuotes,
  withoutReservedWords,
  type SegmentWithBodies,
} from "./shell-command-head";
import { heredocsAsLines } from "./shell-heredoc";
import { receivedPrograms, runsStdin, scriptWords, segmentCommand, type InterpreterFamily, type SegmentCommand } from "./shell-inline-program";
import { namesLongOption } from "./option-words";
import { hereStrings, inputRedirectFiles } from "./shell-redirects";
import { holdsAnyTag } from "./shell-word-parts";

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
export function argumentCommands(head: string, args: readonly string[]): readonly (readonly string[])[] {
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

/** The command a segment runs behind its wrappers, its words as bash splits them, or null when it runs none. */
export function commandAsSplit(segment: string): Readonly<{ head: string; args: readonly string[]; splitText: string | null }> | null {
  const analyzed = analyzeCommandHead(segment, "as-bash-splits");
  return analyzed === null ? null : resolvedCommand(analyzed) ?? { ...analyzed, splitText: null };
}

/** The commands `xargs` or `find -exec` runs, their words with the quotes the head judgment no longer sees:
 *  `xargs bash -c "echo \"it's\"; …"` hands on one program word. */
export function quotedCommands(segment: string): readonly string[] {
  const command = commandAsSplit(segment);
  return command === null ? [] : argumentCommands(command.head, command.args).map((words) => words.join(" "));
}

/** The programs a segment's own words hand to a shell, or to a launcher that runs them as a command. */
export function wordPrograms(segment: string): readonly string[] {
  const splitText = commandAsSplit(segment)?.splitText ?? null;
  return [...new Set([...receivedPrograms(segment), ...quotedCommands(segment), ...(splitText === null ? [] : [splitText])])];
}

/** The action a `trap` sets. `-` and an empty one run nothing, which is what they read as. */
export function trapActions(segment: string): readonly string[] {
  const command = commandAsSplit(segment);
  if (command?.head !== "trap") return [];
  return command.args.map(withoutQuotes).filter((word) => word !== "--").slice(0, 1);
}

// ── What a command prints ────────────────────────────────────────────────────

/** Commands that print the words they are given. */
const PRINTERS: ReadonlySet<string> = new Set(["echo", "printf"]);
/** Pipe producers whose OUTPUT is their file arguments' content. */
const FILE_READERS: ReadonlySet<string> = new Set(["cat", "tac", "head", "tail", "less", "more"]);

/** A `printf` format that prints nothing but the words after it. */
const BARE_FORMAT = /^(?:%[sb]|\\n|\s)+$/;

/** What a command prints of its words: neither the options of `echo` nor a bare format of `printf` begins a command. */
function printedLine(head: string, args: readonly string[]): string {
  if (head === "echo") {
    const first = args.findIndex((word) => !/^-[neE]+$/.test(word));
    return first === -1 ? "" : args.slice(first).join(" ");
  }
  const words = head === "printf" && args[0] === "--" ? args.slice(1) : args;
  const format = words[0] ?? "";
  if (head !== "printf" || words.length === 1 || !BARE_FORMAT.test(format)) return words.join(" ");
  return words.slice(1).join(/\\n|\s/.test(format) ? " " : "");
}

/** What a command may print of the text it is given: its words, with one layer of quotes off and with all of them, and
 *  its here-strings. */
export function literalOutputs(segment: string): readonly string[] {
  const { head, args } = segmentCommand(segment);
  const texts = [args, (commandAsSplit(segment)?.args ?? []).map(withoutQuotes)].map((words) =>
    printedLine(head, words).replace(/\\n/g, "\n"));
  return [...new Set([...texts, ...hereStrings(segment)])].filter((text) => text.trim() !== "");
}

/** The files whose content this command prints. */
const printedFiles = ({ head, args }: SegmentCommand): readonly string[] =>
  FILE_READERS.has(head) ? args.filter((arg) => !arg.startsWith("-")) : [];

/** What the substitutions of a segment may print for a shell to run: a here-document or a here-string in one, and what
 *  `echo` or `printf` is given. */
const printedTexts = (bodies: readonly string[]): readonly string[] => [
  ...heredocsAsLines(bodies),
  ...bodies.flatMap((body) => pipeChains(body).flat()).flatMap((segment) =>
    PRINTERS.has(segmentCommand(segment).head) ? literalOutputs(segment) : hereStrings(segment)),
];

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

// ── A line's texts ───────────────────────────────────────────────────────────

/** One text a line hands to a program that runs it: the text itself and where it comes from, or the word that names the
 *  file it is in. */
export type HandedText =
  | Readonly<{ kind: "literal"; text: string; source: string }>
  | Readonly<{ kind: "file"; word: string }>;

/** What one segment runs where it stands: the shell texts from its words, and its stdin when it reads its program there. */
export type SegmentTexts = Readonly<{
  programs: readonly string[];
  stdin: Readonly<{ reader: InterpreterFamily; texts: readonly HandedText[] }> | null;
}>;

/** Every text a line hands to a program that runs it: for each segment, in its pipe-chain, and those that no one segment
 *  runs, which may run wherever the line has moved by then. */
export type LineTexts = Readonly<{ chains: readonly (readonly SegmentTexts[])[]; later: readonly HandedText[] }>;

/** A line cut into pipe-chains, each substitution replaced by its output and beside the segment it stands in. */
type CutLine = readonly (readonly SegmentWithBodies[])[];

const MAX_PIPE_PRODUCER_FILES = 8;

const literalFrom = (source: string) => (text: string): HandedText => ({ kind: "literal", text, source });
const fileNamed = (word: string): HandedText => ({ kind: "file", word });

/** The command of a segment behind its reserved words and the definition of a function it opens: `f() { sh` runs `sh`. */
const calledCommand = (segment: string): string => withoutReservedWords(withoutDefinition(withoutReservedWords(segment)));

/** What a segment's own redirects give on stdin. */
const redirectedTexts = (segment: string): readonly HandedText[] =>
  [...hereStrings(segment).map(literalFrom("a here-string")), ...inputRedirectFiles(segment).map(fileNamed)];

/** What a pipe's `producer` writes into it: a file reader's files, or the literal text any other command is given, an
 *  over-approximation that only ever judges more text. */
function pipedTexts(producer: string): readonly HandedText[] {
  const files = printedFiles(segmentCommand(producer));
  return files.length > 0
    ? files.slice(0, MAX_PIPE_PRODUCER_FILES).map(fileNamed)
    : literalOutputs(producer).map(literalFrom(`the output of ${JSON.stringify(producer)}`));
}

/** What the command at `index` of a chain runs where it stands. */
function segmentTexts(commands: readonly string[], index: number, bodies: readonly string[]): SegmentTexts {
  const command = commands[index];
  const { reading } = segmentCommand(command);
  return {
    programs: [...wordPrograms(command), ...(bodies.length > 0 && readsPrinted(command) ? printedTexts(bodies) : [])],
    stdin: reading === null || !runsStdin(reading)
      ? null
      : { reader: reading.family, texts: [...redirectedTexts(command), ...commands.slice(0, index).flatMap(pipedTexts)] },
  };
}

/** The word a compound other than a group or a subshell begins with, behind what may stand before a pipeline. */
const COMPOUND_START = /^(?:(?:!|time(?:\s+-p)?)\s+)*(?:if|for|select|while|until|case)(?![^\s<>])/;
/** The word a segment begins with where a compound other than a subshell ends: what follows is redirected for all of it. */
const COMPOUND_END = /^(?:fi|done|esac|\})(?![^\s<>])/;
/** What `commandWords` splits off that marks no compound: the braces of a parameter, and the `()` of a function. */
const NO_COMPOUND_MARK = /\$\{[^}]*\}|\(\s*\)/g;

const hasMark = (segment: string, marks: readonly string[]): boolean =>
  commandWords(segment.replace(NO_COMPOUND_MARK, "x")).some((word) => marks.includes(word));
const startsCompound = (segment: string): boolean => COMPOUND_START.test(segment) || hasMark(segment, ["{", "("]);
const endsCompound = (segment: string): boolean => COMPOUND_END.test(segment) || hasMark(segment, [")"]);

/**
 * What a compound command hands to a shell in it or behind it: what the line
 * prints when a pipe leaves a compound or enters one before the shell (`{ echo
 * …; } | sh`, `echo … | while …; do sh; done`), and what is redirected into one
 * that ends after it (`done <<<…`). Which command prints for which shell is not
 * followed, so it is asked once for the line: once for each shell would cost
 * the square of the line's length.
 */
function compoundTexts(line: CutLine, texts: LineTexts["chains"]): readonly HandedText[] {
  const shells = texts.flat().flatMap(({ stdin }, at) => (stdin?.reader === "shell" ? [at] : []));
  const [first] = shells;
  const last = shells.at(-1);
  if (first === undefined || last === undefined) return [];
  const segments = line.flat();
  const isReachedByPipe = line
    .flatMap((chain) => chain.map(({ text }, index) => index > 0 && (endsCompound(chain[index - 1].text) || startsCompound(text))))
    .slice(0, last + 1).includes(true);
  return [
    ...(isReachedByPipe ? segments.map(({ text }) => calledCommand(text)).flatMap((command) => {
      const { head } = segmentCommand(command);
      return PRINTERS.has(head) || FILE_READERS.has(head) ? pipedTexts(command) : hereStrings(command).map(literalFrom("a here-string"));
    }) : []),
    ...segments.slice(first).filter(({ text }) => endsCompound(text)).flatMap(({ text, bodies }) => [
      ...redirectedTexts(text),
      // An output anywhere in the word: a guard may write one that names what it guards as a path there.
      ...(inputRedirectFiles(text).some(holdsAnyTag) ? printedTexts(bodies).map(literalFrom("what a substitution prints")) : []),
    ]),
  ];
}

/** Every text `line` hands to a program that runs it. */
export function lineTexts(line: CutLine): LineTexts {
  const called = line.map((chain) => chain.map(({ text }) => calledCommand(text)));
  const chains = line.map((chain, at) => chain.map(({ bodies }, index) => segmentTexts(called[at], index, bodies)));
  return { chains, later: [...called.flat().flatMap(trapActions).map(literalFrom("the action of a trap")), ...compoundTexts(line, chains)] };
}

/** Every literal text a line hands to a shell of its own, now or later, each once. */
export function nestedShellTexts(line: CutLine): readonly string[] {
  const { chains, later } = lineTexts(line);
  const handed = [...chains.flat().flatMap(({ stdin }) => (stdin?.reader === "shell" ? stdin.texts : [])), ...later];
  return [...new Set([
    ...chains.flat().flatMap(({ programs }) => programs),
    ...handed.flatMap((one) => (one.kind === "literal" ? [one.text] : [])),
  ])];
}
