/**
 * Runs one task on the operator's own `claude` program, headless and read-only
 * (imperative shell over `core/claude-worker-stream.ts`).
 *
 * Unlike `agy` it needs no disposable copy of the repository. `--safe-mode`
 * loads nothing the repository or the operator's setup brings (CLAUDE.md,
 * hooks, plugins, MCP servers), `--restricted` keeps the file tools inside the
 * working folder and those added to it, and `--tools` offers three that read.
 * It signs in as the operator does: no key or setting of the parent session
 * reaches it (`cliEnvironment`).
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  NO_CLAUDE_RUN,
  parseClaudeLine,
  withClaudeLine,
  type ClaudeRun,
} from "../engine/src/core/claude-worker-stream";
import { CLAUDE_CHILD_TOOLS } from "../engine/src/core/claude-child-tools";
import type { CliStep } from "../engine/src/core/cli-backend";
import { isRecord } from "../engine/src/core/plain-record";
import { cliProgram } from "../engine/src/utils/cli-login";
import { cliEnvironment, runCliProcess, type CliLimits, type CliProcessEnd } from "./cli-process";

export type ClaudeWorkerRequest = Readonly<{
  prompt: string;
  systemPrompt: string;
  cwd: string;
  /** Folders beside `cwd` the file tools may read. */
  readable: readonly string[];
  model: string;
  effort: string;
  schema: string | null;
  limits: CliLimits;
  signal?: AbortSignal;
  onStep: (step: CliStep) => void;
}>;

export type ClaudeWorkerResult = Readonly<{ run: ClaudeRun; end: CliProcessEnd }>;

type ClaudeRunArguments = Readonly<{ model: string; effort: string; systemPromptFile: string }>;
type ClaudeArguments = ClaudeRunArguments & Pick<ClaudeWorkerRequest, "schema" | "readable">;

/** What every run of ours gets: one answer, no login or setup but the operator's own, and nobody to ask. */
const commonArgs = ({ model, effort, systemPromptFile }: ClaudeRunArguments): readonly string[] => [
  "-p",
  "--output-format", "stream-json", "--verbose",
  "--model", model,
  "--effort", effort,
  "--restricted", "--strict-mcp-config", "--disable-slash-commands",
  "--permission-mode", "dontAsk", "--permission-prompts", "none",
  "--no-session-persistence",
  "--append-system-prompt-file", systemPromptFile,
];

/** `schema` without the line that names its dialect: `claude` 2.1.354 looks that up, does not find it, and refuses to start. */
function schemaArgument(schema: string): string {
  const rules: unknown = JSON.parse(schema);
  return isRecord(rules) ? JSON.stringify({ ...rules, $schema: undefined }) : schema;
}

/** The program's arguments; the prompt is not among them, since it goes to its input. */
export const claudeWorkerArgs = ({ schema, readable, ...run }: ClaudeArguments): readonly string[] => Object.freeze([
  ...commonArgs(run),
  "--safe-mode",
  "--tools", "Read,Grep,Glob",
  ...readable.flatMap((folder) => ["--add-dir", folder]),
  ...(schema === null ? [] : ["--json-schema", schemaArgument(schema)]),
]);

/**
 * The arguments of a run that writes. `--safe-mode` would turn off our own hooks
 * too, so the setup of the user and the project is left out by naming no source of it.
 * `project` is there to be read, as a Pi child can: `claude` would let its tools write there too, and Loom's guard refuses that.
 */
export const claudeChildArgs = ({ settingsFile, project, ...run }: ClaudeRunArguments & Readonly<{ settingsFile: string; project: string }>): readonly string[] => Object.freeze([
  ...commonArgs(run),
  "--add-dir", project,
  "--setting-sources", "",
  "--settings", settingsFile,
  "--tools", CLAUDE_CHILD_TOOLS.join(","),
  "--allowedTools", CLAUDE_CHILD_TOOLS.join(","),
]);

export async function runClaudeWorker(request: ClaudeWorkerRequest): Promise<ClaudeWorkerResult> {
  const directory = mkdtempSync(join(tmpdir(), "loom-claude-worker-"));
  try {
    const systemPromptFile = join(directory, "system-prompt.md");
    writeFileSync(systemPromptFile, request.systemPrompt, { mode: 0o600 });
    let run = NO_CLAUDE_RUN;
    const end = await runCliProcess({
      command: cliProgram("claude", process.env),
      args: claudeWorkerArgs({ ...request, systemPromptFile }),
      cwd: request.cwd,
      env: cliEnvironment(process.env),
      input: request.prompt,
      limits: request.limits,
      ...(request.signal === undefined ? {} : { signal: request.signal }),
      onLine: (raw) => {
        const line = parseClaudeLine(raw);
        if (line === null) return "nothing";
        run = withClaudeLine(run, line);
        if (line.kind === "end") return "finished";
        if (line.kind !== "assistant") return "nothing";
        line.steps.forEach(request.onStep);
        return "answering";
      },
    });
    return Object.freeze({ run, end });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
