/**
 * How an interpreter reads its own argument words: the programs it takes
 * inline (`bash -c '…'`, `perl -e '…' -e '…'`, `node --eval=…`, an awk
 * program; #315, ADR-0150), where its program comes from (`ProgramSource`),
 * and so whether its stdin is a program or data (loom#388, ADR-0209).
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
 * (machine/extract-evidence) all take their answer from it, and none keeps a
 * list of interpreters of its own (tests/core/interpreter-reading.test.ts).
 *
 * What the reading cannot show to be data is a program: a false refusal costs
 * a retry, a program read as data is never judged.
 *
 * Pure.
 */

import { match } from "ts-pattern";
import { analyzeCommandHead, evaluatedText, headBase, resolvedCommand, unquote, withoutQuotes } from "./shell-command-head";

/** Shell-family interpreters: `-c` takes the program from the first operand. */
export const SH_FAMILY_HEADS: ReadonlySet<string> = new Set(["bash", "sh", "zsh", "dash", "ksh", "ash", "fish", "csh", "tcsh"]);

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
 * Where an interpreter's program comes from:
 * - `inline` — its own words (`InterpreterReading.programs`; none when the
 *   option has no word after it, `node -e`);
 * - `file` — the script `word` names, as written;
 * - `module` — an installed module it runs (`python3 -m json.tool`);
 * - `stdin` — nothing else names one, or `-` does.
 */
export type ProgramSource =
  | Readonly<{ kind: "inline" }>
  | Readonly<{ kind: "file"; word: string }>
  | Readonly<{ kind: "module"; name: string }>
  | Readonly<{ kind: "stdin" }>;

/** What reads a program: a shell (its text is command lines), awk, or any other interpreter. */
export type InterpreterFamily = "shell" | "awk" | "code";

/**
 * One invocation as its interpreter reads it. `stdin` is a program when the
 * source is stdin, and also when the interpreter may run stdin beside its
 * source: `python3 -i x.py`, `bash --rcfile /dev/stdin x.sh`, a file word that
 * may name a descriptor, a module that runs what it reads.
 */
export type InterpreterReading = Readonly<{
  family: InterpreterFamily;
  programs: readonly InlineProgram[];
  source: ProgramSource;
  stdin: "program" | "data";
}>;

/**
 * What an option does, when it is not a plain flag:
 * - `program` — takes an inline program (`InlineGrammar.program` says where);
 * - `value` — takes the rest of its cluster as its value, or, when it ends the
 *   cluster and `next` holds, the next word (`perl -I dir`, `python3 -W ignore`);
 * - `digits` — takes the characters `length` counts from the rest of the
 *   cluster, then the cluster goes on (`perl -0777ne`, `perl -lne`);
 * - `file`, `module` — takes the program's file or module as a value; what
 *   follows is the program's own (awk alone reads on);
 * - `interactive` — the interpreter reads stdin as a program once its own is done;
 * - `stdin` — the program is stdin, whatever operand follows (a shell's `-s`).
 */
type Program = Readonly<{ kind: "program" }>;
type Value = Readonly<{ kind: "value"; next: boolean }>;
type Digits = Readonly<{ kind: "digits"; length: (rest: string) => number }>;
type File = Readonly<{ kind: "file" }>;
type Module = Readonly<{ kind: "module" }>;
type Interactive = Readonly<{ kind: "interactive" }>;
type Stdin = Readonly<{ kind: "stdin" }>;

/** An option that takes something, or says something of the program. */
type Option = Program | Value | File | Module | Interactive | Stdin;
type ClusterLetter = Option | Digits;
type Options<Kind> = Readonly<Record<string, Kind>>;

/**
 * How one interpreter reads its options, by where an inline program is
 * (`program`), so an option its mode has no meaning for does not compile:
 * - `attached` — the rest of the letter's cluster, or else the next word (`perl -e'…'`);
 * - `next` — the next word, the letters after it still flags (`node -pe '…'`);
 * - `operand` — the first operand after the options (a shell's `-c`);
 * - `first-operand` — the first operand, unless an option named the program or
 *   its file (awk, which reads no clusters: `-F:` and `-vX=1` are one word each);
 * - `words` — the word after a whole option word; no clusters. `caseless` when
 *   option words match in any case (PowerShell);
 * - `applet` — no program of its own: the first operand names the applet that
 *   reads the rest (busybox).
 * `letters` are the cluster letters, and `words` the whole words (`--eval`,
 * also `--eval=…`), that are not plain flags; `subcommands` the words that are
 * neither option nor operand (`bun run x.ts`).
 */
