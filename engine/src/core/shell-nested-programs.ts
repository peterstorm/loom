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
 * `nestedShellTexts` is every shell text of it, literal or `unread`, for a guard
 * that does not ask where a segment stands.
 *
 * Each text is what the receiving shell reads: the quotes of the outer word are
 * gone and those inside the text are not, so `bash -c 'rm "a"/b'` hands on
 * `rm "a"/b`. What reaches a stdin has one answer (`stdinTexts`), for a command
 * and for a compound, from every form of redirect and from a pipe; and what a
 * command writes into a pipe has one too (`writtenTexts`). A text on one of
 * these routes that the guard cannot tell is handed on as `unread`, and so is
 * what the reading budget did not hold.
 *
 * Not here: a here-document that a shell on its opener line reads
 * (core/shell-heredoc), the script file that a shell's own words name
 * (`scriptWords`), and a text that only a variable or a program knows. What a
 * route that is not known here gives a shell, core/shell-loose-texts finds.
 *
 * Pure.
 */

import { quotedCommands } from "./shell-argument-commands";
import {
  analyzeCommandHead,
  calledCommand,
  commandAsSplit,
  commandWords,
  envSplitText,
  pipeChains,
  placeBodies,
  unquote,
  withoutQuotes,
  type PlacedSegment,
  type SegmentWithBodies,
} from "./shell-command-head";
import {
  functionNames,
  functionsRun,
  heredocsAsLines,
  MAX_SUBSTITUTION_DEPTH,
  runTogether,
  stdinUse,
  strongest,
  type Functions,
  type HeredocDocument,
  type StdinRun,
} from "./shell-heredoc";
import { receivedPrograms, scriptWords, segmentCommand, type SegmentCommand } from "./shell-inline-program";
import { isSpent, spend, type ReadingBudget } from "./shell-match-views";
import { isPrinter, printedBy } from "./shell-printed-text";
import { redirectOperands, type RedirectOperand } from "./shell-redirects";
import { renderedOffsets, scanSubstitutions, type RenderedBodies } from "./shell-substitution";
import { holdsAnyTag, OPAQUE_PART } from "./shell-word-parts";

// ── From the command's own words ─────────────────────────────────────────────

/** The programs a segment's own words hand to a shell, or to a launcher that runs them as a command. */
export function wordPrograms(segment: string): readonly string[] {
  const command = analyzeCommandHead(segment, "as-bash-splits");
  const splitText = command === null ? null : envSplitText([command.head, ...command.args]);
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
  stdin: Readonly<{ reader: Exclude<StdinReader, "data">; texts: readonly HandedText[] }> | null;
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

/** A text that a line hands to a shell of its own, or one the guard cannot tell. A file is not read here. */
export type ShellText = Exclude<HandedText, { kind: "file" }>;

/** What a reading leaves out that ends with its budget: any text at all. */
export const TOO_MUCH_TO_READ: ShellText = Object.freeze({ kind: "unread", source: "the rest of this command", reason: "it is too much to read" });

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

// ── What a command prints ────────────────────────────────────────────────────

/** Commands whose OUTPUT is the content of their files, or else of their stdin. */
const FILE_READERS: ReadonlySet<string> = new Set(["cat", "tac", "head", "tail", "less", "more"]);
const MAX_PRINTED_FILES = 8;
/** A file reader's options that take a value: short letters and long names (long names may be abbreviated as GNU does). */
type ReaderOptions = Readonly<{ short: string; long: readonly string[] }>;
const NO_READER_OPTIONS: ReaderOptions = Object.freeze({ short: "", long: [] });
const FILE_READER_OPTIONS: Readonly<Record<string, ReaderOptions>> = Object.freeze({
  cat: NO_READER_OPTIONS,
  tac: { short: "s", long: ["--separator"] },
  head: { short: "nc", long: ["--lines", "--bytes"] },
  tail: { short: "ncs", long: ["--lines", "--bytes", "--sleep-interval", "--pid"] },
  less: { short: "pP", long: ["--pattern"] },
  more: NO_READER_OPTIONS,
});

/** Does `word` (already unquoted, starting with `-`) take the next word as its value? */
function optionTakesNextValue(word: string, options: ReaderOptions): boolean {
  if (word.startsWith("--")) {
    if (word.includes("=")) return false;
    return options.long.filter((one) => one.startsWith(word)).length === 1;
  }
  for (let at = 1; at < word.length; at++) {
    if (!options.short.includes(word[at] as string)) continue;
    return at === word.length - 1;
  }
  return false;
}

/** The file operands of a file reader, `-` kept as the stdin operand; an option's value is no file. */
function fileOperands({ head, args }: SegmentCommand): readonly string[] {
  if (!FILE_READERS.has(head)) return [];
  const operands: string[] = [];
  let afterEnd = false;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index] as string;
    const bare = withoutQuotes(arg);
    if (afterEnd || bare === "-" || !bare.startsWith("-") || bare.length === 1) {
      operands.push(arg);
      continue;
    }
    if (bare === "--") { afterEnd = true; continue; }
    if (optionTakesNextValue(bare, FILE_READER_OPTIONS[head] ?? NO_READER_OPTIONS)) index++;
  }
  return operands;
}

