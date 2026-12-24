/**
 * Has every Bash command of a Claude Code session read
 * `hooks/scripts/confine-bash.sh` first (ADR-0167, "Containment"). Claude Code
 * sources one file before each command, a subagent's included, and names it
 * only to the session's start hooks. So the start hook adds the line and keeps
 * the file's name; a later spawn reads both back, and an agent whose shells
 * would skip the script never goes unreported.
 */
import { accessSync, appendFileSync, constants, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { orAbsent } from "../attempt-record";
import { subagentDir } from "../config";
import { quoteShellArgument } from "../core/shell-quoting";
import { BASH_ENVIRONMENT_SUFFIX, parseSessionId } from "../machine/evidence";
import { describeCause } from "../utils/describe-cause";

const recordOf = (sessionId: string): string => {
  const parsed = parseSessionId(sessionId);
  if (parsed === null) throw new Error(`the session id ${JSON.stringify(sessionId)} cannot name a file`);
  return join(subagentDir(), `${parsed}${BASH_ENVIRONMENT_SUFFIX}`);
};

const lineFor = (pluginRoot: string): string => `. ${quoteShellArgument(join(pluginRoot, "hooks", "scripts", "confine-bash.sh"))}`;

const contentOf = (file: string): string => orAbsent(() => readFileSync(file, "utf8")) ?? "";
const holdsLine = (content: string, line: string): boolean => content.split("\n").includes(line);

export type SessionShells = Readonly<{ sessionId: string; pluginRoot: string | undefined }>;

/** Add the line to the session's environment file, once; why it could not be, or null. */
export function confineSessionShells({ sessionId, pluginRoot }: SessionShells, environmentFile: string | undefined): string | null {
  if (!pluginRoot) return "CLAUDE_PLUGIN_ROOT is not set";
  if (!environmentFile) return "Claude Code named no environment file for this session";
  try {
    const line = lineFor(pluginRoot);
    accessSync(join(pluginRoot, "hooks", "scripts", "confine-bash.sh"), constants.R_OK);
    const content = contentOf(environmentFile);
    // Another hook may have left its last line open.
    if (!holdsLine(content, line)) appendFileSync(environmentFile, `${/[^\n]$/.test(content) ? "\n" : ""}${line}\n`);
    mkdirSync(subagentDir(), { recursive: true, mode: 0o700 });
    writeFileSync(recordOf(sessionId), `${environmentFile}\n`);
    return null;
  } catch (cause) {
    return describeCause(cause);
  }
}

/** Why the session's shells do not read the script, or null when they do. */
export function sessionShellsFault({ sessionId, pluginRoot }: SessionShells): string | null {
  if (!pluginRoot) return "CLAUDE_PLUGIN_ROOT is not set";
  try {
    const environmentFile = orAbsent(() => readFileSync(recordOf(sessionId), "utf8"))?.trimEnd();
    if (environmentFile === undefined) return "this session started without Loom's session hook; start a new one";
    return holdsLine(contentOf(environmentFile), lineFor(pluginRoot)) ? null : `${environmentFile} does not name Loom's script; start a new session`;
  } catch (cause) {
    return describeCause(cause);
  }
}