type InlineGrammar =
  | Readonly<{ program: "attached"; letters: Options<Program | Value | Digits | File | Module | Interactive>; words: Options<Program | Value | Interactive> }>
  | Readonly<{ program: "next"; letters: Options<Program | Value | Interactive>; words: Options<Program | Value | Interactive>; subcommands: readonly string[] }>
  | Readonly<{ program: "operand"; letters: Options<Program | Value | Stdin>; words: Options<Value> }>
  | Readonly<{ program: "first-operand"; words: Options<Program | Value | File> }>
  | Readonly<{ program: "words"; words: Options<Program | Value | File>; caseless: boolean; subcommands: readonly string[] }>
  | Readonly<{ program: "applet" }>;

/** A grammar that reads options of its own. */
type OptionGrammar = Exclude<InlineGrammar, { program: "applet" }>;

const PROGRAM: Program = { kind: "program" };
const VALUE: Value = { kind: "value", next: true };
const ATTACHED_VALUE: Value = { kind: "value", next: false };
const FILE: File = { kind: "file" };
const MODULE: Module = { kind: "module" };
const INTERACTIVE: Interactive = { kind: "interactive" };
const STDIN: Stdin = { kind: "stdin" };
const digits = (pattern: RegExp): Digits => ({ kind: "digits", length: (rest) => pattern.exec(rest)?.[0].length ?? 0 });

const each = <Kind>(option: Kind, words: readonly string[]): Options<Kind> =>
  Object.fromEntries(words.map((word) => [word, option]));

const SHELL: InlineGrammar = {
  program: "operand",
  letters: { c: PROGRAM, s: STDIN, o: VALUE, O: VALUE },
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
  letters: { c: PROGRAM, W: VALUE, X: VALUE, m: MODULE, i: INTERACTIVE },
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
  letters: { e: PROGRAM, p: PROGRAM, r: VALUE, C: VALUE, i: INTERACTIVE },
  words: {
    ...each(PROGRAM, ["--eval", "--print"]),
    ...each(VALUE, ["--require", "--import", "--preload", "--conditions", "--loader", "--experimental-loader", "--env-file", "--cwd"]),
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

const LUA: InlineGrammar = { program: "attached", letters: { e: PROGRAM, l: VALUE, j: VALUE, i: INTERACTIVE }, words: {} };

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
  words: {
    ...each(PROGRAM, ["-e", "--source"]),
    ...each(VALUE, ["-F", "-v", "-i", "-l", "--field-separator", "--assign", "--include", "--load"]),
    ...each(FILE, ["-f", "--file"]),
  },
};

/** The one table: every interpreter any Bash guard knows, and how it reads its options. */
const INTERPRETERS: Options<InlineGrammar> = {
  ...each(SHELL, [...SH_FAMILY_HEADS]),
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

/** Python modules whose stdin is data: each parses, encodes or lists what it reads and runs none of it. Any other
 *  module may run it, as Python's own consoles do. */
const DATA_MODULES: ReadonlySet<string> = new Set(["json.tool", "ast", "dis", "tokenize", "base64"]);

/** An option's value that is stdin, or another descriptor a here-document may be bound to. */
const NAMES_DESCRIPTOR = /(?:^|\/)(?:stdin|fd\/\d+)$/;

/** An option's value that leaves stdin in doubt: a descriptor, `-`, or a word that looks like an option, so that it may
 *  be one and no value. */
const DOUBTFUL_VALUE = new RegExp(`^-|${NAMES_DESCRIPTOR.source}`);

/**
 * Does a file word name a file that is no descriptor? Its last segment then
 * says so in plain characters, whatever directory the shell completes before
 * it (`"$D/x.py"`). A word the shell may complete to `/dev/stdin`, `-` or
 * nothing (`$X`, `/dev/std'in'`, `*.py`), one named `stdin` or a number
 * (`/dev/fd/3`, or `3` inside it), and one that looks like an option may leave
 * the here-document as the program.
 */
function namesFile(word: string): boolean {
  const last = word.slice(word.lastIndexOf("/") + 1);
  return /^[\p{L}\p{N}_.@%+=:,~ -]+$/u.test(last) && !/^(?:stdin|\d+)$/.test(last) && !word.startsWith("-");
}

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
  if (applet === "--") return { family: "shell", programs: [], source: STDIN, stdin: "program" };
  return applet === "awk" || SH_FAMILY_HEADS.has(applet) ? readInterpreter(applet, args.slice(at + 1)) : null;
}

/** Every program `head` takes inline from `args`, in order; empty when it takes none. */
export const inlinePrograms = (head: string, args: readonly string[]): readonly InlineProgram[] =>
  readInterpreter(head, args)?.programs ?? [];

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
  return reading?.family === "shell" ? reading.programs.map(({ word }) => withoutQuotes(word)) : [];
}