/** The files whose content this command prints, none left out unsaid. */
function printedFiles(given: SegmentCommand): readonly HandedText[] {
  const files = fileOperands(given).filter((arg) => withoutQuotes(arg) !== "-");
  return files.length > MAX_PRINTED_FILES
    ? [{ kind: "unread", source: `the output of ${given.head}`, reason: `it prints more than ${MAX_PRINTED_FILES} files` }]
    : files.map(fileNamed);
}

/** What `echo` or `printf` prints (core/shell-printed-text), or else the words a command is given, with one layer of
 *  quotes off and with all of them: an over-approximation that only ever judges more text. */
function printedWords(command: string, { head, args }: SegmentCommand, budget: ReadingBudget): readonly HandedText[] {
  const source = `the output of ${JSON.stringify(command)}`;
  const asPrinted = literalFrom(source);
  const words = commandAsSplit(command)?.args ?? [];
  if (isPrinter(head)) return printedBy(head, words, budget).map((one) => (one.kind === "text" ? asPrinted(one.text) : { ...one, source }));
  return [...new Set([args, words.map(withoutQuotes)].map((given) => given.join(" ").replace(/\\n/g, "\n")))].map(asPrinted);
}

/**
 * What a substitution prints for a shell to run: the files and the words that a
 * printer in it is given, a here-document or a here-string in it, and what a
 * substitution in it prints. What any other program makes of its words is that
 * program's to know (`eval "$(ssh-agent -s)"`). A body is read again at each
 * depth it holds, so each reading is paid for from `budget`.
 */
function printedIn(body: string, depth: number, budget: ReadingBudget): readonly HandedText[] {
  if (depth > MAX_SUBSTITUTION_DEPTH) return [{ kind: "unread", source: "the output of a substitution", reason: "it is nested too deeply" }];
  if (!spend(budget, body.length)) return [TOO_MUCH_TO_READ];
  const inner = scanSubstitutions(body, () => [OPAQUE_PART]).bodies;
  return [
    ...heredocsAsLines([body]).map(literalFrom("a here-document in a substitution")),
    ...pipeChains(body).flat().map(calledCommand).flatMap((command) => {
      const given = segmentCommand(command);
      return [...printedFiles(given), ...(isPrinter(given.head) ? printedWords(command, given, budget) : []), ...passedTexts(command, given)];
    }),
    ...inner.flatMap((one) => printedIn(one, depth + 1, budget)),
  ];
}

// ── What reaches a stdin ─────────────────────────────────────────────────────

/** A segment in its place: as written, its command, as text and `given` its words, its substitutions, and, each asked for
 *  once, the words it prints, what its substitutions print and what its here-documents hold, with what the substitutions in
 *  them print. */
type Site = Readonly<{
  text: string;
  command: string;
  given: SegmentCommand;
  bodies: readonly string[];
  words: () => readonly HandedText[];
  printed: () => readonly HandedText[];
  documents: () => readonly HandedText[];
}>;

const siteWithin = (budget: ReadingBudget) => ({ text, bodies, documents }: SegmentWithNested): Site => {
  const once = (read: () => readonly HandedText[]): (() => readonly HandedText[]) => {
    let known: readonly HandedText[] | null = null;
    return () => (known ??= read());
  };
  const command = calledCommand(text);
  const given = segmentCommand(command);
  return {
    text,
    command,
    given,
    bodies,
    words: once(() => printedWords(command, given, budget)),
    printed: once(() => bodies.flatMap((body) => printedIn(body, 0, budget))),
    documents: once(() => documents.flatMap(({ text: body, substitutions }) => [
      ...(body === null ? [] : [literalFrom("a here-document")(body)]),
      ...substitutions.flatMap((one) => printedIn(one, 0, budget)),
    ])),
  };
};

