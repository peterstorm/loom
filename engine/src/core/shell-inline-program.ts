/**
 * The programs an interpreter takes INLINE, from its own argument words
 * (#315, ADR-0150): `bash -c '…'`, `python3 -c '…'`, `perl -e '…' -e '…'`,
 * `php -R '…'`, `node --eval=…`, an awk program (`awk '{…}' f`, `gawk -e
 * '…'`). Each interpreter reads its options by its own grammar
 * (`InlineGrammar`): a short-option cluster holds several letters
 * (`perl -lne`, `perl -0777 -ne`, `python3 -Sc`, `bash -ec`, `node -pe`), a
 * letter may take the rest of its cluster as its value (`perl -pi.bak`,
 * `perl -e'…'`), and an option may repeat (`perl -e a -e b`). Reading only a
 * standalone `-e` misses all of these, and the code they carry is then never
 * judged as code at all.
 *
 * Every Bash guard reads an interpreter's inline programs here: the heredoc
 * layer (whether stdin is the program, core/shell-heredoc), the subagent guard
 * (the code it judges and the program a shell executes,
 * core/subagent-authority) and the sandbox-receipt reader
 * (machine/extract-evidence).
 *
 * Pure.
 */

import { analyzeCommandHead, evaluatedText, resolvedCommand, unquote, withoutQuotes } from "./shell-command-head";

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
 * What one letter of a short-option cluster does, when it is not a plain flag:
 * - `program` — takes an inline program (`InlineGrammar.program` says where);
 * - `value` — takes the rest of the cluster as its value, or, when it ends the
 *   cluster and `next` holds, the next word (`perl -I dir`, `python3 -W ignore`);
 * - `digits` — takes the characters `length` counts from the rest of the
 *   cluster, then the cluster goes on (`perl -0777ne`, `perl -lne`);
 * - `stops` — ends option reading with no inline program (`python3 -m mod`,
 *   `php -f file`).
 */
type ClusterLetter =
  | Readonly<{ kind: "program" }>
  | Readonly<{ kind: "value"; next: boolean }>
  | Readonly<{ kind: "digits"; length: (rest: string) => number }>
  | Readonly<{ kind: "stops" }>;

/**
 * How one interpreter reads its options, as far as its inline programs go:
 * - `programWords` — whole option words that take a program from the next
 *   word, or after `=` (`--eval=…`);
 * - `valueWords` — whole option words that take the next word as a value;
 * - `fileWords` — whole option words that name a program FILE (`awk -f`):
 *   the first operand is then no program;
 * - `letters` — the cluster letters that are not plain flags; `null` when the
 *   interpreter reads no clusters (only whole words match);
 * - `program` — where a program letter's program is: `attached`, the rest of
 *   the cluster or else the next word (`perl -e'…'`); `next`, the next word,
 *   the letters after it still flags (`node -pe '…'`); `operand`, the first
 *   operand after the options (a shell's `-c`); `first-operand`, the first
 *   operand unless an option named the program or its file (awk);
 * - `caseless` — option words match in any case (PowerShell).
 */
type InlineGrammar = Readonly<{
  programWords: readonly string[];
  valueWords: readonly string[];
  fileWords: readonly string[];
  letters: Readonly<Record<string, ClusterLetter>> | null;
  program: "attached" | "next" | "operand" | "first-operand";
  caseless: boolean;
}>;

const PROGRAM: ClusterLetter = { kind: "program" };
const VALUE: ClusterLetter = { kind: "value", next: true };
const ATTACHED_VALUE: ClusterLetter = { kind: "value", next: false };
const STOPS: ClusterLetter = { kind: "stops" };
const digits = (pattern: RegExp): ClusterLetter => ({ kind: "digits", length: (rest) => pattern.exec(rest)?.[0].length ?? 0 });

const grammar = (fields: Partial<InlineGrammar>): InlineGrammar => ({
  programWords: [],
  valueWords: [],
  fileWords: [],
  letters: null,
  program: "attached",
  caseless: false,
  ...fields,
});

const SHELL = grammar({
  valueWords: ["--rcfile", "--init-file"],
  letters: { c: PROGRAM, o: VALUE, O: VALUE },
  program: "operand",
});

/** perl: `-e`/`-E` take code and repeat; `-0` and `-l` take octal digits, `-C`
 *  digits or its flag letters, and `-i`, `-x`, `-d`, `-D` the rest of the
 *  cluster (`-pie` is `-p` with backup extension `e`, never `-e`). */
const PERL = grammar({
  letters: {
    e: PROGRAM, E: PROGRAM,
    0: digits(/^(?:x[0-9A-Fa-f]*|[0-7]*)/), l: digits(/^[0-7]*/), C: digits(/^(?:[0-9]+|[IOEioDSAaL]*)/),
    i: ATTACHED_VALUE, x: ATTACHED_VALUE, d: ATTACHED_VALUE, D: ATTACHED_VALUE,
    I: VALUE, M: VALUE, m: VALUE,
  },
});

