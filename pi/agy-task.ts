/**
 * One subagent task on the operator's own `agy` program, read-only
 * (imperative shell).
 *
 * `agy` has no switch that makes it read-only and ignore a repository's own
 * customizations, so the boundary is built around it: a disposable worktree with
 * those stripped (`pi/agy-workspace.ts`), a plugin agent that declares only what
 * reads (`pi/agy-worker-boundary.ts`), per-session permission rules, and a hook
 * whose receipt must show that no other tool ran (`pi/agy-worker-receipt.ts`).
 */

import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { agyOutage } from "../engine/src/core/agy-quota";
import {
  AGY_WORKER_LIST_TOOL,
  AGY_WORKER_MCP_SERVER,
  AGY_WORKER_PLUGIN_NAME,
  AGY_WORKER_SEARCH_TOOL,
} from "../engine/src/core/agy-worker-receipt";
import { heldOutage, type CliOutage, type CliStep } from "../engine/src/core/cli-backend";
import { abortedCliWorkerResult, cliWorkerResult, type CliWorkerEnd, type CliWorkerResult } from "../engine/src/core/worker-result";
import { cliProgram, programPath } from "../engine/src/utils/cli-login";
import { agyStepOf, findGlobalAgyHookEntries, runAgyWorker, type AgyProgress, type AgyWorkerResult } from "./agy-worker";
import { AGY_WORKER_AGENT_NAME, installReadOnlyAgyWorkerBoundary } from "./agy-worker-boundary";
import { runAgyWorkerWithReceipt } from "./agy-worker-receipt";
import { withAgyWorkerWorkspace, type AgyWorkspace } from "./agy-workspace";
import { cliEnvironment, runCliProcess } from "./cli-process";
import { cliWorkerBriefText, deliverCliWorkerBrief, type CliWorkerBrief } from "./cli-worker-brief";
import type { CliTaskRun } from "./cli-worker";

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

/** The longest prompt given as an argument: Linux refuses to start a program with one of 128 KiB. */
const MAX_PROMPT_ARGUMENT_BYTES = 100_000;

/** The prompt as the program can take it: `agy` reads none from its input, so a long one becomes a file it is told to read. */
export function promptArgument(prompt: string, worktreeRoot: string): string {
  if (Buffer.byteLength(prompt) <= MAX_PROMPT_ARGUMENT_BYTES) return prompt;
  const path = join(worktreeRoot, `.loom-task-${randomUUID()}.md`);
  writeFileSync(path, prompt, { flag: "wx" });
  return `Your instructions and your task are in ${path}. Read that file FIRST with read_file, to its end, in parts when it is cut off, and do what it says. If you cannot read it, say so and stop.`;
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
  if (end.kind === "answered") return null;
  const silent = blame === "silence";
  if (!silent && end.outcome !== "failed") return null;
  const outage = agyOutage({ error: error ?? "", reported }, await quotaReport(signal), model, Date.now());
  return outage ?? (silent ? heldOutage("not answering", Date.now()) : null);
}

function assertNoGlobalHooks(): void {
  const home = process.env.HOME;
  const entries = findGlobalAgyHookEntries(home === undefined || home === "" ? homedir() : home);
  if (entries.length > 0) {
    throw new Error(`agy would also run your own global customizations, which this worker cannot vouch for: ${entries.join(", ")}. Remove them to use agy as a subagent backend.`);
  }
}

async function withSettingsFile<T>(use: (path: string) => Promise<T>): Promise<T> {
  const directory = mkdtempSync(join(tmpdir(), "loom-agy-worker-settings-"));
  try {
    const path = join(directory, "settings.json");
    writeFileSync(path, JSON.stringify(READ_ONLY_AGY_SETTINGS), { mode: 0o600 });
    return await use(path);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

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
  if (node === null) throw new Error("agy's read-only boundary runs on node, and there is none in PATH");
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

export async function runAgyTask({ request, model, effort, systemPrompt, task, cwd, limits, signal, onStep }: CliTaskRun): Promise<CliWorkerResult> {
  assertNoGlobalHooks();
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
    return cliWorkerResult({ backend: "agy", end, model: run.model ?? model, usage: run.usage, stderr: run.stderr, outage, backendFailed: outage !== null || run.blame === "program" });
  });
  return leftover === null ? result : withLeftover(result, leftover);
}
