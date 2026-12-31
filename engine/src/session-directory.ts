/**
 * The directory a Loom command works in, entered from `/` (ADR-0229, ADR-0230).
 *
 * bun runs what a bunfig.toml in its directory preloads and loads the `.env`
 * there, before the first line of the script it was given. A Loom command is
 * about the repository it is started in, which may be a stranger's, so it starts
 * bun in `/`, and this module enters the repository before anything reads the
 * working directory. By then bun reads no configuration any more, and every
 * reader of `process.cwd()` finds what it did when bun was started there.
 *
 * Two starts name that directory. A hook script sets a variable to it. A command
 * that was typed has it in `PWD`, which the shell keeps.
 *
 * Imports only the pure option: `cli.ts` loads it from the moving checkout on
 * every invocation.
 */

import { startedInRoot } from "./core/bun-root-start";

/** Set by `hooks/scripts/*.sh` beside `bun --cwd=/`, and by any program that starts a Loom command without a shell. */
export const SESSION_DIRECTORY_VARIABLE = "LOOM_SESSION_DIRECTORY";

export type SessionDirectoryEntry =
  /** bun was started in the directory it works in. */
  | Readonly<{ kind: "unnamed" }>
  | Readonly<{ kind: "entered"; directory: string }>
  | Readonly<{ kind: "refused"; directory: string; cause: string }>;

/** How this process was started. */
export type ProcessStart = Readonly<{ env: Record<string, string | undefined>; execArgv: readonly string[] }>;

/** The directory the start names, and what it means when that is no directory; null when bun started where it works. */
function namedDirectory({ env, execArgv }: ProcessStart): Readonly<{ directory: string; whenEmpty: string }> | null {
  const named = env[SESSION_DIRECTORY_VARIABLE];
  // In a directory that has been removed, the scripts' `pwd -P` answers nothing.
  if (named !== undefined) return { directory: named, whenEmpty: "the hook script found no working directory; it may have been removed" };
  return startedInRoot(execArgv)
    ? { directory: env["PWD"] ?? "", whenEmpty: `the shell exports no PWD; name the directory in ${SESSION_DIRECTORY_VARIABLE}` }
    : null;
}

/**
 * Enter the directory the start names, if any, and take the variable out of the
 * environment: a child works in this process's directory, and may start an
 * engine of its own.
 */
export function enterSessionDirectory(start: ProcessStart, enter: (directory: string) => void): SessionDirectoryEntry {
  const named = namedDirectory(start);
  delete start.env[SESSION_DIRECTORY_VARIABLE];
  if (named === null) return { kind: "unnamed" };
  const { directory, whenEmpty } = named;
  if (directory === "") return { kind: "refused", directory, cause: whenEmpty };
  // A relative one would be looked up from `/`.
  if (!directory.startsWith("/")) return { kind: "refused", directory, cause: "it is not an absolute path" };
  try {
    enter(directory);
    return { kind: "entered", directory };
  } catch (error) {
    return { kind: "refused", directory, cause: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Work in the directory this process's start names, or end it with
 * `refusalStatus` and the reason. Never on from `/`: the command would judge
 * by another directory's TaskGraph, or lint another project.
 */
export function workInSessionDirectory(refusalStatus: number): void {
  const session = enterSessionDirectory(process, (directory) => process.chdir(directory));
  if (session.kind !== "refused") return;
  process.stderr.write(`[loom] the session's directory ${JSON.stringify(session.directory)} cannot be entered: ${session.cause}\n`);
  process.exit(refusalStatus);
}