const PYTHON = grammar({ letters: { c: PROGRAM, W: VALUE, X: VALUE, m: STOPS } });

const RUBY = grammar({
  letters: {
    e: PROGRAM, 0: digits(/^[0-7]*/),
    C: VALUE, E: VALUE, F: VALUE, I: VALUE, r: VALUE,
    i: ATTACHED_VALUE, K: ATTACHED_VALUE, T: ATTACHED_VALUE, W: ATTACHED_VALUE, x: ATTACHED_VALUE,
  },
});

const JAVASCRIPT = grammar({
  programWords: ["--eval", "--print"],
  valueWords: ["--require", "--import", "--preload", "--conditions"],
  letters: { e: PROGRAM, p: PROGRAM, r: VALUE, C: VALUE },
  program: "next",
});

/** php: `-r` runs code, and `-B`/`-R`/`-E` run code before, for every line of, and after the input. */
const PHP = grammar({ letters: { r: PROGRAM, B: PROGRAM, R: PROGRAM, E: PROGRAM, c: VALUE, d: VALUE, z: VALUE, f: STOPS, F: STOPS } });

const LUA = grammar({ letters: { e: PROGRAM, l: VALUE, j: VALUE } });

const WHOLE_WORD_E = grammar({ programWords: ["-e"] });

const POWERSHELL = grammar({ programWords: ["-command", "-c", "-encodedcommand", "-e", "-ec"], caseless: true });

/** awk reads no clusters: `-F:` and `-vX=1` are one word each. */
const AWK = grammar({
  programWords: ["-e", "--source"],
  valueWords: ["-F", "-v", "-i", "-l", "--field-separator", "--assign", "--include", "--load"],
  fileWords: ["-f", "--file"],
  program: "first-operand",
});

const GRAMMARS: Readonly<Record<string, InlineGrammar>> = {
  ...Object.fromEntries([...SH_FAMILY_HEADS].map((head) => [head, SHELL])),
  ...Object.fromEntries(AWK_HEADS.map((head) => [head, AWK])),
  perl: PERL,
  python: PYTHON, python2: PYTHON, python3: PYTHON,
  ruby: RUBY,
  node: JAVASCRIPT, nodejs: JAVASCRIPT, bun: JAVASCRIPT,
  php: PHP,
  lua: LUA, luajit: LUA,
  R: WHOLE_WORD_E, Rscript: WHOLE_WORD_E, groovy: WHOLE_WORD_E,
  octave: grammar({ programWords: ["--eval", "-e", "--exec"] }),
  pwsh: POWERSHELL, powershell: POWERSHELL,
};

/**
 * An invocation's inline programs as its grammar reads them, and whether it
 * names an inline-program option at all (`programOption`): `node -e` with no
 * word after it takes no program, but still does not read one from stdin.
 */
export type InlineReading = Readonly<{ programs: readonly InlineProgram[]; programOption: boolean }>;

/** `head`'s grammar, or undefined: only GRAMMARS' own keys, so a head named
 *  `constructor` or `toString` reads no Object.prototype member. */
const grammarOf = (head: string): InlineGrammar | undefined => (Object.hasOwn(GRAMMARS, head) ? GRAMMARS[head] : undefined);

/** A word that is an option to the grammar: `-x…`, or `+x…` for a shell (`+o pipefail`). */
const isOption = (word: string, rules: InlineGrammar): boolean =>
  word.length > 1 && (word.startsWith("-") || (rules.program === "operand" && word.startsWith("+")));

/**
 * Every program `head` takes inline from `args` (its words after the head, as
 * written), in order; empty when it takes none — the program is then a file,
 * a module or stdin. Options are read up to the first operand, or `--`; a
 * shell's `-c` program is that first operand, and so is awk's when no option
 * named its program.
 */
export const inlinePrograms = (head: string, args: readonly string[]): readonly InlineProgram[] =>
  readInlinePrograms(head, args).programs;

/** `inlinePrograms`, and whether the invocation names an inline-program option (`InlineReading`). */
export function readInlinePrograms(head: string, args: readonly string[]): InlineReading {
  const rules = grammarOf(head);
  if (rules === undefined) return { programs: [], programOption: false };
  const reader: Reader = { programs: [], programOption: false, operandIsProgram: rules.program === "first-operand" };
  for (let index = 0; index < args.length; index++) {
    const raw = args[index];
    const word = rules.caseless ? unquote(raw).toLowerCase() : unquote(raw);
    if (word === "--" || !isOption(word, rules)) {
      if (reader.operandIsProgram) take(reader, word === "--" ? args[index + 1] : raw);
      break;
    }
    const last = readOption(rules, word, args, index, reader);
    if (last === "end") break;
    index = last;
  }
  return { programs: reader.programs, programOption: reader.programOption };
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
  return SH_FAMILY_HEADS.has(head) ? inlinePrograms(head, args).map(({ word }) => withoutQuotes(word)) : [];
}

