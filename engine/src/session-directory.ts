/**
 * The directory a hook's session works in, entered from `/` (ADR-0229).
 *
 * bun runs what a bunfig.toml in its directory preloads and loads the `.env`
 * there, before the first line of the script it was given. A hook is started in
 * the session's repository, which may be a stranger's, so the hook scripts start
 * bun in `/` and name the session's directory in the environment. The launcher
 * enters it before anything reads the working directory. By then bun reads no
 * configuration any more, and every reader of `process.cwd()` finds what it did
 * when bun was started there.
 *
 * Imports nothing: `cli.ts` loads it from the moving checkout on every invocation.
 */

/** Set by `hooks/scripts/*.sh` beside `bun --cwd=/`. */
export const SESSION_DIRECTORY_VARIABLE = "LOOM_SESSION_DIRECTORY";

export type SessionDirectoryEntry =
  | Readonly<{ kind: "unnamed" }>
  | Readonly<{ kind: "entered"; directory: string }>
  | Readonly<{ kind: "refused"; directory: string; cause: string }>;

/**
 * Enter the directory `env` names, if any, and take the name out of `env`: a
 * child works in this process's directory, and may start an engine of its own.
 */
export function enterSessionDirectory(env: Record<string, string | undefined>, enter: (directory: string) => void): SessionDirectoryEntry {
  const directory = env[SESSION_DIRECTORY_VARIABLE];
  delete env[SESSION_DIRECTORY_VARIABLE];
  if (directory === undefined) return { kind: "unnamed" };
  // In a directory that has been removed, the scripts' `pwd -P` answers nothing.
  if (directory === "") return { kind: "refused", directory, cause: "the hook script found no working directory; it may have been removed" };
  // A relative one would be looked up from `/`.
  if (!directory.startsWith("/")) return { kind: "refused", directory, cause: "it is not an absolute path" };
  try {
    enter(directory);
    return { kind: "entered", directory };
  } catch (error) {
    return { kind: "refused", directory, cause: error instanceof Error ? error.message : String(error) };
  }
}
