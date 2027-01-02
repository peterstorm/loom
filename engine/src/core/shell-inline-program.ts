/**
 * How an interpreter reads its own argument words: every program it may run,
 * inline (`bash -c '…'`, `perl -e '…' -e '…'`, `node --eval=…`, an awk
 * program; #315, ADR-0150), from a file, from a module or from its stdin
 * (`ProgramSource`; loom#388, ADR-0209).
 *
 * One table (`INTERPRETERS`) has one row per interpreter, its option grammar
 * (`InlineGrammar`): a short-option cluster holds several letters (`perl
 * -lne`, `python3 -Sm mod`, `php -qf file`, `bash -ec`), a letter may take the
 * rest of its cluster as its value (`perl -pi.bak`, `perl -e'…'`), and an
 * option may repeat (`perl -e a -e b`).
 *
 * `readInterpreter` is the one reading of an invocation. The heredoc layer
 * (core/shell-heredoc, and the state-file guard behind it), the subagent guard
 * (core/subagent-authority) and the sandbox-receipt reader
 * (machine/extract-evidence) all take their answer from it. The guards keep no
 * list of interpreters of their own (tests/core/interpreter-reading.test.ts).
 *
 * A name stands for several programs: shells differ, awks differ, and versions
 * do. Where they read a word differently, the reading follows each way
 * (`Way`) and keeps every program one of them may run: a false refusal costs a
 * retry, a program nobody names is never judged.
 *
 * Pure.
 */

import { match } from "ts-pattern";
import { analyzeCommandHead, evaluatedText, headBase, resolvedCommand, unquote, withoutQuotes } from "./shell-command-head";
import { lexicalPath } from "./shell-path-pieces";
import { holdsAnyTag } from "./shell-word-parts";

/** Shell-family interpreters: `-c` takes the program from the first operand. */
const SH_FAMILY_HEADS: readonly string[] = ["bash", "sh", "zsh", "dash", "ksh", "ash", "fish", "csh", "tcsh"];

/** awk implementations: the program is the first operand, unless `-e`/`--source` or a program file names it. */
const AWK_HEADS: readonly string[] = ["awk", "gawk", "mawk", "nawk", "busybox-awk"];

/**
 * One program an interpreter takes inline: its text with one layer of quotes
 * off (`unquote`; `receivedPrograms` reads them all), and the raw argument
 * word that holds it — the word after the option, or the option's own cluster
 * when the program is attached (`-e'…'`).
 */
export type InlineProgram = Readonly<{ text: string; word: string }>;

/**
 * Where one program an interpreter may run comes from:
 * - `inline` — its own words;
 * - `file` — the script `word` names, as written;
 * - `module` — an installed module it runs (`python3 -m json.tool`);
 * - `stdin` — nothing else names one, `-` or a descriptor does, or it reads
 *   stdin beside its program (`python3 -i x.py`).
 */
export type ProgramSource =
  | (Readonly<{ kind: "inline" }> & InlineProgram)
  | Readonly<{ kind: "file"; word: string }>
  | Readonly<{ kind: "module"; name: string }>
  | Readonly<{ kind: "stdin" }>;

/** What reads a program: a shell (its text is command lines), awk, or any other interpreter. */
export type InterpreterFamily = "shell" | "awk" | "code";

/**
 * One invocation as its interpreter reads it: every program it may run, in the
 * order of the words that name them, stdin last. Its stdin is data when no
 * source is stdin (`runsStdin`), and an invocation with no source is a usage
 * error, which runs nothing (`node -e`).
 */
export type InterpreterReading = Readonly<{ family: InterpreterFamily; sources: readonly ProgramSource[] }>;

/** The programs a reading takes from the invocation's own words, in order. */
export const inlinePrograms = ({ sources }: InterpreterReading): readonly InlineProgram[] =>
  sources.flatMap((source) => (source.kind === "inline" ? [{ text: source.text, word: source.word }] : []));