/** One reading in progress, local to one `readOptions` call: the programs taken
 *  so far, what named the program (null: nothing yet), whether stdin may run
 *  beside it, whether the first operand is an inline program, and whether an
 *  option ended option reading. */
type Reader = { readonly programs: InlineProgram[]; source: ProgramSource | null; alsoStdin: boolean; operandIsProgram: boolean; ended: boolean };

const FAMILY: Readonly<Record<OptionGrammar["program"], InterpreterFamily>> = {
  attached: "code", next: "code", words: "code", operand: "shell", "first-operand": "awk",
};

function readOptions(rules: OptionGrammar, args: readonly string[]): InterpreterReading {
  const reader: Reader = { programs: [], source: null, alsoStdin: false, operandIsProgram: rules.program === "first-operand", ended: false };
  for (let index = 0; index < args.length && !reader.ended; index++) {
    const word = optionText(rules, args[index]);
    if ("subcommands" in rules && rules.subcommands.includes(word)) continue;
    if (!isOption(word, rules)) {
      readOperand(rules, args, index, reader);
      break;
    }
    index = readOption(rules, word, args, index, reader);
  }
  // awk with no program is a usage error: its stdin is never one.
  const source = reader.source ?? (rules.program === "first-operand" ? { kind: "inline" } : STDIN);
  const runsStdin = reader.alsoStdin || source.kind === "stdin" || (source.kind === "module" && !DATA_MODULES.has(source.name));
  return { family: FAMILY[rules.program], programs: reader.programs, source, stdin: runsStdin ? "program" : "data" };
}

/** A word as the grammar compares it: one layer of quotes off, in lower case when the interpreter ignores case. */
const optionText = (rules: OptionGrammar, raw: string): string =>
  rules.program === "words" && rules.caseless ? unquote(raw).toLowerCase() : unquote(raw);

/** A word that is an option to the grammar: `-x…`, or `+x…` for a shell (`+o pipefail`). */
const isOption = (word: string, rules: OptionGrammar): boolean =>
  word !== "--" && word.length > 1 && (word.startsWith("-") || (rules.program === "operand" && word.startsWith("+")));

/** The program is `source`, unless an option already named one: only a shell's `-s` gives way (`bash -sc '…'`). */
const nameSource = (reader: Reader, source: ProgramSource): void => {
  if (reader.source === null || reader.source.kind === "stdin") reader.source = source;
};

const nameFile = (reader: Reader, word: string): void => {
  nameSource(reader, { kind: "file", word });
  reader.alsoStdin ||= !namesFile(unquote(word));
};

/** Take the program held by `word` (its text `text`, the whole word unless
 *  the program is only part of it); an option with no word left names a
 *  program all the same. */
const takeProgram = (reader: Reader, word: string | undefined, text: string | undefined = word): void => {
  nameSource(reader, { kind: "inline" });
  if (word !== undefined && text !== undefined) reader.programs.push({ text: unquote(text), word });
};

/**
 * Read the first word that is no option, at `args[index]`: the operand, or the
 * `--` before it (a shell's lone `-` too). It is the program of a shell's `-c`
 * and of awk, and otherwise the script's file, unless an option named the
 * program. After `--` only a shell is shown to read it: php ignores that word
 * and reads stdin.
 */
function readOperand(rules: OptionGrammar, args: readonly string[], index: number, reader: Reader): void {
  const word = unquote(args[index]);
  if (reader.operandIsProgram) {
    const past = word === "--" || (word === "-" && rules.program === "operand");
    takeProgram(reader, args[past ? index + 1 : index]);
    return;
  }
  if (reader.source !== null || word === "-") return;
  if (word !== "--") nameFile(reader, args[index]);
  else if (rules.program === "operand" && index + 1 < args.length) nameFile(reader, args[index + 1]);
}

/** Read the option word at `args[index]` (`word`, as `optionText` spells it): the index of the last word it consumed. */
function readOption(rules: OptionGrammar, word: string, args: readonly string[], index: number, reader: Reader): number {
  const raw = args[index];
  const equals = word.startsWith("--") ? word.indexOf("=") : -1;
  const option = own<Option>(rules.words, equals === -1 ? word : word.slice(0, equals));
  if (option === undefined) return word.startsWith("--") || !("letters" in rules) ? index : readClusterWord(rules, word, args, index, reader);
  if (option.kind === "interactive" || option.kind === "stdin") {
    noteFlag(reader, option);
    return index;
  }
  const taken = equals === -1 ? { word: args[index + 1], at: index + 1 } : { word: raw, text: raw.slice(raw.indexOf("=") + 1), at: index };
  takeValue(rules, option, taken, index, reader);
  // A value that looks like an option may be one, so it is read as both (`pwsh -File -Command '…'`). Not in a
  // shell (bash takes it as the value), in Node (a usage error), nor in awk, whose separator may be a dash.
  const readsBoth = option.kind !== "program" && (rules.program === "words" || rules.program === "attached");
  if (!readsBoth || !isOption(unquote(taken.word ?? ""), rules)) return taken.at;
  reader.ended = false;
  return index;
}

