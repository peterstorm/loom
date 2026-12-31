/**
 * How every Loom command starts bun (ADR-0229, ADR-0230): in `/`, where no
 * repository's bunfig.toml or `.env` is, and so without a word of the
 * repository the command is about. The launcher then goes to that repository
 * (`session-directory.ts`).
 *
 * One owner for the option: what prints a command, what recognizes one and what
 * looks at how this process was started read it here.
 *
 * Pure module: no I/O, no clock, no randomness.
 */

/** bun's own option, as Loom's commands write it: before the script, in one word. */
export const ROOT_START = "--cwd=/";

/** The words every printed Loom command begins with. */
export const BUN_IN_ROOT = `bun ${ROOT_START}`;

/** Was bun started in `/` by its option? Read from `process.execArgv`; bun takes the option in two words as well. */
export const startedInRoot = (execArgv: readonly string[]): boolean =>
  execArgv.some((word, index) => word === ROOT_START || (word === "--cwd" && execArgv[index + 1] === "/"));

/** A path that is the same one from every directory, or that the shell completes to one it alone knows. */
const NAMES_A_PLACE = /^[/$~]/;

/**
 * bun's arguments from the script on (or from `run` on), for a guard that knows
 * a command by them: with `ROOT_START` or without it they are the same command.
 * None when the option is given and the script is a relative path: bun looks for
 * that one in `/`, so it is not the script the guard would take it for.
 */
export function scriptArguments<Word extends string | null>(args: readonly Word[]): readonly Word[] {
  if (args[0] !== ROOT_START) return args;
  const given = args.slice(1);
  const script = given[0] === "run" ? given[1] : given[0];
  return typeof script === "string" && NAMES_A_PLACE.test(script) ? given : [];
}

/** The script bun runs with `args`, written directly or after `run`; null when it is none the guard can name (`scriptArguments`). */
export function scriptOf(args: readonly (string | null)[]): string | null {
  const [first = null, second = null] = scriptArguments(args);
  return first === "run" ? second : first;
}