/** The words that name a script file a reading may run. */
export const scriptWords = ({ sources }: InterpreterReading): readonly string[] =>
  sources.flatMap((source) => (source.kind === "file" ? [source.word] : []));

/** May the interpreter run its stdin as a program? Otherwise stdin is data. */
export const runsStdin = ({ sources }: InterpreterReading): boolean => sources.some(({ kind }) => kind === "stdin");

/**
 * What an option does, when it is not a plain flag:
 * - `program` — takes an inline program (`InlineGrammar.program` says where);
 * - `chunk` — the same, and the script after it still runs (`lua -e a x.lua`);
 * - `print` — the same, but with no word of its own it prints what the script or
 *   stdin evaluates to (`node -p`);
 * - `commands` — the first operand is the program (a shell's `-c`);
 * - `value` — takes the rest of its cluster as its value, or, when it ends the
 *   cluster and `next` holds, the next word (`perl -I dir`, `python3 -W
 *   ignore`); `opens` when it may name a file, and so the here-document;
 * - `option-name` — takes the next word (a shell's `-o pipefail`), `everywhere`
 *   or in bash alone;
 * - `digits` — takes the characters `length` counts from the rest of the
 *   cluster, then the cluster goes on (`perl -0777ne`, `perl -lne`);
 * - `file`, `module` — takes the program's file or module as a value; what
 *   follows is the program's own (awk alone reads on). A `file` option not
 *   `everywhere` is a plain flag to some awks;
 * - `interactive` — the interpreter also reads stdin as a program;
 * - `from-stdin` — the program is stdin, whatever operand follows (a shell's `-s`).
 */
type Program = Readonly<{ kind: "program" }>;
type Chunk = Readonly<{ kind: "chunk" }>;
type Print = Readonly<{ kind: "print" }>;
type Commands = Readonly<{ kind: "commands" }>;
type Value = Readonly<{ kind: "value"; next: boolean; opens: boolean }>;
type OptionName = Readonly<{ kind: "option-name"; everywhere: boolean }>;
type Digits = Readonly<{ kind: "digits"; length: (rest: string) => number }>;
type File = Readonly<{ kind: "file"; everywhere: boolean }>;
type Module = Readonly<{ kind: "module" }>;
type Interactive = Readonly<{ kind: "interactive" }>;
type FromStdin = Readonly<{ kind: "from-stdin" }>;

/** An option that takes a word, or part of its own. */
type Taking = Program | Chunk | Print | Value | File | Module;
/** What a whole option word may be. */
type WordOption = Program | Print | Value | File | Interactive;
type Options<Kind> = Readonly<Record<string, Kind>>;

/**
 * How one interpreter reads its options, by where an inline program is
 * (`program`), so an option its mode has no meaning for does not compile:
 * - `attached` — the rest of the letter's cluster, or else the next word (`perl -e'…'`);
 * - `next` — the next word, the letters after it still flags (`node -pe '…'`);
 * - `operand` — the first operand after the options (a shell's `-c`);
 * - `first-operand` — the first operand, unless an option named the program or
 *   its file (awk);
 * - `words` — the word after a whole option word; no clusters. `caseless` when
 *   option words match in any case (PowerShell);
 * - `applet` — no program of its own: the first operand names the applet that
 *   reads the rest (busybox).
 * `letters` are the cluster letters, and `words` the whole words (`--eval`,
 * also `--eval=…`), that are not plain flags; `subcommands` the words that are
 * neither option nor operand (`bun run x.ts`).
 */
type InlineGrammar =
  | Readonly<{ program: "attached"; letters: Options<Program | Chunk | Value | Digits | File | Module | Interactive>; words: Options<Program | Value | Interactive> }>
  | Readonly<{ program: "next"; letters: Options<Program | Print | Value | Interactive>; words: Options<Program | Print | Value | Interactive>; subcommands: readonly string[] }>
  | Readonly<{ program: "operand"; letters: Options<Commands | FromStdin | OptionName>; words: Options<Value> }>
  | Readonly<{ program: "first-operand"; letters: Options<Program | Value | File>; words: Options<Program | Value | File> }>
  | Readonly<{ program: "words"; words: Options<Program | Value | File>; caseless: boolean; subcommands: readonly string[] }>
  | Readonly<{ program: "applet" }>;

