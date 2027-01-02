/**
 * The net under the detailed reading of a command, for both Bash guards.
 *
 * core/shell-nested-programs and core/shell-heredoc follow each text of a line
 * to the program that runs it, and a guard judges what they open. A route that
 * they do not know leaves its text unjudged. So a command that holds a program
 * known to run texts, in either of its spellings (`launching`), has these texts
 * judged too, whoever may get them: what `echo` and `printf` print, a
 * here-document, a here-string, and what a variable is given. No route is named
 * here.
 *
 * What a guard has judged already it does not judge a second time, and the guard
 * says which that is (`isJudged`), so a route added to the detailed reading
 * needs no entry here.
 *
 * What of the command was not read is said (`unread`), and a guard refuses it: a
 * line nested too deeply, and what the reading budget did not hold.
 *
 * The net is not whole. Left out, because it hands no program a text or because
 * refusing it cost too many commands that change nothing (ADR-0179 has the
 * numbers), are the operands of other commands; what goes to a named file from a
 * command that only reads or prints; a Git or GitHub message; a value of one
 * word; and any value where the only program that may run it is no shell. Out of
 * reach are a text built at runtime, and a program that `textRunner` does not
 * know to run texts.
 *
 * Pure.
 */

import { calledCommand, commandAsSplit, headBase, placedPipeChains, segmentWords, withoutQuotes } from "./shell-command-head";
import { functionNames, MAX_SUBSTITUTION_DEPTH, splitHeredocs } from "./shell-heredoc";
import {
  INTERPRETER_HEADS, inlinePrograms, isShell, readInterpreter, runsStdin, type InlineProgram, type InterpreterFamily,
} from "./shell-inline-program";
import { plainReading } from "./shell-line-lexer";
import { hasRuntimePart, isSpent, PARSED_COST, spend, type ReadingBudget } from "./shell-match-views";
import {
  placeNested, TOO_MUCH_TO_READ, trapActions, wordPrograms, type SegmentWithNested, type ShellText,
} from "./shell-nested-programs";
import { isPrinter, printedBy } from "./shell-printed-text";
import { redirectOperands } from "./shell-redirects";
import { scanSubstitutions } from "./shell-substitution";
import { holdsAnyTag, OPAQUE_PART } from "./shell-word-parts";
import { READ_ONLY_STATE_COMMANDS } from "./tool-vocabulary";

/** A text on a line that no reading of the line opened, and where it stands; or, `unread`, what of the line was not read.
 *  A guard refuses an unread one: whatever it is, a program on the line may run it. */
export type LooseText = ShellText;
type WrittenText = Extract<LooseText, { kind: "literal" }>;

/** What stands deeper in a line than the guards read. */
const TOO_DEEP: LooseText = Object.freeze({ kind: "unread", source: "a command nested in this line", reason: "it is nested too deeply" });

/** How to write a command that a guard refuses for such a text. */
export const LOOSE_TEXT_ADVICE =
  "If it is only text, write it to a file with the Write tool, or give it a Bash call of its own with no shell or interpreter in it. If it is to run, write the command out on the line.";

// ── Who may run a text ───────────────────────────────────────────────────────

/** Any of `names` as a whole word or the last part of a path, with or without a version (python3.12, zsh-5.9). */
const named = (names: readonly string[]): string => `(?<![\\w.-])(?:${names.join("|")})(?:-?\\d[\\d.]*)?(?![\\w./-])`;

/** A program or a builtin that runs a text as shell commands, or that gives one to a program that may. Each alternative
 *  begins at a character that decides it, so a search takes time by the length of what it reads. */
