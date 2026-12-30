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
 * `rm "a"/b`. What reaches a stdin has one answer (`stdinTexts`), for a command
 * and for a compound, from every form of redirect and from a pipe; and what a
 * command writes into a pipe has one too (`writtenTexts`). A text the guard
 * cannot tell is handed on as `unread`, never left out.
 *
 * Not here: a here-document that a shell on its opener line reads
 * (core/shell-heredoc), the script file that a shell's own words name
 * (`scriptWords`), and a text that only a variable or a program knows.
 *
 * Pure.
 */

import {
  analyzeCommandHead,
  commandWords,
  headBase,
  pipeChains,
  placeBodies,
  resolvedCommand,
  unquote,
  withoutDefinition,
  withoutQuotes,
  withoutReservedWords,
  type PlacedSegment,
  type SegmentWithBodies,
} from "./shell-command-head";
import { functionNames, heredocsAsLines, MAX_SUBSTITUTION_DEPTH, type HeredocDocument } from "./shell-heredoc";
import {
  isShell,
  mayNameDescriptor,
  receivedPrograms,
  runsStdin,
  scriptWords,
  segmentCommand,
  type InterpreterFamily,
  type SegmentCommand,
} from "./shell-inline-program";
import { namesLongOption } from "./option-words";
import { isPrinter, printedBy } from "./shell-printed-text";
import { redirectOperands } from "./shell-redirects";
import { renderedOffsets, scanSubstitutions, type RenderedBodies } from "./shell-substitution";
import { holdsAnyTag, OPAQUE_PART } from "./shell-word-parts";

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

// ── A line's texts ───────────────────────────────────────────────────────────

/**
 * One text a line hands to a program that runs it: the text itself and where it
 * comes from, the word that names the file it is in, or, `unread`, why the
 * guard cannot tell it. A guard refuses an unread text that a shell gets.
 */
export type HandedText =
  | Readonly<{ kind: "literal"; text: string; source: string }>
  | Readonly<{ kind: "file"; word: string }>
  | Readonly<{ kind: "unread"; source: string; reason: string }>;

/**
 * What one segment runs where it stands: the shell texts from its words
 * (`programs`), what a substitution prints for one of them that is no text the
 * line shows (`printed`), and its stdin when it reads its program there.
 */
export type SegmentTexts = Readonly<{
  programs: readonly string[];
  printed: readonly Exclude<HandedText, { kind: "literal" }>[];
  stdin: Readonly<{ reader: InterpreterFamily; texts: readonly HandedText[] }> | null;
}>;

/** Every text a line hands to a program that runs it: for each segment, in its pipe-chain, and those that no one segment
 *  runs, which may run wherever the line has moved by then. */
export type LineTexts = Readonly<{ chains: readonly (readonly SegmentTexts[])[]; later: readonly HandedText[] }>;

/** A segment with the substitutions that stand in it and the here-documents it is redirected from. */
export type SegmentWithNested = SegmentWithBodies & Readonly<{ documents: readonly HeredocDocument[] }>;

/** A line cut into pipe-chains, each substitution replaced by its output and beside the segment it stands in. */
type CutLine = readonly (readonly SegmentWithNested[])[];

/**
 * Each segment of `chains`, cut from `text`, with its own of the line's
 * substitutions (`placeBodies`) and here-documents. A here-document belongs to
 * the segment its opener stood in, or behind with only blanks between; `rendered`
 * says where that is in `text`.
 */
export function placeNested<Segment extends Pick<PlacedSegment, "text" | "start">>(
  chains: readonly (readonly Segment[])[],
  text: string,
  rendered: RenderedBodies,
  documents: readonly HeredocDocument[],
): Readonly<{ chains: readonly (readonly (Segment & SegmentWithNested)[])[]; unplaced: readonly string[] }> {
  const { chains: placed, unplaced } = placeBodies(chains, rendered);
  const segments = placed.flat();
  /** Where the operator behind a segment stands. */
  const operatorAfter = ({ text: segment, start }: Pick<PlacedSegment, "text" | "start">): number => {
    let at = start + segment.length;
    while (text[at] === " " || text[at] === "\t") at++;
    return at;
  };
  const owned = segments.map((): HeredocDocument[] => []);
  const places = renderedOffsets(rendered, documents.map(({ at }) => at));
  let index = 0;
  let limit = segments.length === 0 ? 0 : operatorAfter(segments[0]);
  documents.forEach((document, which) => {
    while (index + 1 < segments.length && limit < places[which]) limit = operatorAfter(segments[++index]);
    owned[index]?.push(document);
  });
  let next = 0;
  return { chains: placed.map((chain) => chain.map((segment) => ({ ...segment, documents: owned[next++] }))), unplaced };
}

