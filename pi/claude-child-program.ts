/** `claude` as a program that stands in for a Pi child (adapter of `pi/cli-child-program.ts`). ADR-0184. */

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { CLAUDE_QUESTION_SERVER, CLAUDE_QUESTION_TOOL, claudeDialect, claudeToolsFor } from "../engine/src/core/claude-child-tools";
import { WORK_ALLOWS, type JudgedWork } from "../engine/src/core/cli-backend";
import { CLI_QUESTION_TOOL } from "../engine/src/core/cli-child-dialect";
import { claudeRunOf, claudeUnable, parseClaudeLine } from "../engine/src/core/claude-worker-stream";
import { restoreSpilledOutput } from "../engine/src/handlers/post-tool-use/record-evidence";
import { cliProgram } from "../engine/src/utils/cli-login";
import { commonClaudeArgs, type ClaudeRunArguments } from "./claude-worker";
import { END_HOOK_SECONDS, HOOK_SECONDS, type CallHookCommand, type EndHookCommand } from "./cli-child-bridge";
import { childEnvironment, type CliChildProgram, type CliChildSetup, type CliChildVerdict } from "./cli-child-program";
import type { CliProcessEnd } from "./cli-process";
import { questionServer, USER_MAY_TAKE_SECONDS } from "./question-desk";

/** The most `claude` can show its model of what a command prints. Above its limit the model gets a preview of 2 KB. */
const MOST_SHOWN_CHARS = 128_000;

/** One hook of `claude`'s settings that runs `Command`, for whatever its event is about. */
type Running<Command extends CallHookCommand | EndHookCommand> = readonly Readonly<{ hooks: readonly Readonly<{ type: "command"; command: Command; timeout: number }>[] }>[];
const running = <Command extends CallHookCommand | EndHookCommand>(command: Command, timeout: number): Running<Command> =>
  Object.freeze([Object.freeze({ hooks: Object.freeze([Object.freeze({ type: "command" as const, command, timeout })]) })]);

/** Which command answers which event. The two fail in opposite ways, so neither may stand in the other's place. */
export type ClaudeChildHooks = Readonly<Record<"PreToolUse" | "PostToolUse" | "PostToolUseFailure" | "PermissionRequest", Running<CallHookCommand>> & { Stop?: Running<EndHookCommand> }>;

/**
 * The settings of a run, with the hooks. A reader is shown as much as `claude` can show, since it has read nothing else.
 * Only work that writes has something to repair before it ends (ADR-0216).
 */
function claudeChildSettings(work: JudgedWork, { hookCommand, endCommand }: Pick<CliChildSetup, "hookCommand" | "endCommand">): Readonly<{ hooks: ClaudeChildHooks; bashOutputMaxChars?: number }> {
  const everyCall = running(hookCommand, HOOK_SECONDS);
  return Object.freeze({
    hooks: Object.freeze({
      PreToolUse: everyCall, PostToolUse: everyCall, PostToolUseFailure: everyCall, PermissionRequest: everyCall,
      ...(WORK_ALLOWS[work].writes ? { Stop: running(endCommand, END_HOOK_SECONDS) } : {}),
    }),
    ...(work === "read" ? { bashOutputMaxChars: MOST_SHOWN_CHARS } : {}),
  });
}

/**
 * The arguments of a judged run. `--safe-mode` would turn off our own hooks
 * too, so the setup of the user and the project is left out by naming no source of it.
 * `claude` holds back every write below `.claude/`. A work that writes runs in the mode in
 * which it then asks, and our hook answers; nobody else is there to be asked. In the other mode it refuses by itself.
 * `project` is there to be read, as a Pi child can: `claude` would let its tools write there too, and Loom's guard refuses that.
 */
const claudeChildArgs = ({ settingsFile, project, work, ...run }: ClaudeRunArguments & Readonly<{ settingsFile: string; project: string; work: JudgedWork }>): readonly string[] => Object.freeze([
  ...commonClaudeArgs(run),
  "--permission-mode", WORK_ALLOWS[work].writes ? "default" : "dontAsk",
  "--add-dir", project,
  "--setting-sources", "",
  "--settings", settingsFile,
  "--tools", claudeToolsFor(work).join(","),
  "--allowedTools", [...claudeToolsFor(work), ...(WORK_ALLOWS[work].asks ? [CLAUDE_QUESTION_TOOL] : [])].join(","),
]);

/** Gives `claude` the server that asks the user, from a file in the run's own folder. */
function questionArgs(directory: string): readonly string[] {
  const serversFile = join(directory, "servers.json");
  writeFileSync(serversFile, JSON.stringify({ mcpServers: { [CLAUDE_QUESTION_SERVER]: questionServer(directory, CLI_QUESTION_TOOL) } }));
  return ["--mcp-config", serversFile];
}

function verdictOf(end: CliProcessEnd): CliChildVerdict {
  if (end.spawnError !== null) return { kind: "unable", scope: "backend", reason: `claude could not be started: ${end.spawnError}` };
  const run = claudeRunOf(end.stdout);
  const reason = run.end?.text ?? `claude ended without a result (exit ${end.exitCode ?? end.exitSignal})`;
  const scope = claudeUnable(run);
  if (scope !== null) return { kind: "unable", scope, reason };
  return run.end === null ? { kind: "fault", reason } : { kind: "finished" };
}

export const CLAUDE_CHILD: CliChildProgram = Object.freeze({
  dialect: (root) => claudeDialect(root, restoreSpilledOutput),
  launch: (setup) => {
    const { job: { work, model, effort, systemPrompt, directory }, project, prompt } = setup;
    const [systemPromptFile, settingsFile] = [join(directory, "system-prompt.md"), join(directory, "settings.json")];
    writeFileSync(systemPromptFile, systemPrompt, { mode: 0o600 });
    writeFileSync(settingsFile, JSON.stringify(claudeChildSettings(work, setup)), { mode: 0o600 });
    return {
      command: cliProgram("claude", process.env),
      args: [...claudeChildArgs({ model, effort, systemPromptFile, settingsFile, project, work }), ...(WORK_ALLOWS[work].asks ? questionArgs(directory) : [])],
      // Each command starts in the folder of the run, as Pi's does.
      env: {
        ...childEnvironment(), CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR: "1",
        // The user's own setup may give the tools of a server less.
        ...(WORK_ALLOWS[work].asks ? { MCP_TOOL_TIMEOUT: String(USER_MAY_TAKE_SECONDS * 1000) } : {}),
      },
      input: prompt,
    };
  },
  lineShows: (line) => parseClaudeLine(line)?.kind === "end" ? "finished" : "answering",
  verdict: verdictOf,
});
