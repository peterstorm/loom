/** One subagent task on the operator's own `claude` program, read-only (imperative shell over `pi/claude-worker.ts`). */

import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLAUDE_SHARE_VARIABLE, claudeCouldNotRun, claudeFailure, claudeSpent, parseClaudeShare } from "../engine/src/core/claude-worker-stream";
import { heldOutage } from "../engine/src/core/cli-backend";
import { cliWorkerResult, EMPTY_WORKER_USAGE, type CliWorkerEnd, type CliWorkerResult, type CliWorkerRun } from "../engine/src/core/worker-result";
import { resolveCanonicalGitRepositoryRoot } from "../engine/src/utils/workspace-digest";
import { runClaudeWorker, type ClaudeWorkerResult } from "./claude-worker";
import type { CliStop } from "./cli-process";
import { cliWorkerBriefText, deliverCliWorkerBrief } from "./cli-worker-brief";
import type { CliTaskRun } from "./cli-worker";

const TOOL_NOTE = "Your tools are Read, Grep and Glob, and nothing else: where these instructions name read, grep, find, ls or a shell command, " +
  "use those instead. You cannot write files, run commands, use the network or start subagents.";

const STOPPED: Readonly<Record<CliStop, Extract<CliWorkerEnd, { kind: "failed" }>>> = Object.freeze({
  aborted: Object.freeze({ kind: "failed", outcome: "aborted", error: "claude was aborted" }),
  unanswered: Object.freeze({ kind: "failed", outcome: "timed-out", error: "claude gave no answer in time" }),
  silent: Object.freeze({ kind: "failed", outcome: "timed-out", error: "claude went quiet and was stopped" }),
  deadline: Object.freeze({ kind: "failed", outcome: "timed-out", error: "claude ran for too long and was stopped" }),
});

/** The last line a program that broke off wrote to stderr. */
const lastLine = (text: string): string => text.trim().split("\n").at(-1) ?? "";

/** How the run ended. An answer that arrived counts even when the program was stopped or ended badly after it. */
export function claudeEnd({ run, end }: ClaudeWorkerResult): CliWorkerEnd {
  const failed = (error: string): CliWorkerEnd => Object.freeze({ kind: "failed", outcome: "failed", error });
  if (run.end !== null && !run.end.failed) {
    const answer = run.end.structured === null ? run.end.text.trim() : JSON.stringify(run.end.structured);
    return answer === "" ? failed("claude gave an empty answer") : Object.freeze({ kind: "answered", answer });
  }
  if (end.stopped !== null) return STOPPED[end.stopped];
  if (end.spawnError !== null) return failed(`claude could not be started: ${end.spawnError}`);
  if (run.end !== null) return failed(run.end.text || run.end.errorName || "claude failed without saying why");
  return failed(`claude ended without a result (exit ${end.exitCode ?? end.exitSignal}): ${lastLine(end.stderr)}`);
}

/** What the run says about the program: whether that is why there is no answer, and whether it should get more work. */
function backendAfter({ run, end }: ClaudeWorkerResult, share: number, now: number): Pick<CliWorkerRun, "outage" | "backendFailed"> {
  const failure = claudeFailure(run, now) ?? (end.stopped === "unanswered" ? heldOutage("not answering", now) : null);
  const couldNotRun = end.spawnError !== null || (end.stopped === null && claudeCouldNotRun(run));
  return { backendFailed: failure !== null || couldNotRun, outage: failure ?? claudeSpent(run, share, now) };
}

/** The repository around `cwd`, which the file tools may read beside it; none outside a repository. */
function repositoryAround(cwd: string): readonly string[] {
  const root = resolveCanonicalGitRepositoryRoot(cwd);
  return root.ok && root.value !== cwd ? [root.value] : [];
}

export async function runClaudeTask({ request, model, effort, systemPrompt, task, cwd, limits, signal, onStep }: CliTaskRun): Promise<CliWorkerResult> {
  const realCwd = realpathSync.native(cwd);
  const briefFolder = request.kind === "issued" ? realpathSync.native(mkdtempSync(join(tmpdir(), "loom-claude-brief-"))) : null;
  try {
    const brief = request.kind === "issued" && briefFolder !== null
      ? cliWorkerBriefText(deliverCliWorkerBrief(briefFolder, { cwd: realCwd, copy: null }, task, request.identity))
      : null;
    const result = await runClaudeWorker({
      prompt: [...(brief === null ? [] : [brief]), `Task: ${task}`].join("\n\n"),
      systemPrompt: [systemPrompt.trim(), TOOL_NOTE].filter((part) => part !== "").join("\n\n"),
      cwd: realCwd,
      readable: [...repositoryAround(realCwd), ...(briefFolder === null ? [] : [briefFolder])],
      model,
      effort,
      schema: request.kind === "issued" ? request.answerSchema : null,
      limits,
      onStep,
      ...(signal === undefined ? {} : { signal }),
    });
    return cliWorkerResult({
      backend: "claude",
      end: claudeEnd(result),
      model: result.run.model ?? model,
      usage: result.run.end?.usage ?? EMPTY_WORKER_USAGE,
      stderr: result.end.stderr,
      ...backendAfter(result, parseClaudeShare(process.env[CLAUDE_SHARE_VARIABLE]), Date.now()),
    });
  } finally {
    if (briefFolder !== null) rmSync(briefFolder, { recursive: true, force: true });
  }
}