const literalFrom = (source: string) => (text: string): HandedText => ({ kind: "literal", text, source });
const fileNamed = (word: string): HandedText => ({ kind: "file", word });
const isShown = (one: HandedText): boolean => one.kind !== "literal" || one.text.trim() !== "";

/** Each of `texts` once: a literal text by itself, wherever it comes from, and any other by all it says. */
const distinct = <Handed extends HandedText>(texts: readonly Handed[]): readonly Handed[] => {
  const known = new Map<string, Handed>();
  for (const one of texts) {
    const key = one.kind === "literal" ? `text ${one.text}` : JSON.stringify(one);
    if (!known.has(key)) known.set(key, one);
  }
  return [...known.values()];
};

/** The command of a segment behind its reserved words and the definition of a function it opens: `f() { sh` runs `sh`. */
const calledCommand = (segment: string): string => withoutReservedWords(withoutDefinition(withoutReservedWords(segment)));

// ── What a command prints ────────────────────────────────────────────────────

/** Commands whose OUTPUT is the content of their files, or else of their stdin. */
const FILE_READERS: ReadonlySet<string> = new Set(["cat", "tac", "head", "tail", "less", "more"]);
const MAX_PRINTED_FILES = 8;

/** The files whose content this command prints, none left out unsaid. */
function printedFiles({ head, args }: SegmentCommand): readonly HandedText[] {
  const files = FILE_READERS.has(head) ? args.filter((arg) => !arg.startsWith("-")) : [];
  return files.length > MAX_PRINTED_FILES
    ? [{ kind: "unread", source: `the output of ${head}`, reason: `it prints more than ${MAX_PRINTED_FILES} files` }]
    : files.map(fileNamed);
}

/** What `echo` or `printf` prints (core/shell-printed-text), or else the words a command is given, with one layer of
 *  quotes off and with all of them: an over-approximation that only ever judges more text. */
function printedWords(command: string): readonly HandedText[] {
  const { head, args } = segmentCommand(command);
  const source = `the output of ${JSON.stringify(command)}`;
  const words = commandAsSplit(command)?.args ?? [];
  if (isPrinter(head)) return printedBy(head, words).map((one) => (one.kind === "text" ? literalFrom(source)(one.text) : { ...one, source }));
  return [...new Set([args, words.map(withoutQuotes)].map((given) => given.join(" ").replace(/\\n/g, "\n")))].map(literalFrom(source));
}

/**
 * What a substitution prints for a shell to run: the files and the words that a
 * printer in it is given, a here-document or a here-string in it, and what a
 * substitution in it prints. What any other program makes of its words is that
 * program's to know (`eval "$(ssh-agent -s)"`).
 */
function printedIn(body: string, depth: number): readonly HandedText[] {
  if (depth > MAX_SUBSTITUTION_DEPTH) return [{ kind: "unread", source: "the output of a substitution", reason: "it is nested too deeply" }];
  const inner = scanSubstitutions(body, () => [OPAQUE_PART]).bodies;
  return [
    ...heredocsAsLines([body]).map(literalFrom("a here-document in a substitution")),
    ...pipeChains(body).flat().map(calledCommand).flatMap((command) => [
      ...printedFiles(segmentCommand(command)),
      ...(isPrinter(segmentCommand(command).head) ? printedWords(command) : []),
      ...redirectedTexts(command, NOTHING_PRINTED).filter(({ kind }) => kind !== "file"),
    ]),
    ...inner.flatMap((one) => printedIn(one, depth + 1)),
  ];
}

// ── What reaches a stdin ─────────────────────────────────────────────────────

/** A segment in its place: as written, its command, and, each asked for once, what its substitutions print and what its
 *  here-documents hold, with what the substitutions in them print. */
type Site = Readonly<{ text: string; command: string; printed: () => readonly HandedText[]; documents: () => readonly HandedText[] }>;

function siteOf({ text, bodies, documents }: SegmentWithNested): Site {
  const once = (read: () => readonly HandedText[]): (() => readonly HandedText[]) => {
    let known: readonly HandedText[] | null = null;
    return () => (known ??= read());
  };
  return {
    text,
    command: calledCommand(text),
    printed: once(() => bodies.flatMap((body) => printedIn(body, 0))),
    documents: once(() => documents.flatMap(({ text: body, substitutions }) => [
      ...(body === null ? [] : [literalFrom("a here-document")(body)]),
      ...substitutions.flatMap((one) => printedIn(one, 0)),
    ])),
  };
}

