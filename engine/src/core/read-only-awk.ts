/**
 * Which `awk` invocations write no file and run no program (functional core:
 * words in, a verdict out; the awk sibling of `read-only-filters.ts`). awk
 * reads in its common form (`awk -F: '{print $1}' f`) and writes through its
 * program text (`print > "f"`, `system("…")`, `print | "sh"`) or an option
 * (`gawk -i inplace`, `-f` with a program the guard never sees), which is why
 * `READ_ONLY_STATE_COMMANDS` cannot list it by name (loom#282).
 *
 * The verdict is taken from the words with no awk parser, so it errs toward
 * "no" wherever a parser would be needed:
 *
 * - the head is exactly `awk`, `gawk`, `mawk` or `nawk`;
 * - the only options are POSIX `-F <fs>` and `-v <name=value>` (fused or
 *   separate), then `--`. Every other option is refused — `-f`/`--file`/`-E`
 *   (a program file), `-i`/`--include` (`-i inplace` edits files in place),
 *   `-l` (a native extension), `-o`/`-p`/`-d` (gawk writes awkprof.out or
 *   awkvars.out), `-e`/`--source` (an awk without gawk's `--source` may run the
 *   NEXT word as the program), `-W` and every flag, since
 *   awks disagree on which take a value;
 * - the program is the first word after the options, and its text passes
 *   {@link awkProgramMayWrite};
 * - every operand after it is a static word that does not start with `-`: an
 *   awk that permutes its arguments (getopt-style) would read one as an
 *   option, and a word the shell completes at runtime might be one;
 * - every word has one literal value (the caller passes null for any other).
 */

/** The awk implementations this classifier speaks for, by exact name. */
const AWK_HEADS: ReadonlySet<string> = new Set(["awk", "gawk", "mawk", "nawk"]);

/** The options every awk reads with a value: `-F fs` and `-v name=value`. */
const VALUE_OPTIONS: ReadonlySet<string> = new Set(["-F", "-v"]);

/**
 * Can this awk program text write a file or run a program? True when it holds
 * any character or name some write form needs:
 *
 * - `>` — `print > "f"`, `print >> "f"` (and the comparison `$1 > 5`, which awk
 *   reads as a redirect inside `print`; refused alike);
 * - a `|` outside a `||` — `print | "cmd"`, `"cmd" | getline`, gawk's `|&`;
 * - `@` — gawk's `@include` (`@include "inplace"`), `@load` and indirect calls
 *   (`f = "system"; @f("rm x")`, which reaches builtins);
 * - the name `system` anywhere, strings included — the builtin, with or
 *   without a space before `(`, and the target an indirect call would name.
 */
export function awkProgramMayWrite(program: string): boolean {
  return /[>@]/.test(program) || /\|/.test(program.replace(/\|\|/g, "")) || /\bsystem\b/.test(program);
}

/**
 * Does this simple command, given as each word's literal value (null for a
 * word with an expansion, a glob or a substitution's output), run awk so that
 * it writes no file and runs no program?
 */
export function isReadOnlyAwkInvocation(words: readonly (string | null)[]): boolean {
  if (!AWK_HEADS.has(words[0] ?? "")) return false;
  let index = 1;
  for (; index < words.length; index++) {
    const word = words[index];
    if (word === null) return false;
    if (word === "--") { index++; break; }
    if (!word.startsWith("-") || word === "-") break;
    const option = word.slice(0, 2);
    if (!VALUE_OPTIONS.has(option)) return false;
    // `-F:` carries its value; a bare `-F` takes the next word.
    if (word.length === 2 && (++index >= words.length || words[index] === null)) return false;
  }
  const program = words[index];
  if (program === undefined || program === null || awkProgramMayWrite(program)) return false;
  return words.slice(index + 1).every((operand) => operand !== null && (operand === "-" || !operand.startsWith("-")));
}