/** A grammar that reads options of its own. */
type OptionGrammar = Exclude<InlineGrammar, { program: "applet" }>;

const PROGRAM: Program = { kind: "program" };
const VALUE: Value = { kind: "value", next: true, opens: true };
/** A value that names no file, whatever it holds: an awk separator or assignment, a runtime's directory. */
const TEXT_VALUE: Value = { kind: "value", next: true, opens: false };
const ATTACHED_VALUE: Value = { kind: "value", next: false, opens: true };
const FILE: File = { kind: "file", everywhere: true };
const GAWK_FILE: File = { kind: "file", everywhere: false };
const INTERACTIVE: Interactive = { kind: "interactive" };
const STDIN: ProgramSource = { kind: "stdin" };
const digits = (pattern: RegExp): Digits => ({ kind: "digits", length: (rest) => pattern.exec(rest)?.[0].length ?? 0 });

const each = <Kind>(option: Kind, words: readonly string[]): Options<Kind> =>
  Object.fromEntries(words.map((word) => [word, option]));

const SHELL: InlineGrammar = {
  program: "operand",
  letters: { c: { kind: "commands" }, s: { kind: "from-stdin" }, o: { kind: "option-name", everywhere: true }, O: { kind: "option-name", everywhere: false } },
  words: each(VALUE, ["--rcfile", "--init-file"]),
};

/** perl: `-e`/`-E` take code and repeat; `-0` and `-l` take octal digits, `-C`
 *  digits or its flag letters, and `-i`, `-x`, `-d`, `-D` the rest of the
 *  cluster (`-pie` is `-p` with backup extension `e`, never `-e`). */
const PERL: InlineGrammar = {
  program: "attached",
  letters: {
    e: PROGRAM, E: PROGRAM,
    0: digits(/^(?:x[0-9A-Fa-f]*|[0-7]*)/), l: digits(/^[0-7]*/), C: digits(/^(?:[0-9]+|[IOEioDSAaL]*)/),
    i: ATTACHED_VALUE, x: ATTACHED_VALUE, d: ATTACHED_VALUE, D: ATTACHED_VALUE,
    I: VALUE, M: VALUE, m: VALUE,
  },
  words: {},
};

const PYTHON: InlineGrammar = {
  program: "attached",
  letters: { c: PROGRAM, W: VALUE, X: VALUE, m: { kind: "module" }, i: INTERACTIVE },
  words: { "--check-hash-based-pycs": VALUE },
};

const RUBY: InlineGrammar = {
  program: "attached",
  letters: {
    e: PROGRAM, 0: digits(/^[0-7]*/),
    C: VALUE, E: VALUE, F: VALUE, I: VALUE, r: VALUE,
    i: ATTACHED_VALUE, K: ATTACHED_VALUE, T: ATTACHED_VALUE, W: ATTACHED_VALUE, x: ATTACHED_VALUE,
  },
  words: {},
};

const JAVASCRIPT: InlineGrammar = {
  program: "next",
  letters: { e: PROGRAM, p: { kind: "print" }, r: VALUE, C: VALUE, i: INTERACTIVE },
  words: {
    "--eval": PROGRAM, "--print": { kind: "print" },
    ...each(VALUE, ["--require", "--import", "--preload", "--conditions", "--loader", "--experimental-loader", "--env-file"]),
    "--cwd": TEXT_VALUE,
    "--interactive": INTERACTIVE,
  },
  subcommands: ["run", "repl"],
};

/** php: `-r` runs code, and `-B`/`-R`/`-E` run code before, for every line of, and after the input. */
const PHP: InlineGrammar = {
  program: "attached",
  letters: { r: PROGRAM, B: PROGRAM, R: PROGRAM, E: PROGRAM, c: VALUE, d: VALUE, z: VALUE, f: FILE, F: FILE, a: INTERACTIVE },
  words: {
    ...each(PROGRAM, ["--run", "--process-begin", "--process-code", "--process-end"]),
    ...each(VALUE, ["--define", "--php-ini", "--zend-extension"]),
    "--interactive": INTERACTIVE,
  },
};