/** One reading in progress: the programs taken so far, whether an
 *  inline-program option was named, and whether the first operand is the
 *  program. Local to one `readInlinePrograms` call. */
type Reader = { readonly programs: InlineProgram[]; programOption: boolean; operandIsProgram: boolean };

/** Take the program held by `word` (its text `text`, the whole word unless
 *  the program is only part of it); an option with no word left names a
 *  program option all the same. */
const take = (reader: Reader, word: string | undefined, text: string | undefined = word): void => {
  reader.programOption = true;
  if (word !== undefined && text !== undefined) reader.programs.push({ text: unquote(text), word });
};

/** Read the option word at `args[index]` (`word`, one quote layer off):
 *  the index of the last word it consumed, or `end` when it ends option
 *  reading. */
function readOption(rules: InlineGrammar, word: string, args: readonly string[], index: number, reader: Reader): number | "end" {
  const raw = args[index];
  const equals = word.indexOf("=");
  const attached = word.startsWith("--") && equals !== -1 && rules.programWords.includes(word.slice(0, equals));
  if (attached || rules.programWords.includes(word)) {
    // An option that names the program: awk's first operand is then an input file.
    if (rules.program === "first-operand") reader.operandIsProgram = false;
    if (!attached) {
      take(reader, args[index + 1]);
      return index + 1;
    }
    take(reader, raw, raw.slice(raw.indexOf("=") + 1));
    return index;
  }
  if (rules.valueWords.includes(word)) return index + 1;
  if (rules.fileWords.includes(word)) {
    reader.operandIsProgram = false;
    return index + 1;
  }
  if (word.startsWith("--") || rules.letters === null) return index;
  return readClusterWord(rules, word, args, index, reader);
}

/** Read the short-option cluster at `args[index]`, as `readOption` does. */
function readClusterWord(rules: InlineGrammar, word: string, args: readonly string[], index: number, reader: Reader): number | "end" {
  const cluster = readCluster(word, rules);
  const at = cluster.programLetter && rules.program === "next" ? index + 1 : index;
  if (cluster.programLetter && rules.program === "operand") {
    reader.operandIsProgram = true;
    reader.programOption = true;
  }
  if (at > index) take(reader, args[at]);
  switch (cluster.end.kind) {
    case "flags":
      return at;
    case "stops":
      return "end";
    case "value-next":
      return at + 1;
    case "program":
      if (cluster.end.rest !== "") {
        take(reader, args[at], cluster.end.rest);
        return at;
      }
      take(reader, args[at + 1]);
      return at + 1;
    default:
      return assertNever(cluster.end);
  }
}

/** What one short-option cluster ends in: plain flags, a letter that takes
 *  the next word as its value, an attached grammar's program letter (with the
 *  rest of the cluster), or a letter that stops option reading. */
type ClusterEnd =
  | Readonly<{ kind: "flags" }>
  | Readonly<{ kind: "value-next" }>
  | Readonly<{ kind: "program"; rest: string }>
  | Readonly<{ kind: "stops" }>;

/** One cluster as read: how it ends, and whether it holds a program letter of
 *  a `next` or `operand` grammar, whose program is in a later word. */
type ClusterReading = Readonly<{ end: ClusterEnd; programLetter: boolean }>;

/** Read one cluster (`-lne`, `-0777ne`, `-pi.bak`, `-co pipefail`) letter by
 *  letter. Outside an `attached` grammar a program letter takes no rest — its
 *  program is a later word — so the letters after it are read on (`bash -ce`,
 *  `bash -co pipefail`, `node -pe`); `+c` is no program. */
function readCluster(word: string, rules: InlineGrammar): ClusterReading {
  let programLetter = false;
  const ending = (end: ClusterEnd): ClusterReading => ({ end, programLetter });
  for (let at = 1; at < word.length; at++) {
    const letter = rules.letters?.[word[at]];
    if (letter === undefined) continue;
    const rest = word.slice(at + 1);
    switch (letter.kind) {
      case "program":
        if (rules.program === "attached") return ending({ kind: "program", rest });
        programLetter ||= word.startsWith("-");
        continue;
      case "value":
        return ending(rest === "" && letter.next ? { kind: "value-next" } : { kind: "flags" });
      case "digits":
        at += letter.length(rest);
        continue;
      case "stops":
        return ending({ kind: "stops" });
      default:
        return assertNever(letter);
    }
  }
  return ending({ kind: "flags" });
}

const assertNever = (value: never): never => {
  throw new Error(`unreachable: ${JSON.stringify(value)}`);
};
