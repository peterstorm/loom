/**
 * Has every Bash command of a Claude Code session read
 * `hooks/scripts/confine-bash.sh` first (ADR-0167, "Containment"). Claude Code
 * sources one file before each command, a subagent's included, and names it
 * only to the session's start hooks. So the start hook adds the line and keeps
 * the file's name; a later spawn reads both back, and an agent whose shells
 * would skip the script never goes unreported.
 */
import { accessSync, appendFileSync, constants, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { orAbsent } from "../attempt-record";
import { subagentDir } from "../config";
import type { ImplementationAuthorityDigest } from "../core/implementation-completion";
import { quoteShellArgument } from "../core/shell-quoting";
import { BASH_ENVIRONMENT_SUFFIX, UNCONFINED_REPORT_SUFFIX, type SessionFileSuffix, type SessionId } from "../machine/evidence";
import { describeCause } from "../utils/describe-cause";

const sessionFile = (sessionId: SessionId, suffix: SessionFileSuffix): string => join(subagentDir(), `${sessionId}${suffix}`);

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
    mkdirSync(subagentDir(), { recursive: true, mode: 0o700 });
    writeFileSync(record, `${environmentFile}\n`);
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

/** One attempt a session spawned an agent for. */
export type SpawnedAttempt = Readonly<{ sessionId: SessionId; attempt: ImplementationAuthorityDigest }>;

/**
 * Keep that the operator is told, at its spawn, that nothing confines this
 * attempt's agent: its worktree is prepared later, by another hook, and may
 * start unconfined only then. One line per attempt, so what a sibling's spawn
 * found says nothing about this one. What to tell: `fault`, and why that could
 * not be kept when it could not.
 */
export function recordUnconfinedReport({ sessionId, attempt }: SpawnedAttempt, fault: string): string {
  try {
    mkdirSync(subagentDir(), { recursive: true, mode: 0o700 });
    appendFileSync(sessionFile(sessionId, UNCONFINED_REPORT_SUFFIX), `${attempt}\n`);
    return fault;
  } catch (cause) {
    return `${fault} (${describeCause(cause)})`;
  }
}

/** Whether it was told so. Throws when the reports cannot be read. */
export const unconfinedReported = ({ sessionId, attempt }: SpawnedAttempt): boolean =>
  holdsLine(contentOf(sessionFile(sessionId, UNCONFINED_REPORT_SUFFIX)), attempt);