const LUA: InlineGrammar = { program: "attached", letters: { e: { kind: "chunk" }, l: VALUE, j: VALUE, i: INTERACTIVE }, words: {} };

const wholeWords = (words: Options<Program | Value | File>): InlineGrammar => ({ program: "words", words, caseless: false, subcommands: [] });

const R_LANGUAGE = wholeWords({ "-e": PROGRAM, "-f": FILE });

const POWERSHELL: InlineGrammar = {
  program: "words",
  words: {
    ...each(PROGRAM, ["-command", "-c", "-encodedcommand", "-e", "-ec"]),
    ...each(FILE, ["-file", "-f"]),
    ...each(VALUE, [
      "-executionpolicy", "-ex", "-ep", "-workingdirectory", "-wd", "-inputformat", "-outputformat", "-windowstyle", "-w", "-configurationname",
    ]),
  },
  caseless: true,
  subcommands: [],
};

const AWK: InlineGrammar = {
  program: "first-operand",
  letters: { e: PROGRAM, f: FILE, E: GAWK_FILE, F: TEXT_VALUE, v: TEXT_VALUE, i: VALUE, l: VALUE },
  words: {
    "--source": PROGRAM, "--file": GAWK_FILE,
    ...each(TEXT_VALUE, ["--field-separator", "--assign"]),
    ...each(VALUE, ["--include", "--load"]),
  },
};

/** The one table: every interpreter any Bash guard knows, and how it reads its options. */
const INTERPRETERS: Options<InlineGrammar> = {
  ...each(SHELL, SH_FAMILY_HEADS),
  busybox: { program: "applet" },
  ...each(AWK, AWK_HEADS),
  perl: PERL,
  python: PYTHON, python2: PYTHON, python3: PYTHON,
  ruby: RUBY,
  node: JAVASCRIPT, nodejs: JAVASCRIPT, bun: JAVASCRIPT,
  // deno's `eval` subcommand is not read (ADR-0150).
  deno: { program: "words", words: {}, caseless: false, subcommands: ["run", "repl"] },
  php: PHP,
  lua: LUA, luajit: LUA,
  R: R_LANGUAGE, Rscript: R_LANGUAGE,
  groovy: wholeWords({ "-e": PROGRAM }),
  octave: wholeWords(each(PROGRAM, ["--eval", "-e", "--exec"])),
  tclsh: wholeWords({ "-encoding": VALUE }),
  pwsh: POWERSHELL, powershell: POWERSHELL,
};

/** The heads of the table. */
export const INTERPRETER_HEADS: readonly string[] = Object.keys(INTERPRETERS);

/** `key`'s own entry: a word named `constructor` or `toString` reads no Object.prototype member. */
const own = <Kind>(options: Options<Kind>, key: string): Kind | undefined => (Object.hasOwn(options, key) ? options[key] : undefined);

/** `head`'s grammar, or undefined; a versioned name (`python3.12`) is its interpreter's. */
const grammarOf = (head: string): InlineGrammar | undefined => own(INTERPRETERS, head) ?? own(INTERPRETERS, head.replace(/\d[\d.]*$/, ""));

/** Is `head` a shell, by the table (a versioned name too)? busybox is one only by its applet: `readInterpreter` says. */
export const isShell = (head: string): boolean => grammarOf(head)?.program === "operand";

/** Python modules whose stdin is data: each parses, encodes or lists what it reads and runs none of it. Any other
 *  module may run it, as Python's own consoles do. */
const DATA_MODULES: ReadonlySet<string> = new Set(["json.tool", "ast", "dis", "tokenize", "base64"]);