/** What the redirects of `segment` give on stdin, each form of them, `printed` being what its substitutions print. */
function redirectedTexts(segment: string, printed: Site["printed"]): readonly HandedText[] {
  let isPrinted = false;
  const given = redirectOperands(segment).flatMap(({ fd, operator, operand }): readonly HandedText[] => {
    // A here-string on another descriptor counts, whoever reads it there.
    if (operand === undefined || (operator !== "<<<" && !/^0?$/.test(fd))) return [];
    if (operator === "<&") {
      return /^[0-]$/.test(unquote(operand)) ? [] : [{ kind: "unread", source: "its stdin", reason: `it is a copy of the descriptor ${unquote(operand)}` }];
    }
    if (operator !== "<<<" && operator !== "<" && operator !== "<>") return [];
    // An output anywhere in the word: a guard may write one that names what it guards as a path there.
    if (holdsAnyTag(operand)) isPrinted = true;
    return operator === "<<<" ? [...new Set([unquote(operand), withoutQuotes(operand)])].map(literalFrom("a here-string")) : [fileNamed(unquote(operand))];
  });
  return isPrinted ? [...given, ...printed()] : given;
}

const NOTHING_PRINTED: Site["printed"] = () => [];

/** What `producer` writes into a pipe: what it prints, what a substitution in it prints, and what it is given to pass on. */
function writtenTexts({ text, command, printed, documents }: Site): readonly HandedText[] {
  const given = segmentCommand(command);
  const files = printedFiles(given);
  const passed = redirectedTexts(text, NOTHING_PRINTED).filter(({ kind }) => kind !== "file" || (files.length === 0 && FILE_READERS.has(given.head)));
  return [...(files.length > 0 ? files : printedWords(command)), ...(holdsAnyTag(text) ? printed() : []), ...passed, ...documents()];
}

/** Every text that reaches the stdin of what `reader` redirects, a command or a compound that ends there, from its
 *  redirects and from the commands that write into its pipe: the one answer for both. */
const stdinTexts = (reader: Site | null, producers: readonly Site[]): readonly HandedText[] =>
  distinct([...(reader === null ? [] : [...redirectedTexts(reader.text, reader.printed), ...reader.documents()]), ...producers.flatMap(writtenTexts)]
    .filter(isShown));

/** Who reads its program from the stdin of `command`: an interpreter, a `source` of it, or a function of the line that
 *  a shell in it (`callsShell`) may read it for. */
function stdinReader(command: string, callsShell: (given: SegmentCommand) => boolean): InterpreterFamily | null {
  const given = segmentCommand(command);
  const { head, args, reading } = given;
  if (reading !== null) return runsStdin(reading) ? reading.family : null;
  const isSource = (head === "source" || head === ".") && args.slice(0, 1).some(mayNameDescriptor);
  return isSource || callsShell(given) ? "shell" : null;
}

/** The functions a line calls that may hand their stdin to a shell. Which commands a function reaches is not followed: it
 *  is any of them where a shell of the line reads its stdin, and one that is given a shell to run (`g() { "$@"; }; g sh`). */
function shellCalls(sites: readonly Site[]): (given: SegmentCommand) => boolean {
  const names = functionNames(sites.map(({ text }) => text).join("\n"));
  if (names.size === 0) return () => false;
  const isShellOnLine = sites.some(({ command }) => stdinReader(command, () => false) === "shell");
  return ({ head, args }) => names.has(withoutQuotes(head)) && (isShellOnLine || args.some((word) => isShell(headBase(withoutQuotes(word)))));
}

/** Is this word one substitution's output and nothing else? */
const isOutput = (word: string): boolean => {
  const text = withoutQuotes(word).trim();
  return text.length === 1 && holdsAnyTag(text);
};

/** May this command's shell run what a substitution prints: somewhere in a program, or in the script it reads? */
function readsPrinted(command: string): boolean {
  const { head, args, reading } = segmentCommand(command);
  const scripts = head === "source" || head === "." ? args.slice(0, 1) : reading?.family === "shell" ? scriptWords(reading) : [];
  return wordPrograms(command).some(holdsAnyTag) || scripts.some(isOutput);
}

/**
 * What each command of a chain runs where it stands. A pipe carries what was
 * written since a program of the same family last read its own from it: that one
 * got the rest, and to give it to each of them again would cost the square of
 * the chain.
 */
