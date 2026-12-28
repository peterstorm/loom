/**
 * Runs the operator's own `agy` program headless and reads what it printed.
 *
 * Spawns `agy -p` with stream-json output, tells its steps as they arrive, and
 * says once how the run ended ({@link AgyWorkerResult}).
 *
 * Safety: `agy -p` discovers workspace customizations under .agents (and the
 * alternate .agent/_agents/_agent spellings) without a trust prompt (probe
 * recording 035, upstream #1400). `stripWorkspaceAgentHooks` removes
 * untrusted hooks, plugins, MCP config, custom agents, rules, skills,
 * workflows and prompt files from the disposable worktree before launch;
 * `findGlobalAgyHookEntries` lets the caller fail closed on user-global
 * executable or prompt customizations it cannot strip.
 */

import { randomUUID } from "node:crypto";
import { lstatSync, readdirSync, rmSync, writeFileSync, type Stats } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { match } from "ts-pattern";
import { isAgyQuestion } from "../engine/src/core/agy-child-tools";
import type { CliStep } from "../engine/src/core/cli-backend";
import { QUESTION_TOOL } from "../engine/src/core/cli-child-dialect";
import { isRecord, type UnknownRecord } from "../engine/src/core/plain-record";
import { AGY_WORKER_LIST_TOOL, AGY_WORKER_SEARCH_TOOL } from "../engine/src/core/agy-worker-receipt";
import type { WorkerOutcome, WorkerUsage } from "../engine/src/core/worker-result";
import { cliEnvironment, runCliProcess, type CliLimits, type CliLineShows, type CliProcessEnd, type CliStop } from "./cli-process";

/** agy's own limit on a run, which starts before the model answers: none, since `pi/cli-process.ts` ends a run that does nothing. */
export const PRINT_TIMEOUT = "0s";

export const AGY_CUSTOMIZATION_DIRECTORY_NAMES = Object.freeze([
  ".agents",
  ".agent",
  "_agents",
  "_agent",
] as const);

const UNTRUSTED_CUSTOMIZATION_ENTRIES = Object.freeze([
  "hooks.json",
  "plugins",
  "plugins.json",
  "mcp_config.json",
  "agents",
  "agents.json",
  "rules",
  "rules.json",
  "skills",
  "skills.json",
  "workflows",
  "workflows.json",
] as const);

const AGY_SYMLINK_REFUSED_DIRECTORIES = Object.freeze([
  ...AGY_CUSTOMIZATION_DIRECTORY_NAMES,
  ".gemini",
] as const);

export const UNTRUSTED_WORKSPACE_PROMPT_FILES = Object.freeze(["AGENTS.md", "GEMINI.md"] as const);
export const UNTRUSTED_WORKSPACE_CONFIG_FILE = ".gemini/config.json";

export const UNTRUSTED_WORKSPACE_HOOK_ENTRIES = Object.freeze(
  AGY_CUSTOMIZATION_DIRECTORY_NAMES.flatMap((directory) =>
    UNTRUSTED_CUSTOMIZATION_ENTRIES.map((entry) => `${directory}/${entry}`)),
);

const UNTRUSTED_GLOBAL_AGY_DIRECTORY_ENTRIES: ReadonlySet<string> = Object.freeze(new Set([
  ".gemini/config/plugins",
  ".gemini/config/rules",
  ".gemini/config/skills",
  ".gemini/config/agents",
  ".gemini/config/workflows",
  ".agents/skills",
  ".gemini/skills",
  ".gemini/antigravity-cli/skills",
]));

export const UNTRUSTED_GLOBAL_AGY_HOOK_ENTRIES = Object.freeze([
  ".gemini/config/hooks.json",
  ".gemini/config/plugins",
  ".gemini/config/mcp_config.json",
  ".gemini/config/plugins.json",
  ".gemini/config/rules",
  ".gemini/config/rules.json",
  ".gemini/config/skills",
  ".gemini/config/skills.json",
  ".gemini/config/agents",
  ".gemini/config/agents.json",
  ".gemini/config/workflows",
  ".gemini/config/workflows.json",
  ".gemini/AGENTS.md",
  ".gemini/GEMINI.md",
  ".agents/skills",
  ".gemini/skills",
  ".gemini/antigravity-cli/skills",
] as const);