/** Note an option that takes no value and says stdin is a program. */
function noteFlag(reader: Reader, option: Interactive | Stdin): void {
  if (option.kind === "interactive") reader.alsoStdin = true;
  else nameSource(reader, STDIN);
}

/** What an option takes: the word that holds it, its text when that is only
 *  part of the word, and the index of the word. */
type Taken = Readonly<{ word: string | undefined; text?: string; at: number }>;

/** Apply `option`, found at `args[index]`, to what it takes. */
function takeValue(rules: OptionGrammar, option: Program | Value | File | Module, taken: Taken, index: number, reader: Reader): void {
  const text = taken.text ?? taken.word;
  match(option)
    .with({ kind: "program" }, () => {
      // An option that names the program: awk's first operand is then an input file.
      reader.operandIsProgram = false;
      takeProgram(reader, taken.word, taken.text);
      // PowerShell reads its commands from stdin when told to run `-`.
      reader.alsoStdin ||= rules.program === "words" && text === "-";
    })
    .with({ kind: "value" }, () => {
      // awk takes any next word as the value, and a dash is an everyday field separator (`awk -F - '…'`).
      reader.alsoStdin ||= text !== undefined && (rules.program === "first-operand" ? NAMES_DESCRIPTOR : DOUBTFUL_VALUE).test(unquote(text));
    })
    .with({ kind: "file" }, () => {
      // The operand after `--file=…` is still judged as a program: awk reads it as an input file, so that errs to more.
      if (taken.at !== index) reader.operandIsProgram = false;
      if (text !== undefined) nameFile(reader, text);
      reader.ended = rules.program !== "first-operand";
    })
    .with({ kind: "module" }, () => {
      if (text !== undefined) nameSource(reader, { kind: "module", name: unquote(text) });
      reader.ended = true;
    })
    .exhaustive();
}

/** Read the short-option cluster at `args[index]`, as `readOption` does. */
function readClusterWord(
  rules: Extract<OptionGrammar, { letters: unknown }>, word: string, args: readonly string[], index: number, reader: Reader,
): number {
  const { met, last } = readCluster(word, rules.letters, rules.program === "attached");
  let at = index;
  for (const option of met) {
    if (option.kind !== "program") noteFlag(reader, option);
    else if (rules.program === "next") takeProgram(reader, args[++at]);
    else {
      reader.operandIsProgram = true;
      nameSource(reader, { kind: "inline" });
      // Seen to name a program in bash and busybox's shell, not in every shell: elsewhere stdin may still be one.
      reader.alsoStdin ||= word.startsWith("+");
    }
  }
  if (last === null) return at;
  const taken = last.rest === "" ? { word: args[at + 1], at: at + 1 } : { word: args[index], text: last.rest, at };
  takeValue(rules, last.option, taken, index, reader);
  return taken.at;
}

/** One cluster as read: the options it met that take nothing from it, each
 *  once, and the option that ended it with the rest of the cluster (empty:
 *  what it takes is the next word), or null when it ran out. */
type ClusterReading = Readonly<{
  met: ReadonlySet<Program | Interactive | Stdin>;
  last: Readonly<{ option: Program | Value | File | Module; rest: string }> | null;
}>;

/** Read one cluster (`-lne`, `-0777ne`, `-pi.bak`, `-co pipefail`) letter by
 *  letter. Outside an `attached` grammar a program letter takes no rest — its
 *  program is a later word — so the letters after it are read on (`bash -ce`,
 *  `bash -co pipefail`, `node -pe`). */
function readCluster(word: string, letters: Options<ClusterLetter>, attached: boolean): ClusterReading {
  const met = new Set<Program | Interactive | Stdin>();
  for (let at = 1; at < word.length; at++) {
    const option = own(letters, word[at]);
    if (option === undefined) continue;
    const rest = word.slice(at + 1);
    if (option.kind === "digits") at += option.length(rest);
    else if (option.kind === "value" && rest === "" && !option.next) break;
    else if (option.kind === "value" || option.kind === "file" || option.kind === "module" || (option.kind === "program" && attached)) {
      return { met, last: { option, rest } };
    } else met.add(option);
  }
  return { met, last: null };
}
