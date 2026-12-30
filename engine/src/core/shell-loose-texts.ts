/**
 * The net under the detailed reading of a command, for both Bash guards.
 *
 * core/shell-nested-programs and core/shell-heredoc follow each text of a line
 * to the program that runs it, and a guard judges what they open. A route that
 * they do not know leaves its text unjudged. So a command that holds anything
 * that runs text (`launching`) has each of its other texts judged too, whoever
 * may get it: what `echo` and `printf` print, a here-document, a here-string,
 * and what a variable is given. No route is named here, and none is ruled out.
 *
 * What a guard opened, by any route, it does not judge a second time: it asked
 * for that very text (`isOpened`), so a route added to the detailed reading
 * needs no entry here.
 *
 * Left out, because it hands no program a text or because refusing it cost too
 * many commands that change nothing (ADR-0179 has the numbers): the operands of
 * other commands, a text that goes to a named file or into a Git or GitHub
 * message, a value of one word, and a value where only an interpreter other than
 * a shell could run it. Out of reach: a text built at runtime, and a launcher
 * that is not in `RUNS_SHELL_TEXT`.
 *
 * Pure.
 */

import { ASSIGNMENT_WORD, headBase, placedPipeChains, segmentWords, withoutQuotes } from "./shell-command-head";
import { functionNames, MAX_SUBSTITUTION_DEPTH, splitHeredocs } from "./shell-heredoc";
import {
  INTERPRETER_HEADS, inlinePrograms, isShell, readInterpreter, runsStdin, type InlineProgram, type InterpreterFamily,
} from "./shell-inline-program";
import { hasRuntimePart, PARSED_COST, spend, type ReadingBudget } from "./shell-match-views";
import { calledCommand, commandAsSplit, placeNested, trapActions, wordPrograms, type SegmentWithNested } from "./shell-nested-programs";
import { isPrinter, printedBy } from "./shell-printed-text";
import { redirectOperands } from "./shell-redirects";
import { scanSubstitutions } from "./shell-substitution";
import { holdsAnyTag, OPAQUE_PART } from "./shell-word-parts";

/** A text on a line that no reading of the line opened, and where it stands. */
export type LooseText = Readonly<{ text: string; source: string }>;

/** How to write a command that a guard refuses for such a text. */
export const LOOSE_TEXT_ADVICE =
  "If it is only text, write it to a file with the Write tool, or give it a Bash call of its own with no shell or interpreter in it. If it is to run, write the command out on the line.";

// ── Who may run a text ───────────────────────────────────────────────────────

/** Any of `names` as a whole word or the last part of a path, with or without a version (python3.12, zsh-5.9). */
const named = (names: readonly string[]): string => `(?<![\\w.-])(?:${names.join("|")})(?:-?\\d[\\d.]*)?(?![\\w./-])`;

/** A program or a builtin that runs a text as shell commands, or that gives one to a program that may. */
const RUNS_SHELL_TEXT = new RegExp([
  named([...INTERPRETER_HEADS.filter(isShell), "busybox", "eval", "source", "xargs", "trap", "coproc", "parallel"]),
  // `. file`, where a command may begin.
  String.raw`(?:^|[;&|({!\n]|\b(?:then|do|else|elif|if|while|until|time|command|builtin)\s)\s*\.\s`,
  String.raw`(?<![\w-])-(?:exec|execdir|ok|okdir)\b`,
  String.raw`\benv\b[^;&|\n]*\s-(?:\w*S|-s)`,
  String.raw`\bexec\b[^;&|\n]*<`,
  "SHELL",
].join("|"));
/** An interpreter that runs a text as code of its own. */
const RUNS_CODE = new RegExp(named(INTERPRETER_HEADS.filter((head) => !isShell(head))));