/** One event that shows what the model is doing. */
export type AgyProgress = AgyStep | Readonly<{ kind: "result" }>;

type AgyStep = Readonly<{
  kind: "step";
  stepIndex: number | null;
  stepType: string | null;
  state: string | null;
  toolName: string | null;
  /** What the tool was called with; empty when the step is no tool call. */
  toolParameters: UnknownRecord;
}>;

type AgyFailure = Exclude<WorkerOutcome, "success">;

/** How a run ended, with an `error` exactly when there is no answer. */
export type AgyWorkerResult = AgyWorkerFacts &
  (Readonly<{ outcome: "success"; error: null }> | Readonly<{ outcome: AgyFailure; error: string }>);

type AgyWorkerFacts = Readonly<{
  model: string | null;
  conversationId: string | null;
  response: string | null;
  /** The answer as the schema holds it; null when no schema was given. */
  structuredOutput: unknown;
  usage: WorkerUsage;
  /** The tool of every call `agy` reported, one entry per call. */
  tools: readonly string[];
  /** It ended with a result of its own, whatever that says. */
  reported: boolean;
  /**
   * What failed, as far as the stream shows it: the model never began in time
   * (`silence`), the program could not do this task at all (`program`), or the
   * run itself. Null with an answer.
   */
  blame: "silence" | "program" | "run" | null;
  stderr: string;
}>;

type AgyArguments = Readonly<{
  prompt: string;
  model: string;
  effort: string;
  agent: string;
  settingsPath: string;
  schema: string | null;
}>;

export type AgyWorkerRequest = AgyArguments & Readonly<{
  agyBin: string;
  cwd: string;
  /** What the run gets beside the parent's environment. */
  extraEnv: Readonly<Record<string, string>>;
  limits: CliLimits;
  onProgress: (progress: AgyProgress) => void;
  signal?: AbortSignal;
}>;

const stringOrNull = (value: unknown): string | null => (typeof value === "string" ? value : null);

const numberOrNull = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;

const recordOrNull = (value: unknown): UnknownRecord | null => (isRecord(value) ? value : null);

/** The program's arguments. It is never told to skip permissions: what its settings file does not allow stays refused. */
export const agyWorkerArgs = ({ prompt, model, effort, agent, settingsPath, schema }: AgyArguments): readonly string[] => Object.freeze([
  "-p", prompt,
  "--output-format", "stream-json",
  "--print-timeout", PRINT_TIMEOUT,
  "--model", model,
  "--effort", effort,
  "--agent", agent,
  "--settings", settingsPath,
  ...(schema === null ? [] : ["--json-schema", schema]),
  "--disable-slash-commands",
  "--sandbox",
]);

/** Whether a step shows that the model has begun: `agy` first echoes the prompt, and says nothing while it retries a full server. */
const showsModel = ({ stepType }: AgyStep): boolean => stepType !== "user_input" && stepType !== "error_message";

/** One line of the stream as an event, or null when it is no JSON object. */
function parseEvent(line: string): UnknownRecord | null {
  try {
    const parsed: unknown = JSON.parse(line);
    return recordOrNull(parsed);
  } catch {
    return null;
  }
}

function progressOf(event: UnknownRecord): AgyProgress | null {
  if (event.event === "result") return Object.freeze({ kind: "result" });
  const step = event.event === "step_update" ? recordOrNull(event.step_update) : null;
  if (step === null) return null;
  return Object.freeze({
    kind: "step",
    stepIndex: numberOrNull(step.step_index),
    stepType: stringOrNull(step.step_type),
    state: stringOrNull(step.state),
    toolName: stringOrNull(step.tool_name),
    toolParameters: Object.freeze({ ...recordOrNull(recordOrNull(step.tool_info)?.parameters) }),
  });
}

