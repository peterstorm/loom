/**
 * Where a CLI backend's program (`core/cli-backend.ts`) is, and whether it is
 * signed in, read from disk without starting it (imperative shell).
 *
 * Only the presence of the login is read, never its content. One that has
 * expired still counts: the run then fails, which records an outage. `agy` on
 * macOS may keep its login in the keychain, where this does not look; it is then
 * reported as not signed in, and passed over.
 */

import { accessSync, constants, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import type { CliBackend } from "../core/cli-backend";
import { isRecord } from "../core/plain-record";

type Environment = Readonly<Record<string, string | undefined>>;

function isExecutableFile(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * The file `program` names, or null when there is none. A relative folder in PATH
 * is passed over: it would name a file of whatever repository a worker starts in.
 */
export const programPath = (program: string, env: Environment): string | null =>
  (isAbsolute(program) ? [program] : (env.PATH ?? "").split(delimiter).filter(isAbsolute).map((directory) => join(directory, program)))
    .find(isExecutableFile) ?? null;

/** The program each backend runs, or the one a variable names in its place. */
const programName = (backend: CliBackend, env: Environment): string =>
  (backend === "agy" ? env.AGY_BIN : env.CLAUDE_BIN) || backend;

/** What to start for a backend: its file, or its bare name when there is none, which then says so. */
export const cliProgram = (backend: CliBackend, env: Environment): string => {
  const name = programName(backend, env);
  return programPath(name, env) ?? name;
};

const homeOf = (env: Environment): string => env.HOME === undefined || env.HOME === "" ? homedir() : env.HOME;

/** `claude` names the account it is signed in to in its own settings file, wherever the platform keeps the token. */
function isClaudeSignedIn(env: Environment): boolean {
  const directory = env.CLAUDE_CONFIG_DIR;
  const path = join(directory === undefined || directory === "" ? homeOf(env) : directory, ".claude.json");
  try {
    const settings: unknown = JSON.parse(readFileSync(path, "utf-8"));
    return isRecord(settings) && isRecord(settings.oauthAccount);
  } catch {
    return false;
  }
}

function isAgySignedIn(env: Environment): boolean {
  try {
    return statSync(join(homeOf(env), ".gemini", "antigravity-cli", "antigravity-oauth-token-unified")).size > 0;
  } catch {
    return false;
  }
}

export const isCliSignedIn = (backend: CliBackend, env: Environment): boolean =>
  programPath(programName(backend, env), env) !== null && (backend === "claude" ? isClaudeSignedIn(env) : isAgySignedIn(env));
