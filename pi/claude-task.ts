/** One subagent task on the operator's own `claude` program: read-only (`pi/claude-worker.ts`), or an implementer's (`pi/claude-child.ts`). Imperative shell. */

import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLAUDE_SHARE_VARIABLE, claudeCouldNotRun, claudeFailure, claudeSpent, parseClaudeShare } from "../engine/src/core/claude-worker-stream";
import { heldOutage } from "../engine/src/core/cli-backend";
import { cliWorkerResult, EMPTY_WORKER_USAGE, type CliWorkerEnd, type CliWorkerResult, type CliWorkerRun } from "../engine/src/core/worker-result";
import { resolveCanonicalGitRepositoryRoot } from "../engine/src/utils/workspace-digest";
import { runClaudeChild, type ClaudeChildEnd } from "./claude-child";
import { runClaudeWorker, type ClaudeWorkerResult } from "./claude-worker";
import type { CliStop } from "./cli-process";
import { cliWorkerBriefText, deliverCliWorkerBrief } from "./cli-worker-brief";
import type { CliTaskRun } from "./cli-worker";

const TOOL_NOTE = "Your tools are Read, Grep and Glob, and nothing else: where these instructions name read, grep, find, ls or a shell command, " +
  "use those instead. You cannot write files, run commands, use the network or start subagents.";

const CHILD_TOOL_NOTE = "Your tools are Read, Grep, Glob, Edit, Write and Bash, and nothing else: where these instructions name read, grep, find, ls, edit, write " +
  "or bash, use those. Each command starts at the root of this worktree and runs in the foreground. " +
  "Read opens files of this worktree and of the project it belongs to; print any other with a command. You cannot start subagents.";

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

/** How an implementer's run ended. It counts only with the transcript Loom vouches for. */
export function claudeChildEnd({ run, end, report }: ClaudeChildEnd): CliWorkerEnd {
  const said = claudeEnd({ run, end });
  // The process that judges the run can end it before `claude` says anything, and then knows why.
  if (report.kind !== "messages" && end.stopped === null && run.end?.failed !== true) return Object.freeze({ kind: "failed", outcome: "failed", error: report.reason });
  if (said.kind !== "answered") return said;
  return report.kind === "messages"
    ? Object.freeze({ kind: "worked", answer: said.answer, messages: report.messages })
    : Object.freeze({ kind: "failed", outcome: "failed", error: report.reason });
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

/** The system prompt with a note on the tools the program really has. */
const withToolNote = (systemPrompt: string, note: string): string => [systemPrompt.trim(), note].filter((part) => part !== "").join("\n\n");

/** What every run says beside how it ended. */
const reported = ({ run, end }: ClaudeWorkerResult, model: string): Pick<CliWorkerRun, "backend" | "model" | "usage" | "stderr" | "outage" | "backendFailed"> => ({
  backend: "claude",
  model: run.model ?? model,
  usage: run.end?.usage ?? EMPTY_WORKER_USAGE,
  stderr: end.stderr,
  ...backendAfter({ run, end }, parseClaudeShare(process.env[CLAUDE_SHARE_VARIABLE]), Date.now()),
});

/**
 * The write grant is spent when the run starts, so whatever goes wrong then, this
 * task goes to no other backend. Its retry is a new task: a `claude` that never got
 * to work counts as out for a while, or every retry would come here again.
 */
async function runImplementer({ model, effort, systemPrompt, task, cwd, limits, signal, onStep }: CliTaskRun): Promise<CliWorkerResult> {
  const ended = await runClaudeChild({
    task, model, effort, limits, onStep,
    systemPrompt: withToolNote(systemPrompt, CHILD_TOOL_NOTE),
    cwd: realpathSync.native(cwd),
    ...(signal === undefined ? {} : { signal }),
  });
  const { outage, ...said } = reported(ended, model);
  const isUnable = ended.report.kind === "unable" && ended.end.stopped === null;
  return cliWorkerResult({
    ...said, end: claudeChildEnd(ended), backendFailed: false,
    outage: outage ?? (isUnable ? heldOutage("could not start", Date.now()) : null),
  });
}

export async function runClaudeTask(taskRun: CliTaskRun): Promise<CliWorkerResult> {
  return taskRun.request.kind === "implementer" ? runImplementer(taskRun) : runReader(taskRun);
}

async function runReader({ request, model, effort, systemPrompt, task, cwd, limits, signal, onStep }: CliTaskRun): Promise<CliWorkerResult> {
  const realCwd = realpathSync.native(cwd);
  const briefFolder = request.kind === "issued" ? realpathSync.native(mkdtempSync(join(tmpdir(), "loom-claude-brief-"))) : null;
  try {
    const brief = request.kind === "issued" && briefFolder !== null
      ? cliWorkerBriefText(deliverCliWorkerBrief(briefFolder, { cwd: realCwd, copy: null }, task, request.identity))
      : null;
    const result = await runClaudeWorker({
      prompt: [...(brief === null ? [] : [brief]), `Task: ${task}`].join("\n\n"),
      systemPrompt: withToolNote(systemPrompt, TOOL_NOTE),
      cwd: realCwd,
      readable: [...repositoryAround(realCwd), ...(briefFolder === null ? [] : [briefFolder])],
      model,
      effort,
      schema: request.kind === "issued" ? request.answerSchema : null,
      limits,
      onStep,
      ...(signal === undefined ? {} : { signal }),
    });
    return cliWorkerResult({ ...reported(result, model), end: claudeEnd(result) });
  } finally {
    if (briefFolder !== null) rmSync(briefFolder, { recursive: true, force: true });
  }
}