/** The tool call a progress event begins, in the words of Pi's own tools; null for any other event. */
export function agyStepOf(progress: AgyProgress): CliStep | null {
  if (progress.kind !== "step" || progress.stepType !== "tool" || progress.state !== "ACTIVE" || progress.toolName === null) return null;
  const { toolName, toolParameters } = progress;
  return match(toolName)
    .returnType<CliStep | null>()
    .with("finish", () => null) // It hands over the answer.
    .with("read_file", () => Object.freeze({ name: "read", args: Object.freeze({ path: toolParameters.Path }) }))
    .with("edit_file", () => Object.freeze({ name: "edit", args: Object.freeze({ path: toolParameters.Path }) }))
    .with("write_file", () => Object.freeze({ name: "write", args: Object.freeze({ path: toolParameters.Path }) }))
    .with("run_command", () => Object.freeze({ name: "bash", args: Object.freeze({ command: toolParameters.CommandLine }) }))
    .with(AGY_WORKER_SEARCH_TOOL, () => Object.freeze({ name: "grep", args: Object.freeze({ pattern: toolParameters.pattern, path: toolParameters.path }) }))
    .with(AGY_WORKER_LIST_TOOL, () => Object.freeze({ name: "find", args: Object.freeze({ pattern: toolParameters.glob, path: toolParameters.path }) }))
    .when(isAgyQuestion, () => Object.freeze({ name: QUESTION_TOOL, args: Object.freeze({ questions: toolParameters.questions }) }))
    .otherwise(() => Object.freeze({ name: toolName, args: toolParameters }));
}

/** What the plan paid for; the run costs the operator nothing beside it. */
function usageOf(result: UnknownRecord | null): WorkerUsage {
  const usage = recordOrNull(result?.usage);
  const count = (value: unknown): number => numberOrNull(value) ?? 0;
  return Object.freeze({
    input: count(usage?.input_tokens),
    output: count(usage?.output_tokens),
    cacheRead: count(usage?.cache_read_tokens),
    cacheWrite: 0,
    cost: 0,
    contextTokens: count(usage?.total_tokens),
    turns: count(result?.num_turns),
  });
}

/**
 * Measured on 1.5.32: a success has status SUCCESS and no denied action; headless
 * `agy` calls a denial a success too. An answer that arrived counts, also when
 * the program was stopped or ended badly after it: the receipt still has to prove it.
 */
function outcomeOf({ stopped, spawnError }: CliProcessEnd, result: UnknownRecord | null): WorkerOutcome {
  if (stopped === "aborted") return "aborted";
  if (spawnError !== null) return "failed";
  if (result?.finished_reason === "print_timeout") return "timed-out";
  if (result?.status === "SUCCESS") return Array.isArray(result.denied_actions) && result.denied_actions.length > 0 ? "soft-denied" : "success";
  return stopped === null || stopped === "overflow" ? "failed" : "timed-out";
}

/** What a program that broke off wrote first to stderr: `agy` names the cause there and then prints its usage or a stack. */
const firstLine = (text: string): string => text.trim().split("\n")[0] ?? "";

const STOPPED: Readonly<Record<CliStop, string>> = Object.freeze({
  aborted: "agy worker aborted",
  unanswered: "agy gave no answer in time",
  silent: "agy went quiet and was stopped",
  deadline: "agy ran for too long and was stopped",
  overflow: "agy printed more than Loom keeps and was stopped",
});

/** Why a run gave no answer: what this side did first, then the program's own words, then what is known without them. */
function errorOf({ stopped, spawnError, exitCode, exitSignal, stderr }: CliProcessEnd, result: UnknownRecord | null, outcome: AgyFailure): string {
  if (stopped === "aborted") return STOPPED.aborted;
  if (spawnError !== null) return spawnError;
  if (stopped === "unanswered") return STOPPED.unanswered;
  const said = stringOrNull(result?.error);
  if (said !== null && said !== "") return said;
  if (stopped !== null) return STOPPED[stopped];
  if (result === null) return `agy ended without a result event (exit ${exitCode ?? exitSignal}): ${firstLine(stderr)}`;
  if (outcome === "soft-denied") return "agy soft-denied one or more tool calls";
  if (outcome === "timed-out") return "agy finished with print_timeout";
  if (exitCode !== null && exitCode !== 0) return `agy exited with code ${exitCode}`;
  return `agy returned status ${stringOrNull(result.status) ?? "none"}`;
}