/** `text` without the marks a shell further in takes off: quotes, backslashes, and the escapes that stand for a character. */
const withoutMarks = (text: string): string => text
  .replace(/\\\n/g, "")
  .replace(/\\(?:x([0-9A-Fa-f]{1,2})|u([0-9A-Fa-f]{1,4})|0?([0-7]{1,3}))/g, (_, byte?: string, unit?: string, octal?: string) =>
    String.fromCharCode(octal === undefined ? parseInt(byte ?? unit ?? "", 16) : parseInt(octal, 8)))
  .replace(/\\n/g, "\n").replace(/\\t/g, "\t")
  .replace(/['"\\]/g, "");

/** What `commands` hold that may run a text: a shell, only another interpreter, or nothing. */
function textRunner(commands: string): "shell" | "code" | null {
  const plain = withoutMarks(commands);
  if (RUNS_SHELL_TEXT.test(plain)) return "shell";
  return RUNS_CODE.test(plain) ? "code" : null;
}

/** May the shell of the line make a part of this program, or a shell that is given it run a word of its own (`sh -c '$0' x`)? */
const isBuiltAtRuntime = ({ word }: InlineProgram, family: InterpreterFamily): boolean =>
  hasRuntimePart(family === "shell" || word.includes('"') ? word : word.replace(/'[^']*'/g, ""));

/**
 * What of a segment may run a text beside it. An interpreter that takes its
 * whole program from its own words runs none: its stdin is data to it
 * (`awk '{a}' <<E`), and a shell's program is a line that is read by itself.
 * So its name and its program are left out, and its other words are not: a
 * script may start a program that they name. An applet of busybox is judged by
 * its own name.
 */
function launchingWords(segment: string): string {
  if (textRunner(segment) === null) return "";
  const { head, args } = commandAsSplit(calledCommand(segment)) ?? { head: "", args: [] };
  const reading = readInterpreter(head, args);
  const isBusybox = head === "busybox";
  if (reading === null && !isBusybox) return segment;
  const programs = reading === null ? [] : inlinePrograms(reading);
  if (reading !== null && (runsStdin(reading) || programs.some((program) => isBuiltAtRuntime(program, reading.family)))) return segment;
  const words = segmentWords(segment);
  const at = words.findIndex((word) => headBase(withoutQuotes(word)) === head);
  const names = isBusybox && reading !== null ? [at, at + 1] : [at];
  return words.filter((word, index) => !names.includes(index) && !programs.some((program) => program.word === word)).join(" ");
}

// ── Where a text goes ────────────────────────────────────────────────────────

/** The operators that send the output of a command to the file they name. */
const WRITES_FILE: ReadonlySet<string> = new Set([">", ">>", ">|", "&>", "&>>"]);
/** An open descriptor or a connection, by its path or by one that ends in a runtime part. `/dev/null` keeps nothing, and
 *  what else stands in `/dev`, or in another directory of that name, is as good as a file. */
const DEVICE = /\/dev\/+(?:std|fd\b|tcp\/|udp\/)|(?<![\w.~-])\/dev\/+[$`]|\/proc\//;

/** Does all that `command` prints go to a file? A name the shell completes is one, unless the whole command names a device. */
const goesToFile = (command: string, namesDevice: boolean): boolean => redirectOperands(command).some(({ fd, operator, operand }) =>
  WRITES_FILE.has(operator) && /^1?$/.test(fd) && operand !== undefined && !holdsAnyTag(operand) &&
  !DEVICE.test(withoutQuotes(operand)) && !(namesDevice && hasRuntimePart(operand)));

/** A command that keeps its stdin as a message or a body: none of these runs it, and a Git option before the subcommand
 *  could (`-c alias.x=!sh`). */
const KEEPS_MESSAGE = /^(?:git (?:-C \S+ )?(?:commit|tag|notes)|gh (?:pr|issue|release|api)) /;

/** Does the text that a pipe-chain of `commands` writes end in such a message? Only printers and `cat` may stand before. */
const isMessage = (commands: readonly string[]): boolean =>
  KEEPS_MESSAGE.test(`${commands.at(-1) ?? ""} `) && commands.slice(0, -1).every((command) => {
    const head = commandAsSplit(command)?.head ?? "";
    return !holdsAnyTag(command) && (isPrinter(head) || head === "cat");
  });

// ── The texts of one line ────────────────────────────────────────────────────

/** Is a value more than one word, so that a shell given it runs more than a name? */
const isCommandLine = (value: string): boolean => /[\s<>;&|]/.test(value.trim());

/** A command whose words are each a value for a variable: a loop's, the line's own (`set --`), an array's. */
const KEEPS_WORDS = /^(?:for|select|set)\s|(?:^|\s)[A-Za-z_]\w*\+?=\(/;

/** The values `command` gives to variables, the words of a call to one of the command's `functions` among them. */
function keptValues(command: string, functions: ReadonlySet<string>): readonly LooseText[] {
  const words = segmentWords(command);
  const keepsAll = KEEPS_WORDS.test(command) || functions.has(withoutQuotes(words[0] ?? ""));
  return words
    .flatMap((word) => (keepsAll ? [word.replace(/\)$/, "")] : ASSIGNMENT_WORD.test(word) ? [word.slice(word.indexOf("=") + 1)] : []))
    .map(withoutQuotes).filter(isCommandLine).map((text) => ({ text, source: "the value of a variable" }));
}

/** What `echo` or `printf` prints; the words it is given where that cannot be told. */
function printedTexts(command: string): readonly LooseText[] {
  const { head, args } = commandAsSplit(command) ?? { head: "", args: [] };
  const words = args.map(withoutQuotes).join(" ");
  return printedBy(head, args).map((one) => ({ text: one.kind === "text" ? one.text : words, source: `what ${head} prints` }));
}

/** One command of a line, and the here-documents it is redirected from. */
type Command = Readonly<{ command: string; documents: SegmentWithNested["documents"] }>;

/** The texts that `command` prints or is given on a stdin. */
const passedTexts = ({ command, documents }: Command): readonly LooseText[] => [
  ...printedTexts(command),
  ...redirectOperands(command).flatMap(({ operator, operand }) =>
    (operator === "<<<" && operand !== undefined ? [{ text: withoutQuotes(operand), source: "a here-string" }] : [])),
  ...documents.flatMap(({ text }) => (text === null ? [] : [{ text, source: "a here-document" }])),
];

/** One line as its commands, chain by chain, the segments they stand in, and the lines nested in it. */
type ReadLine = Readonly<{ chains: readonly (readonly Command[])[]; segments: readonly string[]; nested: readonly string[] }>;

function readLine(line: string): ReadLine {
  const heredocs = splitHeredocs(line);
  const scan = scanSubstitutions(heredocs.stripped, () => [OPAQUE_PART]);
  const { chains } = placeNested(placedPipeChains(scan.rebuilt), scan.rebuilt, scan, heredocs.documents);
  const commands = chains.map((chain) => chain.map(({ text, documents }): Command => ({ command: calledCommand(text), documents })));
  return {
    chains: commands,
    segments: chains.flat().map(({ text }) => text),
    nested: [
      ...scan.bodies, ...heredocs.bodies.map(({ text }) => text), ...heredocs.documents.flatMap(({ substitutions }) => substitutions),
      ...commands.flat().flatMap(({ command }) => [...wordPrograms(command), ...trapActions(command)]),
    ],
  };
}

/** `command` and every line nested in it that a guard reads, each once, as far as `budget` goes. */
function readLines(command: string, budget: ReadingBudget): readonly ReadLine[] {
  const seen = new Set<string>();
  const readFrom = (line: string, depth: number): readonly ReadLine[] => {
    if (depth > MAX_SUBSTITUTION_DEPTH || seen.has(line) || !spend(budget, line.length * PARSED_COST)) return [];
    seen.add(line);
    const read = readLine(line);
    return [read, ...read.nested.flatMap((one) => readFrom(one, depth + 1))];
  };
  return readFrom(command, 0);
}

/** Does `echo` or `printf` print here, and into no file and no variable? */
function onlyPrints(segment: string): boolean {
  const { head, args } = commandAsSplit(calledCommand(segment)) ?? { head: "", args: [] };
  return isPrinter(head) && !args.some((word) => withoutQuotes(word).startsWith("-v")) &&
    !redirectOperands(segment).some(({ operator }) => WRITES_FILE.has(operator));
}

/** What of a command that was read as `lines` may run a text. What it prints is a name of a program only where one of its
 *  words is a program that the shell names at runtime (`$(f) <<E`, `timeout 5 $x`). */
function launching(lines: readonly ReadLine[]): string {
  const segments = lines.flatMap((line) => line.segments);
  const printers = new Set(segments.filter(onlyPrints));
  const mayRunPrinted = segments.some((segment) => !printers.has(segment) && hasRuntimePart(segment));
  return segments.filter((segment) => mayRunPrinted || !printers.has(segment)).map(launchingWords).join("\n");
}

/**
 * Every text of `command` that a program on it may run and that `isOpened`
 * does not know, each once, as it stands and without the marks that may hide a
 * name in it (`withoutMarks`). None on a command that runs no text: what a
 * here-document says of a shell runs nothing. The reading is paid from `budget`,
 * and ends with it.
 */
export function looseTexts(command: string, budget: ReadingBudget, isOpened: (text: string) => boolean = () => false): readonly LooseText[] {
  if (!spend(budget, command.length) || textRunner(command) === null) return [];
  const lines = readLines(command, budget);
  const runner = textRunner(launching(lines));
  if (runner === null) return [];
  const functions = functionNames(command);
  const namesDevice = DEVICE.test(withoutMarks(command));
  const texts = lines.flatMap(({ chains }) => chains).flatMap((chain) => {
    const passed = isMessage(chain.map((one) => one.command)) ? [] : chain.filter((one) => !goesToFile(one.command, namesDevice)).flatMap(passedTexts);
    return [...passed, ...(runner === "shell" ? chain.flatMap((one) => keptValues(one.command, functions)) : [])];
  });
  const found = new Map<string, LooseText>();
  for (const { text, source } of texts.filter((one) => !isOpened(one.text))) {
    for (const form of [text, withoutMarks(text)]) {
      if (form.trim() !== "" && !found.has(form)) found.set(form, { text: form, source });
    }
  }
  return [...found.values()];
}