/** Is this redirect one of stdin? Where no descriptor is written, `<` and what begins with it are, and `>` is not. */
const isOfStdin = ({ fd, operator }: RedirectOperand): boolean => (fd === "" ? operator.startsWith("<") : /^0+$/.test(fd));

/** What the redirects of `segment` give on stdin, each form of them, `printed` being what its substitutions print. */
function redirectedTexts(segment: string, printed: Site["printed"]): readonly HandedText[] {
  let isPrinted = false;
  const given = redirectOperands(segment).flatMap((redirect): readonly HandedText[] => {
    const { operator, operand } = redirect;
    // A here-string on another descriptor counts, whoever reads it there.
    if (operand === undefined || (operator !== "<<<" && !isOfStdin(redirect))) return [];
    // `<&3` and `0>&3` are one redirect, and its plain spelling is the second.
    if (operator === "<&" || operator === ">&") {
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

/** What a command prints of what it is redirected from: each text, and a file where it copies its stdin (`cat < f`, or the
 *  `< f` that is all of a `$(< f)`). */
function passedTexts(command: string, given: SegmentCommand): readonly HandedText[] {
  const operands = fileOperands(given);
  const copiesStdin = given.head === "" || (FILE_READERS.has(given.head) &&
    (operands.length === 0 || operands.some((arg) => withoutQuotes(arg) === "-")));
  return redirectedTexts(command, NOTHING_PRINTED).filter(({ kind }) => kind !== "file" || copiesStdin);
}

/** What `producer` writes into a pipe: what it prints, what a substitution in it prints, and what it is given to pass on. */
function writtenTexts({ text, command, given, words, printed, documents }: Site): readonly HandedText[] {
  const files = printedFiles(given);
  return [...(files.length > 0 ? files : words()), ...(holdsAnyTag(text) ? printed() : []), ...passedTexts(command, given), ...documents()];
}

/** Every text that reaches the stdin of what `reader` redirects, a command or a compound that ends there, from its
 *  redirects and from the commands that write into its pipe: the one answer for both. */
const stdinTexts = (reader: Site | null, producers: readonly Site[]): readonly HandedText[] =>
  distinct([...(reader === null ? [] : [...redirectedTexts(reader.text, reader.printed), ...reader.documents()]), ...producers.flatMap(writtenTexts)]
    .filter(isShown));

/** Who runs what comes on stdin: a shell, another interpreter, or nobody. */
type StdinReader = StdinRun["kind"];

/**
 * Who runs the stdin of each command of a line, by the answer here-documents
 * have (core/shell-heredoc): the command itself, a function it calls, or, where
 * it only reads, a command of the line that runs what was read (`read l;
 * eval "$l"`). Which variable goes from the one to the other is not followed.
 */
function stdinReaders(sites: readonly Site[]): readonly StdinReader[] {
  const uses = sites.map(({ command, bodies }) => stdinUse(command, bodies));
  const functions: Functions = { names: functionNames(sites.map(({ text }) => text).join("\n")), run: () => runTogether(uses) };
  const isReadTextRun = uses.some(({ executes }) => executes);
  return sites.map(({ command }, at) =>
    (uses[at].reads && isReadTextRun ? "shell" : strongest(uses[at].run, functionsRun(command, functions)).kind));
}

/** Is this word one substitution's output and nothing else? */
const isOutput = (word: string): boolean => {
  const text = withoutQuotes(word).trim();
  return text.length === 1 && holdsAnyTag(text);
};

/** May this command's shell run what a substitution prints: somewhere in a program, or in the script it reads? */
function readsPrinted({ command, given: { head, args, reading } }: Site): boolean {
  const scripts = head === "source" || head === "." ? args.slice(0, 1) : reading?.family === "shell" ? scriptWords(reading) : [];
  return wordPrograms(command).some(holdsAnyTag) || scripts.some(isOutput);
}

/**
 * What each command of a chain runs where it stands. A pipe carries what was
 * written since a program of the same family last read its own from it: that one
 * got the rest, and to give it to each of them again would cost the square of
 * the chain.
 */
function chainTexts(sites: readonly Site[], readers: readonly StdinReader[]): readonly SegmentTexts[] {
  return sites.map((site, index) => {
    const reader = readers[index];
    const printed = readsPrinted(site) ? site.printed() : [];
    return {
      programs: [...wordPrograms(site.command), ...printed.flatMap((one) => (one.kind === "literal" ? [one.text] : []))],
      printed: printed.flatMap((one) => (one.kind === "literal" ? [] : [one])),
      stdin: reader === "data" ? null : { reader, texts: stdinTexts(site, sites.slice(index === 0 ? 0 : readers.lastIndexOf(reader, index - 1) + 1, index)) },
    };
  });
}

/** The word a compound other than a group or a subshell begins with, behind what may stand before a pipeline. */
const COMPOUND_START = /^(?:(?:!|time(?:\s+-p)?)\s+)*(?:if|for|select|while|until|case)(?![^\s<>])/;
/** The word a segment begins with where a compound other than a subshell ends: what follows is redirected for all of it. */
const COMPOUND_END = /^(?:fi|done|esac|\})(?=$|[\s<>]|&>)/;
/** A loop opener and closer, around which a later `exec` redirect is seen by a later iteration. */
const LOOP_START = /^(?:(?:!|time(?:\s+-p)?)\s+)*(?:for|select|while|until)(?=$|[\s<>])/;
const LOOP_END = /^done(?=$|[\s<>]|&>)/;
/** Is this an `exec` with no program, whose redirects are those of every command after it? */
const redirectsTheLine = (command: string): boolean => commandAsSplit(command)?.head === "exec";
/** What `commandWords` splits off that marks no compound: the braces of a parameter, one that never closes too, those that
 *  hold no blank (`{}`, `{a,b}`), and the `()` of a function. */
const NO_COMPOUND_MARK = /\$\{[^}]*(?:\}|$)|\{[^\s{}]*\}|\(\s*\)/g;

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
function compoundTexts(chains: readonly (readonly Site[])[], readers: readonly StdinReader[]): readonly HandedText[] {
  const first = readers.indexOf("shell");
  const last = readers.lastIndexOf("shell");
  if (first === -1) return [];
  const sites = chains.flat();
  const isReachedByPipe = chains
    .flatMap((chain) => chain.map(({ text }, index) => index > 0 && (endsCompound(chain[index - 1].text) || startsCompound(text))))
    .slice(0, last + 1).includes(true);
  const loops = sites.some(({ text }) => LOOP_START.test(text)) && sites.some(({ text }) => LOOP_END.test(text));
  return [
    ...stdinTexts(null, isReachedByPipe ? sites : []),
    ...sites.filter(({ text, command }, at) => (at >= first && endsCompound(text)) || ((at < last || loops) && redirectsTheLine(command)))
      .flatMap((site) => stdinTexts(site, [])),
  ];
}

/** The action of each trap a command sets, with what its substitutions print for it. */
const trapTexts = ({ command, printed }: Site): readonly HandedText[] => {
  const actions = trapActions(command);
  return [...actions.map(literalFrom("the action of a trap")), ...(actions.some(holdsAnyTag) ? printed() : [])];
};

/** Every text `line` hands to a program that runs it. Cutting the line was paid for; what is printed on it, and what is read
 *  of it again, is paid from `budget`; where that ends some are left out, and an `unread` one stands for them. */
export function lineTexts(line: CutLine, budget: ReadingBudget): LineTexts {
  const chains = line.map((chain) => chain.map(siteWithin(budget)));
  const sites = chains.flat();
  const readers = stdinReaders(sites);
  let next = 0;
  const now = chains.map((chain) => chainTexts(chain, readers.slice(next, next += chain.length)));
  const later = [...sites.flatMap(trapTexts), ...compoundTexts(chains, readers)];
  return { chains: now, later: isSpent(budget) ? [...later, TOO_MUCH_TO_READ] : later };
}

/** Every text a line hands to a shell of its own, now or later (`lineTexts`), each literal text once. */
export function nestedShellTexts(line: CutLine, budget: ReadingBudget): readonly ShellText[] {
  const { chains, later } = lineTexts(line, budget);
  const segments = chains.flat();
  const handed: readonly HandedText[] = [
    ...segments.flatMap(({ programs }) => programs).map(literalFrom("the words of a command")),
    ...segments.flatMap(({ printed, stdin }) => [...printed, ...(stdin?.reader === "shell" ? stdin.texts : [])]),
    ...later,
  ];
  return distinct(handed.flatMap((one) => (one.kind === "file" ? [] : [one])));
}