/** `agy` 1.6.1 refuses a model it does not know, or an effort the model lacks, before anything runs. */
const NO_SUCH_MODEL = /^invalid model\b/iu;

function blameOf(end: CliProcessEnd, result: UnknownRecord | null, outcome: WorkerOutcome, began: boolean): AgyWorkerFacts["blame"] {
  if (outcome === "success") return null;
  if (end.stopped === "unanswered") return "silence";
  if (outcome !== "failed") return "run";
  return !began || NO_SUCH_MODEL.test(stringOrNull(result?.error) ?? "") ? "program" : "run";
}

/** The tool of each call the run reported. `agy` tells a call more than once, under one step. */
const toolsOf = (steps: readonly AgyStep[]): readonly string[] =>
  Object.freeze([...new Map(steps.flatMap((step) => step.stepType === "tool" && step.toolName !== null ? [[step.stepIndex ?? step, step.toolName] as const] : [])).values()]);

/** What a finished `agy` process did, read from all it printed. Pure. */
export function agyWorkerResult(end: CliProcessEnd): AgyWorkerResult {
  const events = end.stdout.split("\n").map(parseEvent).filter((event) => event !== null);
  const init = events.find(({ event }) => event === "init");
  const result = recordOrNull(events.findLast(({ event }) => event === "result")?.result);
  const outcome = outcomeOf(end, result);
  const steps = events.map(progressOf).filter((progress) => progress?.kind === "step");
  return Object.freeze({
    ...(outcome === "success" ? { outcome, error: null } : { outcome, error: errorOf(end, result, outcome) }),
    model: stringOrNull(recordOrNull(init?.init)?.model) ?? stringOrNull(result?.model),
    conversationId: stringOrNull(result?.conversation_id) ?? stringOrNull(init?.conversation_id),
    response: stringOrNull(result?.response),
    structuredOutput: result?.structured_output ?? null,
    usage: usageOf(result),
    tools: toolsOf(steps),
    reported: result !== null,
    blame: blameOf(end, result, outcome, steps.some(showsModel)),
    stderr: end.spawnError === null ? end.stderr : [end.stderr, end.spawnError].filter((part) => part !== "").join("\n"),
  });
}

function lstatOrNull(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch (error: unknown) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
    throw error;
  }
}

function customizationDirectoryIsSymlink(root: string, directory: string): boolean {
  return lstatOrNull(resolve(root, directory))?.isSymbolicLink() ?? false;
}

/** Which untrusted workspace customization entries exist under `workspace`. */
export function findWorkspaceHookEntries(workspace: string): readonly string[] {
  const root = resolve(workspace);
  const found = UNTRUSTED_WORKSPACE_HOOK_ENTRIES.filter((entry) => lstatOrNull(resolve(root, entry)) !== null);
  const promptFiles = UNTRUSTED_WORKSPACE_PROMPT_FILES.filter((entry) => lstatOrNull(resolve(root, entry)) !== null);
  const configFile = lstatOrNull(resolve(root, UNTRUSTED_WORKSPACE_CONFIG_FILE)) === null
    ? []
    : [UNTRUSTED_WORKSPACE_CONFIG_FILE];
  const symlinks = AGY_SYMLINK_REFUSED_DIRECTORIES
    .filter((directory) => customizationDirectoryIsSymlink(root, directory))
    .map((directory) => `${directory} (symlinked directory)`);
  return Object.freeze([...symlinks, ...found, ...promptFiles, ...configFile]);
}

