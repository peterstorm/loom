/** `claude` as a program that stands in for a Pi child (adapter of `pi/cli-child-program.ts`). ADR-0184. */

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { claudeDialect, claudeToolsFor } from "../engine/src/core/claude-child-tools";
import type { JudgedWork } from "../engine/src/core/cli-backend";
import { claudeCouldNotRun, claudeRunOf, parseClaudeLine } from "../engine/src/core/claude-worker-stream";
import { restoreSpilledOutput } from "../engine/src/handlers/post-tool-use/record-evidence";
import { cliProgram } from "../engine/src/utils/cli-login";
import { commonClaudeArgs, type ClaudeRunArguments } from "./claude-worker";
import { HOOK_SECONDS } from "./cli-child-bridge";
import { childEnvironment, type CliChildProgram, type CliChildVerdict } from "./cli-child-program";
import type { CliProcessEnd } from "./cli-process";

/** The hooks, as `claude --settings` takes them. */
function claudeHookSettings(command: string): Readonly<Record<string, unknown>> {
  const everyCall = Object.freeze([Object.freeze({ hooks: Object.freeze([Object.freeze({ type: "command", command, timeout: HOOK_SECONDS })]) })]);
  return Object.freeze({ hooks: Object.freeze({ PreToolUse: everyCall, PostToolUse: everyCall, PostToolUseFailure: everyCall }) });
}

/**
 * The arguments of a judged run. `--safe-mode` would turn off our own hooks
 * too, so the setup of the user and the project is left out by naming no source of it.
 * `project` is there to be read, as a Pi child can: `claude` would let its tools write there too, and Loom's guard refuses that.
 */
const claudeChildArgs = ({ settingsFile, project, work, ...run }: ClaudeRunArguments & Readonly<{ settingsFile: string; project: string; work: JudgedWork }>): readonly string[] => Object.freeze([
  ...commonClaudeArgs(run),
  "--add-dir", project,
  "--setting-sources", "",
  "--settings", settingsFile,
  "--tools", claudeToolsFor(work).join(","),
  "--allowedTools", claudeToolsFor(work).join(","),
]);

function verdictOf(end: CliProcessEnd): CliChildVerdict {
  if (end.spawnError !== null) return { kind: "unable", reason: `claude could not be started: ${end.spawnError}` };
  const run = claudeRunOf(end.stdout);
  const reason = run.end?.text ?? `claude ended without a result (exit ${end.exitCode ?? end.exitSignal})`;
  if (claudeCouldNotRun(run)) return { kind: "unable", reason };
  return run.end === null ? { kind: "fault", reason } : { kind: "finished" };
}

export const CLAUDE_CHILD: CliChildProgram = Object.freeze({
  dialect: (root, work) => claudeDialect(root, work === "read" ? (shown) => shown : restoreSpilledOutput),
  launch: ({ job: { work, model, effort, systemPrompt, directory }, project, prompt, hookCommand }) => {
    const [systemPromptFile, settingsFile] = [join(directory, "system-prompt.md"), join(directory, "settings.json")];
    writeFileSync(systemPromptFile, systemPrompt, { mode: 0o600 });
    writeFileSync(settingsFile, JSON.stringify(claudeHookSettings(hookCommand)), { mode: 0o600 });
    return {
      command: cliProgram("claude", process.env),
      args: claudeChildArgs({ model, effort, systemPromptFile, settingsFile, project, work }),
      // Each command starts in the folder of the run, as Pi's does. A reader is shown as much of a command's output as `claude` can show.
      env: { ...childEnvironment(), CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR: "1", ...(work === "read" ? { BASH_MAX_OUTPUT_LENGTH: "150000" } : {}) },
      input: prompt,
    };
  },
  lineShows: (line) => parseClaudeLine(line)?.kind === "end" ? "finished" : "answering",
  verdict: verdictOf,
});
