/** Runs an implementing task on the operator's own `claude`, judged as a Pi child is (imperative shell over `pi/claude-child-host.ts`). ADR-0184. */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseClaudeChildReport, type ClaudeChildJob, type ClaudeChildReport } from "../engine/src/core/claude-child-report";
import { NO_CLAUDE_RUN, parseClaudeLine, withClaudeLine, type ClaudeRun } from "../engine/src/core/claude-worker-stream";
import type { CliStep } from "../engine/src/core/cli-backend";
import { projectOfAgentWorktree } from "../engine/src/core/engine-owned-paths";
import { runCliProcess, type CliLimits, type CliProcessEnd } from "./cli-process";
import { PI_SUBAGENT_ENV } from "./subagent-process";

const HOST = fileURLToPath(new URL("./claude-child-host.ts", import.meta.url));

/**
 * `claude` says nothing while a command runs, for up to 10 minutes, nor while the
 * call after it is judged, for up to 5. A Pi child has no limit at all.
 */
export const CLAUDE_CHILD_LIMITS: CliLimits = Object.freeze({ firstAnswerMs: 180_000, silenceMs: 1_200_000, totalMs: 14_400_000, finishMs: 10_000 });

/** `cwd` is the attempt's own worktree. */
export type ClaudeChildRequest = Omit<ClaudeChildJob, "directory"> & Readonly<{
  limits: CliLimits;
  signal?: AbortSignal;
  onStep: (step: CliStep) => void;
}>;

export type ClaudeChildEnd = Readonly<{ run: ClaudeRun; end: CliProcessEnd; report: ClaudeChildReport }>;

export async function runClaudeChild(request: ClaudeChildRequest): Promise<ClaudeChildEnd> {
  if (projectOfAgentWorktree(request.cwd) === null) throw new Error(`claude writes only in an attempt's own worktree, and ${request.cwd} is none`);
  const directory = mkdtempSync(join(tmpdir(), "loom-claude-child-"));
  try {
    return await runHost(request, directory);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

const unreported = ({ spawnError }: CliProcessEnd): ClaudeChildReport => Object.freeze(spawnError === null
  ? { kind: "fault", reason: "the process that judges claude ended without a report" }
  : { kind: "unable", reason: `bun, which judges claude, could not be started: ${spawnError}` });

async function runHost({ limits, signal, onStep, ...job }: ClaudeChildRequest, directory: string): Promise<ClaudeChildEnd> {
  let run = NO_CLAUDE_RUN;
  let report: ClaudeChildReport | null = null;
  const end = await runCliProcess({
    command: "bun",
    args: [HOST],
    cwd: "/",
    env: { ...process.env, [PI_SUBAGENT_ENV]: "1" },
    input: JSON.stringify({ ...job, directory }),
    limits,
    endsItsOwn: true,
    ...(signal === undefined ? {} : { signal }),
    onLine: (raw) => {
      report = parseClaudeChildReport(raw) ?? report;
      if (report !== null) return "finished";
      const line = parseClaudeLine(raw);
      if (line !== null) run = withClaudeLine(run, line);
      if (line?.kind === "assistant") line.steps.forEach(onStep);
      return run.began ? "answering" : "nothing";
    },
  });
  return Object.freeze({ run, end, report: report ?? unreported(end) });
}