function chainTexts(sites: readonly Site[], readers: readonly (InterpreterFamily | null)[]): readonly SegmentTexts[] {
  return sites.map((site, index) => {
    const reader = readers[index];
    const printed = readsPrinted(site.command) ? site.printed() : [];
    return {
      programs: [...wordPrograms(site.command), ...printed.flatMap((one) => (one.kind === "literal" ? [one.text] : []))],
      printed: printed.flatMap((one) => (one.kind === "literal" ? [] : [one])),
      stdin: reader === null ? null : { reader, texts: stdinTexts(site, sites.slice(index === 0 ? 0 : readers.lastIndexOf(reader, index - 1) + 1, index)) },
    };
  });
}

/** The word a compound other than a group or a subshell begins with, behind what may stand before a pipeline. */
const COMPOUND_START = /^(?:(?:!|time(?:\s+-p)?)\s+)*(?:if|for|select|while|until|case)(?![^\s<>])/;
/** The word a segment begins with where a compound other than a subshell ends: what follows is redirected for all of it. */
const COMPOUND_END = /^(?:fi|done|esac|\})(?![^\s<>])/;
/** An `exec` whose redirects are those of every command after it. */
const REDIRECTS_THE_LINE = /^exec\s+\d*</;
/** What `commandWords` splits off that marks no compound: the braces of a parameter, one that never closes too, and the
 *  `()` of a function. */
const NO_COMPOUND_MARK = /\$\{[^}]*(?:\}|$)|\(\s*\)/g;

const hasMark = (segment: string, marks: readonly string[]): boolean =>
  commandWords(segment.replace(NO_COMPOUND_MARK, "x")).some((word) => marks.includes(word));
const startsCompound = (segment: string): boolean => COMPOUND_START.test(segment) || hasMark(segment, ["{", "("]);
const endsCompound = (segment: string): boolean => COMPOUND_END.test(segment) || hasMark(segment, [")"]);

/**
 * What reaches a shell that stands in a compound command or behind one: what
 * the line writes when a pipe leaves a compound or enters one before the shell
 * (`{ echo …; } | sh`, `echo … | while …; do sh; done`), what is redirected
 * into one that ends after it (`done <<<…`), and what an `exec` before it gives
 * the whole line. Which command writes for which shell is not followed, so it is
 * asked once for the line: once for each shell would cost the square of the
 * line's length.
 */
function compoundTexts(chains: readonly (readonly Site[])[], readers: readonly (InterpreterFamily | null)[]): readonly HandedText[] {
  const first = readers.indexOf("shell");
  const last = readers.lastIndexOf("shell");
  if (first === -1) return [];
  const sites = chains.flat();
  const isReachedByPipe = chains
    .flatMap((chain) => chain.map(({ text }, index) => index > 0 && (endsCompound(chain[index - 1].text) || startsCompound(text))))
    .slice(0, last + 1).includes(true);
  return [
    ...stdinTexts(null, isReachedByPipe ? sites : []),
    ...sites.filter(({ text, command }, at) => (at >= first && endsCompound(text)) || (at < last && REDIRECTS_THE_LINE.test(command)))
      .flatMap((site) => stdinTexts(site, [])),
  ];
}

/** The action of each trap a command sets, with what its substitutions print for it. */
const trapTexts = ({ command, printed }: Site): readonly HandedText[] => {
  const actions = trapActions(command);
  return [...actions.map(literalFrom("the action of a trap")), ...(actions.some(holdsAnyTag) ? printed() : [])];
};

/** Every text `line` hands to a program that runs it. */
export function lineTexts(line: CutLine): LineTexts {
  const chains = line.map((chain) => chain.map(siteOf));
  const sites = chains.flat();
  const callsShell = shellCalls(sites);
  const readers = chains.map((chain) => chain.map(({ command }) => stdinReader(command, callsShell)));
  return {
    chains: chains.map((chain, at) => chainTexts(chain, readers[at])),
    later: [...sites.flatMap(trapTexts), ...compoundTexts(chains, readers.flat())],
  };
}

/** A text that a line hands to a shell of its own, or one the guard cannot tell. A file is not read here. */
export type ShellText = Exclude<HandedText, { kind: "file" }>;

/** Every text a line hands to a shell of its own, now or later, each literal text once. */
export function nestedShellTexts(line: CutLine): readonly ShellText[] {
  const { chains, later } = lineTexts(line);
  const segments = chains.flat();
  const handed: readonly HandedText[] = [
    ...segments.flatMap(({ programs }) => programs).map(literalFrom("the words of a command")),
    ...segments.flatMap(({ printed, stdin }) => [...printed, ...(stdin?.reader === "shell" ? stdin.texts : [])]),
    ...later,
  ];
  return distinct(handed.flatMap((one) => (one.kind === "file" ? [] : [one])));
}