/** A path that is an inherited descriptor: `/dev/stdin`, `/dev/fd/N`, `/proc/self/fd/N`. */
const DESCRIPTOR_PATH = /^\/(?:dev\/(?:stdin|fd\/\d+)|proc\/(?:self|thread-self|\d+)\/fd\/\d+)$/;

/**
 * Is `word` a descriptor, which a here-document may be bound to? `no` only when
 * its last segment says so in plain characters, whatever directory the shell
 * completes before it (`"$D/x.py"`). One beyond ASCII is plain to every shell,
 * unless it is a tag, which stands for text the guard does not know. A word the shell may complete to
 * `/dev/stdin`, `-` or nothing (`$X`, `*.py`), `-` itself (`--`), and one named
 * `stdin` or a number (`3` inside `/dev/fd`) `may-be` one.
 */
function descriptorNamed(word: string): "is" | "may-be" | "no" {
  const path = lexicalPath(withoutQuotes(word));
  if (DESCRIPTOR_PATH.test(path)) return "is";
  const last = path.slice(path.lastIndexOf("/") + 1);
  const isPlain = /^(?:[\w.@%+=:,~ -]|[^\x00-\x7f])+$/.test(last) && !holdsAnyTag(last);
  return isPlain && !/^(?:-+|stdin|\d+)$/.test(last) ? "no" : "may-be";
}

/** May `word` name a descriptor a here-document is bound to? The one rule, for a script, an option's value and `source`. */
export const mayNameDescriptor = (word: string): boolean => descriptorNamed(word) !== "no";

/**
 * The invocation `head args` (its words after the head, as written) as its
 * interpreter reads it, or null when no interpreter reads it. Options are read
 * up to the first operand, or `--`; whatever follows the program is its own.
 */
export function readInterpreter(head: string, args: readonly string[]): InterpreterReading | null {
  const rules = grammarOf(head);
  if (rules === undefined) return null;
  return rules.program === "applet" ? readApplet(args) : readOptions(rules, args);
}

/** busybox: the applet its first operand names reads the words after it; with no applet it is read as a shell on stdin.
 *  Only its shells and awk are interpreters. */
function readApplet(args: readonly string[]): InterpreterReading | null {
  const at = args.findIndex((arg) => unquote(arg) === "--" || !unquote(arg).startsWith("-"));
  const applet = headBase(unquote(args[at] ?? "--"));
  if (applet === "--") return { family: "shell", sources: [STDIN] };
  return applet === "awk" || isShell(applet) ? readInterpreter(applet, args.slice(at + 1)) : null;
}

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

/**
 * The shell programs a segment's command runs from its own words, each as the
 * shell that runs it receives it (`withoutQuotes`): `bash -c "…"` and `eval …`,
 * behind any wrapper. `InlineProgram.text` has one layer of quotes off, which
 * leaves `\"` in the program of `bash -c "echo \"it's\""`.
 */
export function receivedPrograms(segment: string): readonly string[] {
  const analyzed = analyzeCommandHead(segment, "as-bash-splits");
  if (analyzed === null) return [];
  const { head, args } = resolvedCommand(analyzed) ?? analyzed;
  if (head === "eval") return [evaluatedText(args)];
  const reading = readInterpreter(head, args);
  return reading?.family === "shell" ? inlinePrograms(reading).map(({ word }) => withoutQuotes(word)) : [];
}

/**
 * One way to read the words before `at`: what the first operand is then (a
 * program, a script's file, or an argument of a program already named), and
 * what runs when no operand does. `any`: the reading lost count, so each word
 * from \`at\` on, and stdin, may be the program.
 */
type Way = Readonly<{ at: number; operand: "program" | "file" | "argument" | "any"; otherwise: "stdin" | "nothing" }>;

/** Each way once, in the order first met. */
const distinct = (ways: readonly Way[]): readonly Way[] =>
  [...new Map(ways.map((way) => [`${way.at} ${way.operand} ${way.otherwise}`, way])).values()];

