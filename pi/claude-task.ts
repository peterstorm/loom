/** One subagent task on the operator's own `claude` program: read-only (`pi/claude-worker.ts`), or judged call by call (`pi/cli-child.ts`). Imperative shell. */

import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLAUDE_QUESTION_TOOL } from "../engine/src/core/claude-child-tools";
import { CLAUDE_SHARE_VARIABLE, claudeCouldNotRun, claudeFailure, claudeRunOf, claudeSpent, parseClaudeLine, parseClaudeShare } from "../engine/src/core/claude-worker-stream";
import { heldOutage, type JudgedWork } from "../engine/src/core/cli-backend";
import { QUESTION_TOOL } from "../engine/src/core/cli-child-dialect";
import { cliWorkerResult, EMPTY_WORKER_USAGE, type CliWorkerEnd, type CliWorkerResult, type CliWorkerRun } from "../engine/src/core/worker-result";
import { resolveCanonicalGitRepositoryRoot } from "../engine/src/utils/workspace-digest";
import { runClaudeWorker, type ClaudeWorkerResult } from "./claude-worker";
import { isUnable, judgedEnd, runCliChild } from "./cli-child";
import type { CliLineShows, CliStop } from "./cli-process";
import { cliWorkerBriefText, deliverCliWorkerBrief } from "./cli-worker-brief";
import { isGrantSpent, QUESTION_NOTE, type AnsweringTaskRun, type CliTaskRun, type JudgedTaskRun } from "./cli-task-run";

const TOOL_NOTE = "Your tools are Read, Grep and Glob, and nothing else: where these instructions name read, grep, find, ls or a shell command, " +
  "use those instead. You cannot write files, run commands, use the network or start subagents.";

const DOCUMENT_NOTE = "You may write only below the folders your task names for its document; a write anywhere else is refused. You cannot start subagents.";

const AUTHOR_NOTE = "Where these instructions name read, grep, find, ls, edit, write or bash, use those. " +
  "Each command starts in the folder you were started in and runs in the foreground. " +
  `Read opens files of this project; print any other with a command. ${DOCUMENT_NOTE}`;

const JUDGED_TOOL_NOTE: Readonly<Record<JudgedWork, string>> = Object.freeze({
  document: `Your tools are Read, Grep, Glob, Edit, Write and Bash, and nothing else. ${AUTHOR_NOTE}`,
  interview: `Your tools are Read, Grep, Glob, Edit, Write, Bash and ${CLAUDE_QUESTION_TOOL}, and nothing else. Where these instructions name ${QUESTION_TOOL}, use ${CLAUDE_QUESTION_TOOL}: ${QUESTION_NOTE} ${AUTHOR_NOTE}`,
  "document-from-files": "Your tools are Read, Grep, Glob, Edit and Write, and nothing else: where these instructions name read, grep, find, ls, edit or write, use those. " +
    `They open files of this project alone, and you run no commands. ${DOCUMENT_NOTE}`,
  implement: "Your tools are Read, Grep, Glob, Edit, Write and Bash, and nothing else: where these instructions name read, grep, find, ls, edit, write " +
    "or bash, use those. Each command starts at the root of this worktree and runs in the foreground. " +
    "Read opens files of this worktree and of the project it belongs to; print any other with a command. You cannot start subagents.",
  read: "Your tools are Read, Grep, Glob and Bash, and nothing else: where these instructions name read, grep, find, ls or bash, use those. " +
    "Each command starts in the folder you were started in and runs in the foreground. " +
    "Read opens files of this project; print any other with a command. You change no file, and you cannot start subagents.",
});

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
 * A task whose calls are judged. The retry of an implementer is a new task, which
 * would come here again, so a `claude` that never got to work counts as out for a while. A
 * reader's task goes on at once, and another model may well work here.
 */
async function runJudged({ request, model, effort, systemPrompt, task, cwd, limits, signal, dialogs, onStep }: JudgedTaskRun): Promise<CliWorkerResult> {
  let began = false;
  const ended = await runCliChild({
    backend: "claude", work: request.work, task, model, effort, limits, ...(dialogs === undefined ? {} : { dialogs }),
    systemPrompt: withToolNote(systemPrompt, JUDGED_TOOL_NOTE[request.work]),
    cwd: realpathSync.native(cwd),
    onLine: (raw): CliLineShows => {
      const line = parseClaudeLine(raw);
      if (line?.kind === "assistant") {
        began = true;
        line.steps.forEach(onStep);
      }
      return began ? "answering" : "nothing";
    },
    ...(signal === undefined ? {} : { signal }),
  });
  const result: ClaudeWorkerResult = { run: claudeRunOf(ended.end.stdout), end: ended.end };
  const { outage, ...said } = reported(result, model);
  return cliWorkerResult({
    ...said, end: judgedEnd(ended, claudeEnd(result), result.run.end?.failed === true),
    outage: outage ?? (isUnable(ended) && isGrantSpent(request) ? heldOutage("could not start", Date.now()) : null),
  });
}

export async function runClaudeTask(taskRun: CliTaskRun): Promise<CliWorkerResult> {
  const { request } = taskRun;
  return request.kind === "judged" ? runJudged({ ...taskRun, request }) : runReader({ ...taskRun, request });
}

async function runReader({ request, model, effort, systemPrompt, task, cwd, limits, signal, onStep }: AnsweringTaskRun): Promise<CliWorkerResult> {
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
