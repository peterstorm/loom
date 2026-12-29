/**
 * One subagent task on the operator's own `agy` program: one whose calls Loom
 * judges (`pi/cli-child.ts`), or one that only reads files. Imperative shell.
 *
 * For the second: `agy` has no switch that makes it read-only and ignore a repository's own
 * customizations, so the boundary is built around it: a disposable worktree with
 * those stripped (`pi/agy-workspace.ts`), a plugin agent that declares only what
 * reads (`pi/agy-worker-boundary.ts`), per-session permission rules, and a hook
 * whose receipt must show that no other tool ran (`pi/agy-worker-receipt.ts`).
 */

import { realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { agyOutage } from "../engine/src/core/agy-quota";
import {
  AGY_WORKER_LIST_TOOL,
  AGY_WORKER_MCP_SERVER,
  AGY_WORKER_PLUGIN_NAME,
  AGY_WORKER_SEARCH_TOOL,
} from "../engine/src/core/agy-worker-receipt";
import { couldNotStart, heldOutage, type CliOutage, type CliStep, type JudgedWork } from "../engine/src/core/cli-backend";
import { CLI_QUESTION_TOOL, QUESTION_TOOL } from "../engine/src/core/cli-child-dialect";
import { agyCustomizationRefusal, READER_NEEDS_NODE } from "../engine/src/core/cli-machine";
import { abortedCliWorkerResult, cliWorkerResult, type CliWorkerEnd, type CliWorkerResult } from "../engine/src/core/worker-result";
import { cliProgram, programPath } from "../engine/src/utils/cli-login";
import { observeAgyCustomizations } from "../engine/src/utils/cli-machine";
import { agyLineShows, agyStepOf, agyUnable, agyWorkerResult, promptArgument, runAgyWorker, type AgyProgress, type AgyWorkerResult } from "./agy-worker";
import { AGY_WORKER_AGENT_NAME, installReadOnlyAgyWorkerBoundary } from "./agy-worker-boundary";
import { runAgyWorkerWithReceipt } from "./agy-worker-receipt";
import { withAgyWorkerWorkspace, type AgyWorkspace } from "./agy-workspace";
import { judgedEnd, runCliChild, unableScope } from "./cli-child";
import { cliEnvironment, runCliProcess } from "./cli-process";
import { cliWorkerBriefText, deliverCliWorkerBrief, type CliWorkerBrief } from "./cli-worker-brief";
import { isGrantSpent, QUESTION_NOTE, type AnsweringTaskRun, type CliTaskRun, type JudgedTaskRun } from "./cli-task-run";
import { inRunFolder } from "./run-folder";

/** Deny rules win over allow rules, so MCP is allowed for the worker's own server and otherwise left unanswered, which headless `agy` refuses. */
export const READ_ONLY_AGY_SETTINGS = Object.freeze({
  permissions: Object.freeze({
    allow: Object.freeze([`mcp(${AGY_WORKER_PLUGIN_NAME}_${AGY_WORKER_MCP_SERVER}/*)`]),
    deny: Object.freeze(["write_file(*)", "edit_file(*)", "command(*)", "unsandboxed(*)", "read_url(*)", "execute_url(*)", "download_url(*)"]),
  }),
  agentMode: "",
  toolPermission: "request-review",
  allowNonWorkspaceAccess: false,
});

/** What a search of the copy must not be taken to prove: files that are in the repository and not in the copy. */
const leftOut = (stripped: readonly string[]): string =>
  "The copy leaves out files that Git ignores and the files of submodules" + (stripped.length === 0 ? ". " : `, and also ${stripped.join(", ")}. `) +
  "If your task needs one of those, say that you could not see it, never that it does not exist.";

export function agyTaskPrompt(systemPrompt: string, task: string, { workerCwd, stripped }: AgyWorkspace, brief: CliWorkerBrief | null): string {
  return [
    `You work read-only in an isolated copy of the repository at ${workerCwd}. ` +
      `Your tools are read_file, ${AGY_WORKER_SEARCH_TOOL} (search file text) and ${AGY_WORKER_LIST_TOOL} (find files by name); ` +
      "where these instructions name read, grep, find, ls or a shell command, use those instead. " +
      "Give read_file absolute paths. You cannot write files, run commands, use the network or start subagents. " +
      leftOut(stripped),
    ...(brief === null ? [] : [cliWorkerBriefText(brief)]),
    ...(systemPrompt.trim() === "" ? [] : [systemPrompt.trim()]),
    `Task: ${task}`,
  ].join("\n\n");
}

/** What the program held to the schema where there was one, never the prose beside it; else its response. */
const answerOf = ({ structuredOutput, response }: AgyWorkerResult): string =>
  structuredOutput === null ? response ?? "" : JSON.stringify(structuredOutput);

/** How the run ended, with the disposable worktree's paths told as the operator's own. */
export function agyEnd(result: AgyWorkerResult, toRealPaths: (text: string) => string): CliWorkerEnd {
  if (result.outcome !== "success") return Object.freeze({ kind: "failed", outcome: result.outcome, error: result.error });
  const answer = answerOf(result).trim();
  return Object.freeze(answer === ""
    ? { kind: "failed", outcome: "failed", error: "agy gave an empty answer" }
    : { kind: "answered", answer: toRealPaths(answer) });
}

const QUOTA_TIMEOUT_MS = 15_000;

/** What `agy usage --json` prints, or null when it gives nothing in time or the parent gives up. */
async function quotaReport(signal: AbortSignal | undefined): Promise<string | null> {
  const { stdout } = await runCliProcess({
    command: cliProgram("agy", process.env),
    args: ["usage", "--json"],
    cwd: tmpdir(),
    env: cliEnvironment(process.env),
    limits: { firstAnswerMs: QUOTA_TIMEOUT_MS, silenceMs: QUOTA_TIMEOUT_MS, totalMs: QUOTA_TIMEOUT_MS, finishMs: QUOTA_TIMEOUT_MS },
    onLine: () => "answering",
    ...(signal === undefined ? {} : { signal }),
  });
  return stdout.trim() === "" ? null : stdout;
}

/** Why `agy` should get no more work after this run. The quota is asked for only when the program itself failed. */
async function outageAfter({ blame, error, reported }: AgyWorkerResult, end: CliWorkerEnd, model: string, signal: AbortSignal | undefined): Promise<CliOutage | null> {
  if (end.kind !== "failed") return null;
  const silent = blame === "silence";
  if (!silent && end.outcome !== "failed") return null;
  const outage = agyOutage({ error: error ?? "", reported }, await quotaReport(signal), model, Date.now());
  return outage ?? (silent ? heldOutage("not answering", Date.now()) : null);
}

const withSettingsFile = <T>(use: (path: string) => Promise<T>): Promise<T> => inRunFolder("loom-agy-worker-settings", (directory) => {
  const path = join(directory, "settings.json");
  writeFileSync(path, JSON.stringify(READ_ONLY_AGY_SETTINGS), { mode: 0o600 });
  return use(path);
});

/** Tells each tool call once: `agy` repeats a step's event while it runs. */
function stepReader(onStep: (step: CliStep) => void, toRealPaths: (text: string) => string): (progress: AgyProgress) => void {
  const told = new Set<number | null>();
  return (progress) => {
    const step = agyStepOf(progress);
    if (step === null || progress.kind !== "step" || (progress.stepIndex !== null && told.has(progress.stepIndex))) return;
    told.add(progress.stepIndex);
    onStep({ ...step, args: Object.fromEntries(Object.entries(step.args).map(([key, value]) => [key, typeof value === "string" ? toRealPaths(value) : value])) });
  };
}

/** The file of the `node` that runs the worker's hook and its search server, found before the worker starts: `agy` goes on without a hook it cannot run. */
function nodeProgram(): string {
  const node = programPath("node", process.env);
  if (node === null) throw new Error(READER_NEEDS_NODE);
  return node;
}

let lastTurn: Promise<void> = Promise.resolve();

/**
 * Wait for a turn to make a copy of the repository. Making one holds up all of Pi
 * for as long as Git takes, so workers that start together make theirs one by
 * one, and in between Pi draws, reads its children and hears an abort.
 */
function copyTurn(): Promise<void> {
  lastTurn = lastTurn.then(() => new Promise((next) => { setImmediate(next); }));
  return lastTurn;
}

/** `result`, which also says that the worker's copy is still there and why: the operator has to remove it. */
export const withLeftover = (result: CliWorkerResult, leftover: string): CliWorkerResult =>
  Object.freeze({ ...result, stderr: [result.stderr.trimEnd(), `The worker's copy of the repository was left behind: ${leftover}`].filter((part) => part !== "").join("\n") });

const COMMAND_NOTE = "with no terminal and nothing to read from. One that takes long goes on in the background, and you are told when it ends: " +
  "wait for that before you build on it or finish. You cannot start subagents or daemons, or type into a running command.";

const DOCUMENT_NOTE = "You may write only below the folders your task names for its document; a write anywhere else is refused.";

const AUTHOR_NOTE = "Where these instructions name read, edit, write or bash, use those, " +
  `and where they name grep, find or ls, run a command. Give every tool absolute paths. Each command starts in the folder you were started in, ${COMMAND_NOTE} ${DOCUMENT_NOTE}`;

const JUDGED_TOOL_NOTE: Readonly<Record<JudgedWork, string>> = Object.freeze({
  document: `Your tools are read_file, edit_file, write_file and run_command, and nothing else. ${AUTHOR_NOTE}`,
  interview: `Your tools are read_file, edit_file, write_file and run_command, one of Loom's that asks the user (its name ends in _${CLI_QUESTION_TOOL}), and nothing else. Where these instructions name ${QUESTION_TOOL}, use the last: ${QUESTION_NOTE} ${AUTHOR_NOTE}`,
  "document-from-files": "Your tools are read_file, edit_file and write_file, and two of Loom's: one that searches the project's text (its name ends in _search) and one that lists its files (_list_files). " +
    "Where these instructions name read, edit or write, use the first three, for grep the search and for find or ls the list. Give every tool absolute paths. " +
    `You run no commands and start no subagents. ${DOCUMENT_NOTE}`,
  implement: "Your tools are read_file, edit_file, write_file and run_command, and nothing else: where these instructions name read, edit, write or bash, use those, " +
    `and where they name grep, find or ls, run a command. Give every tool absolute paths. Each command starts at the root of this worktree, ${COMMAND_NOTE}`,
  read: "Your tools are read_file and run_command, and nothing else: where these instructions name read or bash, use those, " +
    `and where they name grep, find or ls, run a command. Give every tool absolute paths. Each command starts in the folder you were started in, ${COMMAND_NOTE} ` +
    "What a command prints is cut in the middle above about 10 KB, and what was cut counts as not read. So give each command that reads a Context Packet `--limit 4096`, " +
    "also with `--diff`, and go on from its `nextOffset` until that is null. You change no file.",
});

/**
 * A task whose calls are judged. The retry of an implementer is a new task, which
 * would come here again, so an `agy` that never got to work counts as out for a while. A
 * reader's task goes on at once, and another model may well work here.
 */
async function runJudged({ request, model, effort, systemPrompt, task, cwd, limits, signal, dialogs, onStep }: JudgedTaskRun): Promise<CliWorkerResult> {
  const showStep = stepReader(onStep, (text) => text);
  const ended = await runCliChild({
    backend: "agy", work: request.work, task, model, effort, limits, ...(dialogs === undefined ? {} : { dialogs }),
    systemPrompt: [systemPrompt.trim(), JUDGED_TOOL_NOTE[request.work]].filter((part) => part !== "").join("\n\n"),
    cwd: realpathSync.native(cwd),
    onLine: (line) => {
      const { shows, progress } = agyLineShows(line);
      if (progress !== null) showStep(progress);
      return shows;
    },
    ...(signal === undefined ? {} : { signal }),
  });
  const result = agyWorkerResult(ended.end);
  const said = agyEnd(result, (text) => text);
  const outage = await outageAfter(result, said, model, signal);
  const unable = unableScope(ended);
  if (said.kind === "failed" && signal?.aborted) return abortedCliWorkerResult("agy", model);
  return cliWorkerResult({
    backend: "agy", end: judgedEnd(ended, said, result.reported && result.outcome === "failed"), model: result.model ?? model, usage: result.usage, stderr: result.stderr,
    outage: outage ?? (unable !== null && isGrantSpent(request) ? couldNotStart(unable, Date.now()) : null),
    backendFailed: outage?.scope ?? unable ?? false,
  });
}

export async function runAgyTask(taskRun: CliTaskRun): Promise<CliWorkerResult> {
  // Asked before the run was given to `agy` too; the files can have come since.
  const refusal = agyCustomizationRefusal(observeAgyCustomizations(process.env));
  if (refusal !== null) throw new Error(refusal);
  const { request } = taskRun;
  return request.kind === "judged" ? runJudged({ ...taskRun, request }) : runReader({ ...taskRun, request });
}

async function runReader({ request, model, effort, systemPrompt, task, cwd, limits, signal, onStep }: AnsweringTaskRun): Promise<CliWorkerResult> {
  const node = nodeProgram();
  await copyTurn();
  if (signal?.aborted) return abortedCliWorkerResult("agy", model);
  const { value: result, leftover } = await withAgyWorkerWorkspace(cwd, async (copy) => {
    const { workerCwd, worktreeRoot } = copy;
    const repositoryRoot = resolve(realpathSync.native(cwd), relative(workerCwd, worktreeRoot));
    const toRealPaths = (text: string): string => text.replaceAll(worktreeRoot, repositoryRoot);
    const issued = request.kind === "issued" ? request : null;
    const brief = issued === null ? null : deliverCliWorkerBrief(worktreeRoot, { cwd, copy: worktreeRoot }, task, issued.identity);
    installReadOnlyAgyWorkerBoundary(worktreeRoot, { node, includeFinish: issued !== null });
    const run = await runAgyWorkerWithReceipt((receiptEnv) => withSettingsFile((settingsPath) => runAgyWorker({
      agyBin: cliProgram("agy", process.env),
      prompt: promptArgument(agyTaskPrompt(systemPrompt, task, copy, brief), worktreeRoot),
      cwd: workerCwd,
      model,
      effort,
      agent: AGY_WORKER_AGENT_NAME,
      schema: issued?.answerSchema ?? null,
      settingsPath,
      extraEnv: receiptEnv,
      limits,
      onProgress: stepReader(onStep, toRealPaths),
      ...(signal === undefined ? {} : { signal }),
    })));
    const end = agyEnd(run, toRealPaths);
    // An outage is asked about only when there is no answer, so it is why there is none.
    const outage = await outageAfter(run, end, model, signal);
    // Also when the parent gave up while the quota was asked for: that is no longer a failure to act on.
    if (end.kind === "failed" && signal?.aborted) return abortedCliWorkerResult("agy", model);
    return cliWorkerResult({ backend: "agy", end, model: run.model ?? model, usage: run.usage, stderr: run.stderr, outage, backendFailed: outage?.scope ?? agyUnable(run) ?? false });
  });
  return leftover === null ? result : withLeftover(result, leftover);
}