/** One invocation being read, and where the programs found so far are kept, local to one `readOptions` call. */
type Reading<Rules extends OptionGrammar = OptionGrammar> = Readonly<{ rules: Rules; args: readonly string[]; found: Found }>;
type Found = Map<string, Readonly<{ at: number; source: ProgramSource }>>;

const FAMILY: Readonly<Record<OptionGrammar["program"], InterpreterFamily>> = {
  attached: "code", next: "code", words: "code", operand: "shell", "first-operand": "awk",
};

/** Follow every way through the words, each once. */
function readOptions(rules: OptionGrammar, args: readonly string[]): InterpreterReading {
  const found: Found = new Map();
  const reading = { rules, args, found };
  // awk with no program is a usage error: its stdin is never one.
  const start: Way = rules.program === "first-operand"
    ? { at: 0, operand: "program", otherwise: "nothing" }
    : { at: 0, operand: "file", otherwise: "stdin" };
  const ways = new Set<string>();
  const waiting: Way[] = [start];
  for (const way of waiting) {
    const key = JSON.stringify(way);
    if (ways.has(key)) continue;
    ways.add(key);
    waiting.push(...readWord(reading, way));
  }
  const sources = [...found.values()].sort((a, b) => a.at - b.at).map(({ source }) => source);
  return { family: FAMILY[rules.program], sources };
}

const note = ({ found }: Reading, at: number, source: ProgramSource): void => {
  found.set(`${at} ${JSON.stringify(source)}`, { at, source });
};

const noteStdin = (reading: Reading): void => note(reading, Infinity, STDIN);

/** Note the script the word at `at` names (its text `word`): stdin when it is a descriptor, and both when it may be. */
function noteFile(reading: Reading, at: number, word: string): void {
  const named = descriptorNamed(word);
  if (named !== "is") note(reading, at, { kind: "file", word });
  if (named !== "no") noteStdin(reading);
}

/** Note a program: `text`, held by the argument word at `at`. */
const noteProgram = (reading: Reading, at: number, text: string): void =>
  note(reading, at, { kind: "inline", text: unquote(text), word: reading.args[at] });

/** A word as the grammar compares it: one layer of quotes off, in lower case when the interpreter ignores case. */
const optionText = (rules: OptionGrammar, raw: string): string =>
  rules.program === "words" && rules.caseless ? unquote(raw).toLowerCase() : unquote(raw);

/** A word that is an option to the grammar: `-x…`, or `+x…` for a shell (`+o pipefail`). */
const isOption = (word: string, rules: OptionGrammar): boolean =>
  word !== "--" && word.length > 1 && (word.startsWith("-") || (rules.program === "operand" && word.startsWith("+")));

/** Is the word at `at` an option to the grammar? A value there may then be none. */
const optionAt = ({ rules, args }: Reading, at: number): boolean => at < args.length && isOption(optionText(rules, args[at]), rules);

/** Read the word `way` stands at: the ways to go on after it. */
function readWord(reading: Reading, way: Way): readonly Way[] {
  const { rules, args } = reading;
  const word = way.at < args.length ? optionText(rules, args[way.at]) : null;
  if (word === null) {
    if (way.otherwise === "stdin") noteStdin(reading);
    return [];
  }
  const after = { ...way, at: way.at + 1 };
  if (way.operand === "any") {
    noteFile(reading, way.at, args[way.at]);
    noteProgram(reading, way.at, args[way.at]);
    return [after];
  }
  if ("subcommands" in rules && rules.subcommands.includes(word)) return [after];
  if (isOption(word, rules)) return readOption(reading, word, after);
  readOperand(reading, way);
  return [];
}

/**
 * Read the first word that is no option: the operand, or the `--` before it (a
 * shell's lone `-` too). bash reads the script after `--` and after `-`; php
 * ignores the word after `--`, and `-` is no such word to every shell, so
 * stdin may still be the program.
 */