function globalEntryPresent(root: string, entry: string): boolean {
  const stat = lstatOrNull(resolve(root, entry));
  if (stat === null) return false;
  if (UNTRUSTED_GLOBAL_AGY_DIRECTORY_ENTRIES.has(entry)) {
    return !stat.isDirectory() || readdirSync(resolve(root, entry)).length > 0;
  }
  return !stat.isFile() || stat.size > 0;
}

/** Which user-global agy executable or prompt customizations must fail closed. */
export function findGlobalAgyHookEntries(home: string): readonly string[] {
  const root = resolve(home);
  const found = UNTRUSTED_GLOBAL_AGY_HOOK_ENTRIES.filter((entry) => globalEntryPresent(root, entry));
  return Object.freeze(found);
}

/** Why `agy` cannot be used beside the operator's own global customizations, or null when there are none. */
export function globalAgyRefusal(env: NodeJS.ProcessEnv): string | null {
  const entries = findGlobalAgyHookEntries(env.HOME === undefined || env.HOME === "" ? homedir() : env.HOME);
  return entries.length === 0 ? null
    : `agy would also run your own global customizations, which this worker cannot vouch for: ${entries.join(", ")}. Remove them to use agy as a subagent backend.`;
}

/** Strip untrusted workspace customizations and prompt files; refuses symlinked customization directories. */
export function stripWorkspaceAgentHooks(workspace: string): readonly string[] {
  const root = resolve(workspace);
  for (const directory of AGY_SYMLINK_REFUSED_DIRECTORIES) {
    if (customizationDirectoryIsSymlink(root, directory)) {
      throw new Error(`refusing to strip a symlinked ${directory} directory: ${join(root, directory)}`);
    }
  }
  const removed: string[] = [];
  const entries: readonly string[] = [
    ...UNTRUSTED_WORKSPACE_HOOK_ENTRIES,
    ...UNTRUSTED_WORKSPACE_PROMPT_FILES,
    UNTRUSTED_WORKSPACE_CONFIG_FILE,
  ];
  for (const entry of entries) {
    const target = resolve(root, entry);
    if (lstatOrNull(target) === null) continue;
    rmSync(target, { recursive: true, force: true });
    removed.push(entry);
  }
  return Object.freeze(removed);
}

/** The longest text `agy` is given: Linux refuses an argument of 128 KiB, and `agy` cuts a message off at about 190 KB without a word. */
const MAX_PROMPT_BYTES = 100_000;

/** `text` as `agy` can take it whole: a long one becomes a file in `directory` it is told to read. */
export function promptArgument(text: string, directory: string): string {
  if (Buffer.byteLength(text) <= MAX_PROMPT_BYTES) return text;
  const path = join(directory, `.loom-task-${randomUUID()}.md`);
  writeFileSync(path, text, { flag: "wx", mode: 0o600 });
  return `Your instructions and your task are in ${path}. Read that file FIRST with read_file, to its end, in parts when it is cut off, and do what it says. If you cannot read it, say so and stop.`;
}

/** What one line of the stream shows: that the model is at work, that the run gave its result, or neither. */
export function agyLineShows(line: string): Readonly<{ shows: CliLineShows; progress: AgyProgress | null }> {
  const event = parseEvent(line);
  const progress = event === null ? null : progressOf(event);
  if (progress === null) return { shows: "nothing", progress };
  if (progress.kind === "result") return { shows: "finished", progress };
  return { shows: showsModel(progress) ? "answering" : "nothing", progress };
}

/** Run `agy` once, telling each progress event as its line arrives. */
export async function runAgyWorker({ agyBin, cwd, extraEnv, limits, onProgress, signal, ...request }: AgyWorkerRequest): Promise<AgyWorkerResult> {
  return agyWorkerResult(await runCliProcess({
    command: agyBin,
    args: agyWorkerArgs(request),
    cwd,
    env: { ...cliEnvironment(process.env), ...extraEnv },
    limits,
    onLine: (line) => {
      const { shows, progress } = agyLineShows(line);
      if (progress !== null) onProgress(progress);
      return shows;
    },
    ...(signal === undefined ? {} : { signal }),
  }));
}