const RUNS_SHELL_TEXT = new RegExp([
  named([...INTERPRETER_HEADS.filter(isShell), "busybox", "eval", "source", "xargs", "trap", "coproc", "parallel"]),
  // `. file`, where a command may begin.
  String.raw`(?<=(?:^|[;&|({!\n]|\b(?:then|do|else|elif|if|while|until|time|command|builtin)\s)\s*)\.\s`,
  String.raw`(?<![\w-])-(?:exec|execdir|ok|okdir)\b`,
  "SHELL",
].join("|"));
/** A program that runs a text only with a word behind it: `env -S`, and an `exec` that redirects the line. */
const RUNS_SHELL_TEXT_WITH: readonly (readonly [program: RegExp, word: RegExp])[] = [[/\benv\b/, /\s-(?:\w*S|-s)/], [/\bexec\b/, /</]];
/** An interpreter that runs a text as code of its own. */
const RUNS_CODE = new RegExp(named(INTERPRETER_HEADS.filter((head) => !isShell(head))));

/** `text` without the marks a shell further in takes off: quotes, backslashes, and the escapes that stand for a character. */
const withoutMarks = (text: string): string => text
  .replace(/\\\n/g, "")
  .replace(/\\(?:x([0-9A-Fa-f]{1,2})|u([0-9A-Fa-f]{1,4})|0?([0-7]{1,3}))/g, (_, byte?: string, unit?: string, octal?: string) =>
    String.fromCharCode(octal === undefined ? parseInt(byte ?? unit ?? "", 16) : parseInt(octal, 8)))
  .replace(/\\n/g, "\n").replace(/\\t/g, "\t")
  .replace(/['"\\]/g, "");

/** Does one of `commands` hold such a program and, behind the first place it stands, its word? */
const runsWithWord = (commands: string): boolean => commands.split(/[;&|\n]/).some((command) =>
  RUNS_SHELL_TEXT_WITH.some(([program, word]) => {
    const at = command.search(program);
    return at !== -1 && word.test(command.slice(at));
  }));

/** What `commands` hold that may run a text: a shell, only another interpreter, or nothing. */
function textRunner(commands: string): "shell" | "code" | null {
  const plain = withoutMarks(commands);
  if (RUNS_SHELL_TEXT.test(plain) || runsWithWord(plain)) return "shell";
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
function launchingWords({ segment, command }: Command): string {
  if (textRunner(segment) === null) return "";
  const { head, args } = commandAsSplit(command) ?? { head: "", args: [] };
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

/** Does all that `command` prints go to a file? Redirections apply in order: a later fd dup or device redirect overrides
 *  an earlier file, and one unread target makes the answer no. A name the shell completes is a file, unless the whole
 *  command names a device. */
const goesToFile = (command: string, namesDevice: boolean): boolean => {
  let toFile = false;
  for (const { fd, operator, operand } of redirectOperands(command)) {
    if (!/^1?$/.test(fd)) continue;
    if (WRITES_FILE.has(operator)) {
      toFile = operand !== undefined && !holdsAnyTag(operand) && !DEVICE.test(withoutQuotes(operand)) && !(namesDevice && hasRuntimePart(operand));
    } else if (operator === ">&" || operator === "<>") {
      toFile = false;
    }
  }
  return toFile;
};

/** Is `command` one that runs nothing of what it is given, whatever its words are (`READ_ONLY_STATE_COMMANDS`)? Only by its
 *  exact name, and where the line gives that name to no function. */
const onlyReads = (command: string, functions: ReadonlySet<string>): boolean => {
  const name = withoutQuotes(segmentWords(command)[0] ?? "");
  return READ_ONLY_STATE_COMMANDS.has(name) && !functions.has(name);
};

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
/** A scalar or subscripted assignment word, `+=` included, and the prefix of an array assignment. */
const ASSIGNMENT_VALUE = /^[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?\+?=/;
const ARRAY_PREFIX = /^[A-Za-z_][A-Za-z0-9_]*\+?=\(/;

/** One command of a line, the segment it stands in, and the here-documents it is redirected from. */
type Command = Readonly<{ segment: string; command: string; documents: SegmentWithNested["documents"] }>;

const writtenText = (text: string, source: string): WrittenText => ({ kind: "literal", text, source });

/** The values `command` gives to variables, the words of a call to one of the command's `functions` among them. */
function keptValues({ command }: Command, functions: ReadonlySet<string>): readonly WrittenText[] {
  const words = segmentWords(command);
  const keepsAll = KEEPS_WORDS.test(command) || functions.has(withoutQuotes(words[0] ?? ""));
  return words
    .flatMap((word, index) => {
      const trimmed = word.replace(/\)$/, "");
      if (keepsAll) {
        const array = index === 0 ? ARRAY_PREFIX.exec(trimmed) : null;
        const value = array === null ? trimmed : trimmed.slice(array[0].length);
        return value === "" ? [] : [value];
      }
      const assignment = ASSIGNMENT_VALUE.exec(trimmed);
      return assignment === null ? [] : [trimmed.slice(assignment[0].length)];
    })
    .map(withoutQuotes).filter(isCommandLine).map((text) => writtenText(text, "the value of a variable"));
}

/** What `echo` or `printf` prints, or why the guard cannot tell it. What it cannot tell is kept as unread beside the words
 *  it was given: a shell must refuse the unread text, while another interpreter meets only the words. */
function printedTexts({ command }: Command, budget: ReadingBudget): readonly LooseText[] {
  const { head, args } = commandAsSplit(command) ?? { head: "", args: [] };
  if (!isPrinter(head)) return [];
  const words = args.map(withoutQuotes).join(" ");
  return printedBy(head, args, budget).flatMap((one): readonly LooseText[] => one.kind === "text"
    ? [writtenText(one.text, `what ${head} prints`)]
    : [{ kind: "unread", source: `what ${head} prints`, reason: one.reason }, writtenText(words, `what ${head} prints`)]);
}

/** The texts that a command prints or is given on a stdin. */
const passedTexts = (one: Command, budget: ReadingBudget): readonly LooseText[] => [
  ...printedTexts(one, budget),
  ...redirectOperands(one.command).flatMap(({ operator, operand }) =>
    (operator === "<<<" && operand !== undefined ? [writtenText(withoutQuotes(operand), "a here-string")] : [])),
  ...one.documents.flatMap(({ text }) => (text === null ? [] : [writtenText(text, "a here-document")])),
];

/** One line as its commands, chain by chain, and the lines nested in it. */
type ReadLine = Readonly<{ chains: readonly (readonly Command[])[]; nested: readonly string[] }>;

function readLine(line: string): ReadLine {
  const heredocs = splitHeredocs(line);
  const scan = scanSubstitutions(heredocs.stripped, () => [OPAQUE_PART]);
  const placed = placeNested(placedPipeChains(scan.rebuilt), scan.rebuilt, scan, heredocs.documents);
  const chains = placed.chains.map((chain) => chain.map(({ text, documents }): Command => ({ segment: text, command: calledCommand(text), documents })));
  return {
    chains,
    nested: [
      ...scan.bodies, ...heredocs.bodies.map(({ text }) => text), ...heredocs.documents.flatMap(({ substitutions }) => substitutions),
      ...chains.flat().flatMap(({ command }) => [...wordPrograms(command), ...trapActions(command)]),
    ],
  };
}

/** A text as it is written and in its plain spelling (core/shell-line-lexer), each once: a guard judges both. One of which
 *  some words are not known has no plain spelling, and the guard that judges it refuses it for that. */
const spellingsOf = (text: string): readonly string[] => {
  const plain = plainReading(text);
  return plain.kind === "unspelled" ? [text] : [...new Set([text, plain.text])];
};

/** Each of `spellings` of one command and every line nested in them, in both spellings and each once, as far as `budget`
 *  goes; null where one is nested more deeply than a guard reads. */
function readLines(spellings: readonly string[], budget: ReadingBudget): readonly ReadLine[] | null {
  const seen = new Set<string>();
  let isTooDeep = false;
  const readFrom = (line: string, depth: number): readonly ReadLine[] => {
    if (line.trim() === "" || seen.has(line)) return [];
    if (depth > MAX_SUBSTITUTION_DEPTH) isTooDeep = true;
    if (isTooDeep || !spend(budget, line.length * PARSED_COST)) return [];
    seen.add(line);
    const read = readLine(line);
    return [read, ...read.nested.filter((one) => !seen.has(one)).flatMap(spellingsOf).flatMap((one) => readFrom(one, depth + 1))];
  };
  const lines = spellings.flatMap((line) => readFrom(line, 0));
  return isTooDeep ? null : lines;
}

/** Does `printf -v` write its text into a variable instead of stdout? */
const printfToVariable = (command: string): boolean => {
  const { head, args } = commandAsSplit(command) ?? { head: "", args: [] };
  return isPrinter(head) && args.some((word) => withoutQuotes(word).startsWith("-v"));
};

/** Does `echo` or `printf` print here, and into no file and no variable? */
function onlyPrints({ segment, command }: Command): boolean {
  return isPrinter(commandAsSplit(command)?.head ?? "") && !printfToVariable(command) &&
    !redirectOperands(segment).some(({ operator }) => WRITES_FILE.has(operator));
}

/** What of a command that was read as `lines` may run a text. What it prints is a name of a program only where one of its
 *  words is a program that the shell names at runtime (`$(f) <<E`, `timeout 5 $x`). */
function launching(lines: readonly ReadLine[]): string {
  const commands = lines.flatMap(({ chains }) => chains.flat());
  const others = commands.filter((one) => !onlyPrints(one));
  const mayRunPrinted = others.some(({ segment }) => hasRuntimePart(segment));
  return (mayRunPrinted ? commands : others).map(launchingWords).join("\n");
}

/**
 * Every text of `command` that a program on it may run and that `isJudged`
 * does not know, each once, as it stands and without the marks that may hide a
 * name in it (`withoutMarks`), and what of the command was not read. None on a
 * command that runs no text: what a here-document says of a shell runs nothing.
 * The reading is paid from `budget`, and says so where it ends with it.
 */
export function looseTexts(command: string, budget: ReadingBudget, isJudged: (text: string) => boolean = () => false): readonly LooseText[] {
  if (!spend(budget, command.length)) return [TOO_MUCH_TO_READ];
  const spellings = spellingsOf(command);
  if (spellings.every((one) => textRunner(one) === null)) return [];
  const lines = readLines(spellings, budget);
  // What was not read may hold the program as well as its text.
  if (lines === null) return [TOO_DEEP];
  if (isSpent(budget)) return [TOO_MUCH_TO_READ];
  const runner = textRunner(launching(lines));
  if (runner === null) return [];
  const whole = spellings.join("\n");
  const functions = functionNames(whole);
  const namesDevice = DEVICE.test(withoutMarks(whole));
  /** Does what `command` prints and is given end in a file? A program that may run what it is given does not only print it,
   *  and `printf -v` binds a variable rather than printing. */
  const isKept = (one: string): boolean => !printfToVariable(one) && goesToFile(one, namesDevice) && onlyReads(one, functions);
  const texts = lines.flatMap(({ chains }) => chains).flatMap((chain) => {
    const passed = isMessage(chain.map((one) => one.command)) ? [] : chain.filter((one) => !isKept(one.command)).flatMap((one) => passedTexts(one, budget));
    return [...passed, ...(runner === "shell" ? chain.flatMap((one) => keptValues(one, functions)) : [])];
  }).filter((one) => one.kind !== "unread" || runner === "shell");
  const found = new Map<string, WrittenText>();
  const unread: LooseText[] = [];
  for (const one of texts) {
    if (one.kind === "unread") { unread.push(one); continue; }
    const { text, source } = one;
    if (isJudged(text)) continue;
    for (const form of [text, withoutMarks(text)]) {
      if (form.trim() !== "" && !found.has(form)) found.set(form, writtenText(form, source));
    }
  }
  const judged = [...unread, ...found.values()];
  return isSpent(budget) ? [...judged, TOO_MUCH_TO_READ] : judged;
}