function readOperand(reading: Reading, way: Way): void {
  const { rules, args } = reading;
  const shell = rules.program === "operand";
  const word = unquote(args[way.at]);
  const at = word === "--" || (shell && word === "-") ? way.at + 1 : way.at;
  if (way.operand === "argument" || at === args.length) {
    if (way.otherwise === "stdin") noteStdin(reading);
  } else if (way.operand === "program") noteProgram(reading, at, args[at]);
  else {
    if (word !== "-" || shell) noteFile(reading, at, args[at]);
    if (word === "-" || (word === "--" && !shell)) noteStdin(reading);
  }
}

/** Read the option `word`, just before `after`: the ways to go on. */
function readOption(reading: Reading, word: string, after: Way): readonly Way[] {
  const { rules } = reading;
  const equals = word.startsWith("--") ? word.indexOf("=") : -1;
  const option = own<WordOption>(rules.words, equals === -1 ? word : word.slice(0, equals));
  if (option === undefined) return word.startsWith("--") ? [after] : readCluster(reading, word, after);
  if (option.kind === "interactive") {
    noteStdin(reading);
    return [after];
  }
  const raw = reading.args[after.at - 1];
  return take(reading, option, equals === -1 ? null : raw.slice(raw.indexOf("=") + 1), after);
}

/** Read a short-option word letter by letter, as its grammar reads clusters; a grammar of whole words has none. */
function readCluster(reading: Reading, word: string, after: Way): readonly Way[] {
  return match(reading.rules)
    .returnType<readonly Way[]>()
    .with({ program: "operand" }, (rules) => readShellCluster({ ...reading, rules }, word, after))
    .with({ program: "next" }, (rules) => readNextCluster({ ...reading, rules }, word, after))
    .with({ program: "attached" }, (rules) => readLetters({ ...reading, rules }, word, after))
    .with({ program: "first-operand" }, (rules) => {
      // Not every awk reads clusters or knows `-e`: to another, `-nf` and `-e…` are one unknown flag.
      const settled = own(rules.letters, word[1]) !== undefined && (word[1] !== "e" || word === "-e");
      return [...readLetters({ ...reading, rules }, word, after), ...(settled ? [] : [after])];
    })
    .with({ program: "words" }, () => [after])
    .exhaustive();
}

/** Read a cluster whose letters take the rest of it, or the next word (`-lne`, `-0777ne`, `-pi.bak`, `-qf x.php`). */
function readLetters(
  reading: Reading<Extract<OptionGrammar, { program: "attached" | "first-operand" }>>, word: string, after: Way,
): readonly Way[] {
  const letters: Options<Program | Chunk | Value | Digits | File | Module | Interactive> = reading.rules.letters;
  for (let at = 1; at < word.length; at++) {
    const option = own(letters, word[at]);
    if (option === undefined) continue;
    const rest = word.slice(at + 1);
    if (option.kind === "digits") at += option.length(rest);
    else if (option.kind === "interactive") noteStdin(reading);
    else if (option.kind !== "value" || option.next || rest !== "") return take(reading, option, rest === "" ? null : rest, after);
  }
  return [after];
}

/** Read a cluster whose program is the next word, the letters after it still flags (`node -pe`). */
function readNextCluster(reading: Reading<Extract<OptionGrammar, { program: "next" }>>, word: string, after: Way): readonly Way[] {
  const { letters } = reading.rules;
  let program: Program | Print | null = null;
  let value: Readonly<{ option: Value; rest: string }> | null = null;
  for (let at = 1; at < word.length && value === null; at++) {
    const option = own(letters, word[at]);
    if (option?.kind === "interactive") noteStdin(reading);
    else if (option?.kind === "value") value = { option, rest: word.slice(at + 1) };
    else if (option !== undefined && program?.kind !== "program") program = option;
  }
  const ways = program === null ? [after] : take(reading, program, null, after);
  if (value === null) return ways;
  const { option, rest } = value;
  return ways.flatMap((way) => take(reading, option, rest === "" ? null : rest, way));
}

