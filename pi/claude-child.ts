/** Runs an implementing task on the operator's own `claude`, judged as a Pi child is (imperative shell over `pi/claude-child-host.ts`). ADR-0184. */

import { fileURLToPath } from "node:url";
import { parseClaudeChildReport, type ClaudeChildJob, type ClaudeChildReport } from "../engine/src/core/claude-child-report";
import { NO_CLAUDE_RUN, parseClaudeLine, withClaudeLine, type ClaudeRun } from "../engine/src/core/claude-worker-stream";
import type { CliStep } from "../engine/src/core/cli-backend";
import { projectOfAgentWorktree } from "../engine/src/core/engine-owned-paths";
import { runCliProcess, type CliLimits, type CliProcessEnd } from "./cli-process";
import { PI_SUBAGENT_ENV } from "./subagent-process";

const HOST = fileURLToPath(new URL("./claude-child-host.ts", import.meta.url));

export type ClaudeChildRequest = ClaudeChildJob & Readonly<{
  /** The attempt's own worktree. */
  cwd: string;
  limits: CliLimits;
  signal?: AbortSignal;
  onStep: (step: CliStep) => void;
}>;

export type ClaudeChildEnd = Readonly<{ run: ClaudeRun; end: CliProcessEnd; report: ClaudeChildReport }>;

export async function runClaudeChild({ cwd, limits, signal, onStep, ...job }: ClaudeChildRequest): Promise<ClaudeChildEnd> {
  if (projectOfAgentWorktree(cwd) === null) throw new Error(`claude writes only in an attempt's own worktree, and ${cwd} is none`);
  let run = NO_CLAUDE_RUN;
  let report: ClaudeChildReport | null = null;
  const end = await runCliProcess({
    command: "bun",
    args: [HOST],
    cwd,
    env: { ...process.env, [PI_SUBAGENT_ENV]: "1" },
    input: JSON.stringify(job),
    limits,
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
  return Object.freeze({ run, end, report: report ?? Object.freeze({ kind: "fault", reason: "the process that judges claude ended without a report" }) });
}
