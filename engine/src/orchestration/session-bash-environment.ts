/**
 * Has every Bash command of a Claude Code session read
 * `hooks/scripts/confine-bash.sh` first (ADR-0167, "Containment"). Claude Code
 * sources one file before each command, a subagent's included, and names it
 * only to the session's start hooks. So the start hook adds the line and keeps
 * the file's name; a later spawn reads both back, and an agent whose shells
 * would skip the script never goes unreported.
 */
import { accessSync, appendFileSync, constants, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { orAbsent } from "../attempt-record";
import { subagentDir } from "../config";
import { quoteShellArgument } from "../core/shell-quoting";
import { BASH_ENVIRONMENT_SUFFIX, UNCONFINED_REPORT_SUFFIX, type SessionFileSuffix, type SessionId } from "../machine/evidence";
import { describeCause } from "../utils/describe-cause";

const sessionFile = (sessionId: SessionId, suffix: SessionFileSuffix): string => join(subagentDir(), `${sessionId}${suffix}`);

function writeSessionFile(path: string, content: string): void {
  mkdirSync(subagentDir(), { recursive: true, mode: 0o700 });
  writeFileSync(path, `${content}\n`);
}

const scriptOf = (pluginRoot: string): string => join(pluginRoot, "hooks", "scripts", "confine-bash.sh");
const lineFor = (pluginRoot: string): string => `. ${quoteShellArgument(scriptOf(pluginRoot))}`;

const contentOf = (file: string): string => orAbsent(() => readFileSync(file, "utf8")) ?? "";
const holdsLine = (content: string, line: string): boolean => content.split("\n").includes(line);

export type SessionShells = Readonly<{ sessionId: SessionId; pluginRoot: string | undefined }>;

/** Add the line to the session's environment file, once; why it could not be, or null. */
export function confineSessionShells({ sessionId, pluginRoot }: SessionShells, environmentFile: string | undefined): string | null {
  try {
    const record = sessionFile(sessionId, BASH_ENVIRONMENT_SUFFIX);
    // What an earlier start of the session left would vouch for this one.
    rmSync(record, { force: true });
    if (!pluginRoot) return "CLAUDE_PLUGIN_ROOT is not set";
    if (!environmentFile) return "Claude Code named no environment file for this session";
    const line = lineFor(pluginRoot);
    accessSync(scriptOf(pluginRoot), constants.R_OK);
    const content = contentOf(environmentFile);
    // Another hook may have left its last line open.
    if (!holdsLine(content, line)) appendFileSync(environmentFile, `${/[^\n]$/.test(content) ? "\n" : ""}${line}\n`);
    writeSessionFile(record, environmentFile);
    return null;
  } catch (cause) {
    return describeCause(cause);
  }
}

/** Why the session's shells do not read the script, or null when they do. */
export function sessionShellsFault({ sessionId, pluginRoot }: SessionShells): string | null {
  if (!pluginRoot) return "CLAUDE_PLUGIN_ROOT is not set";
  try {
    const environmentFile = orAbsent(() => readFileSync(sessionFile(sessionId, BASH_ENVIRONMENT_SUFFIX), "utf8"))?.trimEnd();
    if (environmentFile === undefined) return "Loom has no record of this session's start hook, which did not run or ran long ago; start a new session";
    return holdsLine(contentOf(environmentFile), lineFor(pluginRoot)) ? null : `${environmentFile} does not name Loom's script; start a new session`;
  } catch (cause) {
    return describeCause(cause);
  }
}

/**
 * Keep whether the operator is being told, at a spawn, that containment is off:
 * the agent's worktree is prepared later, by another hook, and may start
 * unconfined only then. What to tell: the fault, or why it could not be kept.
 */
export function recordContainmentReport(sessionId: SessionId, fault: string | null): string | null {
  try {
    const report = sessionFile(sessionId, UNCONFINED_REPORT_SUFFIX);
    if (fault === null) rmSync(report, { force: true });
    else writeSessionFile(report, fault);
    return fault;
  } catch (cause) {
    return `${fault ?? "an earlier report cannot be withdrawn"} (${describeCause(cause)})`;
  }
}

export const unconfinedReported = (sessionId: SessionId): boolean => existsSync(sessionFile(sessionId, UNCONFINED_REPORT_SUFFIX));