/**
 * Read a shell's cluster (`-ec`, `-eo pipefail`, `+x`), each letter from every
 * way so far. A `+` turns `-s` off in some shells, and `+c` is a flag to some,
 * so both ways are kept. The letters after `-o` are its value in zsh and flags
 * in bash, which takes the next word; `-O` takes one in bash alone, and is a
 * flag to zsh. No option's name starts with `-` or `+`, so such a word may be
 * none. Each name doubles the ways, so past two of them the reading
 * stops counting: a guard that runs out of time protects nothing.
 */
function readShellCluster(reading: Reading<Extract<OptionGrammar, { program: "operand" }>>, word: string, after: Way): readonly Way[] {
  if (/[oO].*[oO].*[oO]/.test(word)) return [{ ...after, operand: "any", otherwise: "stdin" }];
  const plus = word.startsWith("+");
  let ended: readonly Way[] = [];
  let ways: readonly Way[] = [after];
  for (let at = 1; at < word.length; at++) {
    const option = own(reading.rules.letters, word[at]);
    if (option === undefined) continue;
    if (option.kind === "option-name") {
      if (option.everywhere && at < word.length - 1) ended = distinct([...ended, ...ways]);
      const untaken = ways.filter((way) => !option.everywhere || /^[-+]/.test(unquote(reading.args[way.at] ?? "")));
      ways = distinct([...untaken, ...ways.map((way) => ({ ...way, at: Math.min(way.at + 1, reading.args.length) }))]);
    } else {
      const named = ways.map((way) => (option.kind === "commands" ? afterCommands(way) : afterFromStdin(way)));
      ways = distinct(plus ? [...ways, ...named] : named);
    }
  }
  return distinct([...ended, ...ways]);
}

/** After `-c`: the first operand is the program, with `-s` too (`bash -sc '…'`). */
const afterCommands = (way: Way): Way => ({ ...way, operand: "program", otherwise: "nothing" });
/** After `-s`: the program is stdin and the operands its arguments, unless `-c` named one. */
const afterFromStdin = (way: Way): Way => (way.operand === "program" ? way : { ...way, operand: "argument", otherwise: "stdin" });

/**
 * Apply `option` to what it takes: `attached`, the text after it in its own
 * word, or the next word (`after` stands there). A next word that looks like an
 * option may be one, and an option not every version knows takes nothing in the
 * others: both ways are then kept.
 */
function take(reading: Reading, option: Taking, attached: string | null, after: Way): readonly Way[] {
  const { rules, args } = reading;
  const at = attached === null ? after.at : after.at - 1;
  if (at === args.length) return option.kind === "program" || option.kind === "chunk" ? [{ ...after, otherwise: "nothing" }] : [after];
  const text = attached ?? args[at];
  const past = { ...after, at: at + 1 };
  const named: Way = { ...past, operand: "argument", otherwise: "nothing" };
  const doubt = attached === null && optionAt(reading, at) ? [after] : [];
  return match(option)
    .returnType<readonly Way[]>()
    .with({ kind: "program" }, () => {
      noteProgram(reading, at, text);
      // PowerShell reads its commands from stdin when told to run `-`.
      if (rules.program === "words" && text === "-") noteStdin(reading);
      return [named, ...doubt];
    })
    .with({ kind: "chunk" }, () => {
      noteProgram(reading, at, text);
      return [{ ...past, otherwise: "nothing" }, ...doubt];
    })
    .with({ kind: "print" }, () => {
      noteProgram(reading, at, text);
      return attached === null && text.startsWith("-") ? [named, after] : [named];
    })
    .with({ kind: "value" }, ({ opens }) => {
      if (opens && mayNameDescriptor(text)) noteStdin(reading);
      return [past, ...doubt];
    })
    .with({ kind: "file" }, ({ everywhere }) => {
      noteFile(reading, at, text);
      const others = everywhere ? doubt : [after];
      return rules.program === "first-operand" ? [named, ...others] : doubt;
    })
    .with({ kind: "module" }, () => {
      const name = unquote(text);
      note(reading, at, { kind: "module", name });
      if (!DATA_MODULES.has(name)) noteStdin(reading);
      return doubt;
    })
    .exhaustive();
}
