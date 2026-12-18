/**
 * Headless Antigravity (agy) worker adapter for the Option B Pi-tool proof.
 *
 * Spawns `agy -p` with stream-json output, parses progress as it arrives, and
 * normalizes the terminal result into one WorkerResult shape. The production
 * routing decision (which agent/task uses this backend) still belongs to the
 * Loom engine; this module is only the transport adapter plus its pure parser.
 *
 * Safety: `agy -p` discovers workspace customizations under .agents (and the
 * alternate .agent/_agents/_agent spellings) without a trust prompt (probe
 * recording 035, upstream #1400). `stripWorkspaceAgentHooks` removes
 * untrusted hooks, plugins, MCP config, custom agents, rules, skills,
 * workflows and prompt files from the disposable worktree before launch;
 * `findGlobalAgyHookEntries` lets the tool fail closed on user-global
 * executable or prompt customizations it cannot strip.
 */

import { spawn } from "node:child_process";
import { lstatSync, readdirSync, rmSync, type Stats } from "node:fs";
import { join, resolve } from "node:path";
import { isRecord, type UnknownRecord } from "../engine/src/core/plain-record";
import {
  DEFAULT_AGY_EFFORT,
  DEFAULT_AGY_MODEL,
} from "../engine/src/core/agy-worker-routing";

export { DEFAULT_AGY_EFFORT, DEFAULT_AGY_MODEL } from "../engine/src/core/agy-worker-routing";
export const DEFAULT_AGY_PRINT_TIMEOUT = "60s";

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

export type AgyOutputFormat = "stream-json" | "json";
export type AgyWorkerOutcome = "success" | "soft_denied" | "timeout" | "error";

export type AgyMalformedLine = Readonly<{
  line: number;
  excerpt: string;
  error: string;
}>;

export type AgyUsage = Readonly<{
  inputTokens: number | null;
  outputTokens: number | null;
  thinkingTokens: number | null;
  cacheReadTokens: number | null;
  totalTokens: number | null;
}>;

export type AgySubagentProgress = Readonly<{
  typeName: string | null;
  role: string | null;
  conversationId: string | null;
}>;

export type AgyProgress =
  | Readonly<{
    kind: "init";
    conversationId: string | null;
    model: string | null;
  }>
  | Readonly<{
    kind: "step";
    conversationId: string | null;
    stepIndex: number | null;
    stepType: string | null;
    state: string | null;
    toolName: string | null;
    textDelta: string | null;
    durationSeconds: number | null;
    subagents: readonly AgySubagentProgress[];
  }>
  | Readonly<{
    kind: "result";
    conversationId: string | null;
    status: string | null;
    durationSeconds: number | null;
  }>;

export type AgyWorkerResult = Readonly<{
  backend: "agy";
  protocol: 1;
  outcome: AgyWorkerOutcome;
  ok: boolean;
  status: string | null;
  model: string | null;
  conversationId: string | null;
  response: string | null;
  structuredOutput: unknown;
  usage: AgyUsage | null;
  durationSeconds: number | null;
  numTurns: number | null;
  deniedActions: readonly unknown[] | null;
  error: string | null;
  finishedReason: string | null;
  exitCode: number | null;
  exitSignal: string | null;
  timedOut: boolean;
  stderr: string;
  malformedLines: readonly AgyMalformedLine[];
  progress: readonly AgyProgress[];
}>;

export type AgyRawOutput = Readonly<{
  outputFormat?: AgyOutputFormat;
  stdout?: string;
  stderr?: string;
  exitCode?: number | null;
  exitSignal?: string | null;
  timedOut?: boolean;
  spawnError?: string | null;
}>;

export type AgyWorkerOptions = Readonly<{
  agyBin?: string;
  prompt: string;
  cwd: string;
  model?: string;
  effort?: string;
  agent?: string | null;
  printTimeout?: string;
  timeoutMs?: number;
  outputFormat?: AgyOutputFormat;
  schema?: string | null;
  settingsPath?: string | null;
  skipPermissions?: boolean;
  disableSlashCommands?: boolean;
  sandbox?: boolean;
  extraArgs?: readonly string[];
  extraEnv?: Readonly<Record<string, string>>;
  onProgress?: (progress: AgyProgress) => void;
  signal?: AbortSignal;
}>;

export type AgyArgsOptions = Readonly<{
  prompt: string;
  model?: string;
  effort?: string;
  agent?: string | null;
  printTimeout?: string;
  outputFormat?: AgyOutputFormat;
  schema?: string | null;
  settingsPath?: string | null;
  skipPermissions?: boolean;
  disableSlashCommands?: boolean;
  sandbox?: boolean;
  extraArgs?: readonly string[];
  extraEnv?: Readonly<Record<string, string>>;
}>;

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const stringOrNull = (value: unknown): string | null => (typeof value === "string" ? value : null);

const numberOrNull = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;

const recordOrNull = (value: unknown): UnknownRecord | null => (isRecord(value) ? value : null);

const unknownArrayOrNull = (value: unknown): readonly unknown[] | null =>
  Array.isArray(value) ? Object.freeze(value.map((item: unknown) => item)) : null;

const unknownElements = (value: unknown): readonly unknown[] =>
  Array.isArray(value) ? Object.freeze(value.map((item: unknown) => item)) : Object.freeze([]);

/** Parse an agy duration string such as "45s", "1m", "2m", or "0s" into ms. */
export function parseDurationMs(duration: unknown): number | null {
  if (typeof duration !== "string") return null;
  const match = /^(\d+(?:\.\d+)?)(ms|s|m|h)$/.exec(duration.trim());
  if (match === null) return null;
  const value = Number(match[1]);
  if (!Number.isFinite(value) || value < 0) return null;
  const unit = match[2];
  const multiplier = unit === "ms" ? 1 : unit === "s" ? 1000 : unit === "m" ? 60_000 : 3_600_000;
  return Math.round(value * multiplier);
}

/** Outer process deadline; leaves room for agy to report its own timeout. */
export function defaultTimeoutMs(printTimeout: string): number {
  const parsed = parseDurationMs(printTimeout);
  if (parsed === null) return 150_000;
  return parsed === 0 ? 600_000 : parsed + 15_000;
}

/** Arguments for the headless worker. Exported so tests can pin the shape. */
export function buildAgyArgs(options: AgyArgsOptions): readonly string[] {
  const {
    prompt,
    model = DEFAULT_AGY_MODEL,
    effort = DEFAULT_AGY_EFFORT,
    agent = null,
    printTimeout = DEFAULT_AGY_PRINT_TIMEOUT,
    outputFormat = "stream-json",
    schema = null,
    settingsPath = null,
    skipPermissions = true,
    disableSlashCommands = true,
    sandbox = false,
    extraArgs = [],
  } = options;
  const args: string[] = [
    "-p",
    prompt,
    "--output-format",
    outputFormat,
    "--print-timeout",
    printTimeout,
    "--model",
    model,
    "--effort",
    effort,
  ];
  if (agent !== null && agent.length > 0) args.push("--agent", agent);
  if (settingsPath !== null && settingsPath.length > 0) args.push("--settings", settingsPath);
  if (schema !== null && schema.length > 0) args.push("--json-schema", schema);
  if (skipPermissions) args.push("--dangerously-skip-permissions");
  if (disableSlashCommands) args.push("--disable-slash-commands");
  if (sandbox) args.push("--sandbox");
  args.push(...extraArgs);
  return Object.freeze(args);
}

/** Parse one stream-json line into an event object, or null when malformed. */
export function parseStreamEventLine(line: string): UnknownRecord | null {
  const trimmed = line.trim();
  if (trimmed.length === 0) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return recordOrNull(parsed);
  } catch {
    return null;
  }
}

/** Parse a whole stream-json stdout, tracking malformed lines by line number. */
export function parseAgyStream(stdout: string): Readonly<{
  events: readonly UnknownRecord[];
  malformed: readonly AgyMalformedLine[];
}> {
  const events: UnknownRecord[] = [];
  const malformed: AgyMalformedLine[] = [];
  const lines = stdout.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const trimmed = lines[index]?.trim() ?? "";
    if (trimmed.length === 0) continue;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      const record = recordOrNull(parsed);
      if (record !== null) events.push(record);
      else malformed.push(Object.freeze({
        line: index + 1,
        excerpt: trimmed.slice(0, 120),
        error: "not a JSON object",
      }));
    } catch (error: unknown) {
      malformed.push(Object.freeze({
        line: index + 1,
        excerpt: trimmed.slice(0, 120),
        error: errorText(error),
      }));
    }
  }
  return Object.freeze({ events: Object.freeze(events), malformed: Object.freeze(malformed) });
}

function summarizeInitEvent(event: UnknownRecord): AgyProgress {
  const init = recordOrNull(event.init);
  return Object.freeze({
    kind: "init",
    conversationId: stringOrNull(event.conversation_id),
    model: init === null ? null : stringOrNull(init.model),
  });
}

function summarizeSubagent(rawSubagent: unknown): AgySubagentProgress | null {
  const subagent = recordOrNull(rawSubagent);
  if (subagent === null) return null;
  return Object.freeze({
    typeName: stringOrNull(subagent.type_name),
    role: stringOrNull(subagent.role),
    conversationId: stringOrNull(subagent.conversation_id),
  });
}

function summarizeStepEvent(event: UnknownRecord): AgyProgress | null {
  const step = recordOrNull(event.step_update);
  if (step === null) return null;
  const subagentInfo = recordOrNull(step.subagent_info);
  const subagents = unknownElements(subagentInfo?.subagents)
    .map(summarizeSubagent)
    .filter((entry): entry is AgySubagentProgress => entry !== null);
  return Object.freeze({
    kind: "step",
    conversationId: stringOrNull(step.conversation_id),
    stepIndex: numberOrNull(step.step_index),
    stepType: stringOrNull(step.step_type),
    state: stringOrNull(step.state),
    toolName: stringOrNull(step.tool_name),
    textDelta: stringOrNull(step.text_delta),
    durationSeconds: numberOrNull(step.duration_seconds),
    subagents: Object.freeze(subagents),
  });
}

function summarizeResultEvent(event: UnknownRecord): AgyProgress {
  const result = recordOrNull(event.result);
  return Object.freeze({
    kind: "result",
    conversationId: result === null ? null : stringOrNull(result.conversation_id),
    status: result === null ? null : stringOrNull(result.status),
    durationSeconds: result === null ? null : numberOrNull(result.duration_seconds),
  });
}

/** Compact progress notification for one stream event. */
export function summarizeStreamEvent(rawEvent: unknown): AgyProgress | null {
  const event = recordOrNull(rawEvent);
  if (event === null) return null;
  const eventName = stringOrNull(event.event);
  if (eventName === "init") return summarizeInitEvent(event);
  if (eventName === "step_update") return summarizeStepEvent(event);
  if (eventName === "result") return summarizeResultEvent(event);
  return null;
}

/** Normalize agy token usage (snake_case) into the spike's common shape. */
export function normalizeUsage(rawUsage: unknown): AgyUsage | null {
  const usage = recordOrNull(rawUsage);
  if (usage === null) return null;
  return Object.freeze({
    inputTokens: numberOrNull(usage.input_tokens),
    outputTokens: numberOrNull(usage.output_tokens),
    thinkingTokens: numberOrNull(usage.thinking_tokens),
    cacheReadTokens: numberOrNull(usage.cache_read_tokens),
    totalTokens: numberOrNull(usage.total_tokens),
  });
}

type ParsedAgyRaw = Readonly<{
  rawResult: UnknownRecord | null;
  rawEvents: readonly UnknownRecord[];
  malformedLines: readonly AgyMalformedLine[];
  initConversationId: string | null;
  initModel: string | null;
  parseError: string | null;
}>;

const emptyParsedAgyRaw = (parseError: string): ParsedAgyRaw => Object.freeze({
  rawResult: null,
  rawEvents: Object.freeze([]),
  malformedLines: Object.freeze([]),
  initConversationId: null,
  initModel: null,
  parseError,
});

function parseStreamJsonOutput(stdout: string): ParsedAgyRaw {
  const parsed = parseAgyStream(stdout);
  const initEvent = parsed.events.find((event) => event.event === "init");
  const initConnection = initEvent === undefined ? null : stringOrNull(initEvent.conversation_id);
  const initRecord = initEvent === undefined ? null : recordOrNull(initEvent.init);
  const initModel = initRecord === null ? null : stringOrNull(initRecord.model);
  let lastResultEvent: UnknownRecord | undefined;
  for (const event of parsed.events) {
    if (event.event === "result") lastResultEvent = event;
  }
  const rawResult = lastResultEvent === undefined ? null : recordOrNull(lastResultEvent.result);
  const parseError = rawResult === null
    ? `no result event in stream-json output (${parsed.events.length} event(s), ${parsed.malformed.length} malformed line(s))`
    : null;
  return Object.freeze({
    rawResult,
    rawEvents: parsed.events,
    malformedLines: parsed.malformed,
    initConversationId: initConnection,
    initModel,
    parseError,
  });
}

function parseJsonOutput(stdout: string): ParsedAgyRaw {
  const trimmed = stdout.trim();
  if (trimmed.length === 0) return emptyParsedAgyRaw("empty stdout");
  try {
    const parsed: unknown = JSON.parse(trimmed);
    const rawResult = recordOrNull(parsed);
    if (rawResult === null) return emptyParsedAgyRaw("JSON stdout is not an object");
    return Object.freeze({
      rawResult,
      rawEvents: Object.freeze([]),
      malformedLines: Object.freeze([]),
      initConversationId: null,
      initModel: null,
      parseError: null,
    });
  } catch (error: unknown) {
    return emptyParsedAgyRaw(`invalid JSON stdout: ${errorText(error)}`);
  }
}

function parseAgyOutput(outputFormat: AgyOutputFormat, stdout: string): ParsedAgyRaw {
  if (outputFormat === "stream-json") return parseStreamJsonOutput(stdout);
  if (outputFormat === "json") return parseJsonOutput(stdout);
  return emptyParsedAgyRaw(`unsupported output format: ${String(outputFormat)}`);
}

type AgyResultFields = Readonly<{
  status: string | null;
  finishedReason: string | null;
  response: string | null;
  structuredOutput: unknown;
  rawError: string | null;
  deniedActions: readonly unknown[] | null;
}>;

function resultFields(rawResult: UnknownRecord | null): AgyResultFields {
  if (rawResult === null) {
    return Object.freeze({
      status: null,
      finishedReason: null,
      response: null,
      structuredOutput: null,
      rawError: null,
      deniedActions: null,
    });
  }
  return Object.freeze({
    status: stringOrNull(rawResult.status),
    finishedReason: stringOrNull(rawResult.finished_reason),
    response: stringOrNull(rawResult.response),
    structuredOutput: Object.hasOwn(rawResult, "structured_output") ? rawResult.structured_output : null,
    rawError: stringOrNull(rawResult.error),
    deniedActions: unknownArrayOrNull(rawResult.denied_actions),
  });
}

function resolveAgyError(
  rawError: string | null,
  spawnError: string | null,
  timedOut: boolean,
  parseError: string | null,
): string | null {
  let error = rawError;
  if (spawnError !== null && spawnError.length > 0) error = spawnError;
  else if (timedOut && (error === null || error.length === 0)) error = "agy worker exceeded outer timeout";
  else if (parseError !== null && (error === null || error.length === 0)) error = parseError;
  return error;
}

type AgyOutcomeInputs = Readonly<{
  spawnError: string | null;
  timedOut: boolean;
  rawResultPresent: boolean;
  finishedReason: string | null;
  status: string | null;
  deniedActions: readonly unknown[] | null;
  exitCode: number | null;
}>;

function classifyAgyOutcome(inputs: AgyOutcomeInputs): Readonly<{ outcome: AgyWorkerOutcome; ok: boolean }> {
  if (inputs.spawnError !== null && inputs.spawnError.length > 0) return Object.freeze({ outcome: "error", ok: false });
  if (inputs.timedOut) return Object.freeze({ outcome: "timeout", ok: false });
  if (!inputs.rawResultPresent) return Object.freeze({ outcome: "error", ok: false });
  if (inputs.finishedReason === "print_timeout") return Object.freeze({ outcome: "timeout", ok: false });
  if (inputs.status === "SUCCESS") {
    if (inputs.deniedActions !== null && inputs.deniedActions.length > 0) {
      return Object.freeze({ outcome: "soft_denied", ok: false });
    }
    if (inputs.exitCode !== 0) return Object.freeze({ outcome: "error", ok: false });
    return Object.freeze({ outcome: "success", ok: true });
  }
  return Object.freeze({ outcome: "error", ok: false });
}

function normalizeAgyError(
  rawError: string | null,
  outcome: AgyWorkerOutcome,
  status: string | null,
  exitCode: number | null,
  timedOut: boolean,
): string | null {
  if (outcome === "success") return null;
  if (rawError !== null && rawError.length > 0) return rawError;
  if (outcome === "soft_denied") return "agy soft-denied one or more tool calls";
  if (outcome === "timeout") return timedOut ? "agy worker exceeded outer timeout" : "agy finished with print_timeout";
  if (exitCode !== null && exitCode !== 0) return `agy exited with code ${exitCode}`;
  return status === null ? "agy output carried no result status" : `agy returned status ${status}`;
}

function progressFromEvents(events: readonly UnknownRecord[]): readonly AgyProgress[] {
  const progress: AgyProgress[] = [];
  for (const event of events) {
    const summary = summarizeStreamEvent(event);
    if (summary !== null) progress.push(summary);
  }
  return Object.freeze(progress);
}

/**
 * Turn raw agy output/exit state into the normalized WorkerResult. Pure.
 * Contract measured on 1.5.32:
 *  - success: status SUCCESS, exit 0, no denied_actions
 *  - soft_denied: status SUCCESS + denied_actions (headless cannot prompt)
 *  - timeout: outer deadline or finished_reason print_timeout
 *  - error: spawn failure, unparseable output, or any other non-success
 */
export function normalizeAgyOutput(input: AgyRawOutput): AgyWorkerResult {
  const {
    outputFormat = "stream-json",
    stdout = "",
    stderr = "",
    exitCode = null,
    exitSignal = null,
    timedOut = false,
    spawnError = null,
  } = input;
  const parsed = parseAgyOutput(outputFormat, stdout);
  const rawResult = parsed.rawResult;
  const fields = resultFields(rawResult);
  const resolvedError = resolveAgyError(fields.rawError, spawnError, timedOut, parsed.parseError);
  const classified = classifyAgyOutcome({
    spawnError,
    timedOut,
    rawResultPresent: rawResult !== null,
    finishedReason: fields.finishedReason,
    status: fields.status,
    deniedActions: fields.deniedActions,
    exitCode,
  });
  const error = normalizeAgyError(resolvedError, classified.outcome, fields.status, exitCode, timedOut);
  return Object.freeze({
    backend: "agy",
    protocol: 1,
    outcome: classified.outcome,
    ok: classified.ok,
    status: fields.status,
    model: parsed.initModel ?? (rawResult === null ? null : stringOrNull(rawResult.model)),
    conversationId:
      (rawResult === null ? null : stringOrNull(rawResult.conversation_id)) ?? parsed.initConversationId,
    response: fields.response,
    structuredOutput: fields.structuredOutput,
    usage: rawResult === null ? null : normalizeUsage(rawResult.usage),
    durationSeconds: rawResult === null ? null : numberOrNull(rawResult.duration_seconds),
    numTurns: rawResult === null ? null : numberOrNull(rawResult.num_turns),
    deniedActions: fields.deniedActions,
    error,
    finishedReason: fields.finishedReason,
    exitCode,
    exitSignal,
    timedOut,
    stderr,
    malformedLines: parsed.malformedLines,
    progress: progressFromEvents(parsed.rawEvents),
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

type ResolvedAgyWorkerOptions = Readonly<{
  agyBin: string;
  prompt: string;
  cwd: string;
  model: string;
  effort: string;
  agent: string | null;
  printTimeout: string;
  timeoutMs: number;
  outputFormat: AgyOutputFormat;
  schema: string | null;
  settingsPath: string | null;
  skipPermissions: boolean;
  disableSlashCommands: boolean;
  sandbox: boolean;
  extraArgs: readonly string[];
  extraEnv: Readonly<Record<string, string>>;
  onProgress: (progress: AgyProgress) => void;
  signal?: AbortSignal;
}>;

function resolveWorkerOptions(options: AgyWorkerOptions): ResolvedAgyWorkerOptions {
  if (typeof options.prompt !== "string" || options.prompt.trim().length === 0) {
    throw new Error("runAgyWorker requires a non-empty prompt");
  }
  if (typeof options.cwd !== "string" || options.cwd.length === 0) {
    throw new Error("runAgyWorker requires a cwd");
  }
  const printTimeout = options.printTimeout ?? DEFAULT_AGY_PRINT_TIMEOUT;
  const timeoutMs = typeof options.timeoutMs === "number" && options.timeoutMs > 0
    ? options.timeoutMs
    : defaultTimeoutMs(printTimeout);
  return Object.freeze({
    agyBin: options.agyBin ?? (process.env.AGY_BIN || "agy"),
    prompt: options.prompt,
    cwd: options.cwd,
    model: options.model ?? DEFAULT_AGY_MODEL,
    effort: options.effort ?? DEFAULT_AGY_EFFORT,
    agent: options.agent ?? null,
    printTimeout,
    timeoutMs,
    outputFormat: options.outputFormat ?? "stream-json",
    schema: options.schema ?? null,
    settingsPath: options.settingsPath ?? null,
    skipPermissions: options.skipPermissions ?? true,
    disableSlashCommands: options.disableSlashCommands ?? true,
    sandbox: options.sandbox ?? false,
    extraArgs: options.extraArgs ?? Object.freeze([]),
    extraEnv: options.extraEnv ?? Object.freeze({}),
    onProgress: options.onProgress ?? (() => {}),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
}

type AgyChildRun = {
  child: ReturnType<typeof spawn>;
  signal: AbortSignal | undefined;
  abortListener: (() => void) | undefined;
  stdout: string;
  stderr: string;
  buffer: string;
  timedOut: boolean;
  aborted: boolean;
  settled: boolean;
  timer: ReturnType<typeof setTimeout> | undefined;
  killTimer: ReturnType<typeof setTimeout> | undefined;
  resolve: (result: AgyWorkerResult) => void;
};

const signalOrSkip = (run: AgyChildRun, signal: NodeJS.Signals): void => {
  try {
    const pid = run.child.pid;
    if (pid !== undefined && process.platform !== "win32") {
      process.kill(-pid, signal);
      return;
    }
    run.child.kill(signal);
  } catch {
    try {
      run.child.kill(signal);
    } catch {
      /* process already gone */
    }
  }
};

function terminateRun(run: AgyChildRun): void {
  if (run.settled) return;
  if (run.killTimer !== undefined) clearTimeout(run.killTimer);
  signalOrSkip(run, "SIGTERM");
  run.killTimer = setTimeout(() => signalOrSkip(run, "SIGKILL"), 2_000);
  run.killTimer.unref?.();
}

function finishRun(run: AgyChildRun, result: AgyWorkerResult): void {
  if (run.settled) return;
  run.settled = true;
  if (run.timer !== undefined) clearTimeout(run.timer);
  if (run.killTimer !== undefined) clearTimeout(run.killTimer);
  if (run.signal !== undefined && run.abortListener !== undefined) {
    run.signal.removeEventListener("abort", run.abortListener);
  }
  run.resolve(result);
}

function emitProgressLine(line: string, onProgress: (progress: AgyProgress) => void): void {
  const event = parseStreamEventLine(line);
  if (event === null) return;
  const summary = summarizeStreamEvent(event);
  if (summary === null) return;
  try {
    onProgress(summary);
  } catch {
    /* progress is advisory; never break the worker */
  }
}

function wireChildOutput(run: AgyChildRun, onProgress: (progress: AgyProgress) => void): void {
  run.child.stdout?.setEncoding("utf8");
  run.child.stdout?.on("data", (chunk: string) => {
    run.stdout += chunk;
    run.buffer += chunk;
    let newlineIndex = run.buffer.indexOf("\n");
    while (newlineIndex >= 0) {
      const line = run.buffer.slice(0, newlineIndex);
      run.buffer = run.buffer.slice(newlineIndex + 1);
      emitProgressLine(line, onProgress);
      newlineIndex = run.buffer.indexOf("\n");
    }
  });
  run.child.stderr?.setEncoding("utf8");
  run.child.stderr?.on("data", (chunk: string) => {
    run.stderr += chunk;
  });
}

function wireChildExit(run: AgyChildRun, outputFormat: AgyOutputFormat): void {
  run.child.on("error", (error: Error) => {
    finishRun(run, normalizeAgyOutput({
      outputFormat,
      stdout: run.stdout,
      stderr: run.stderr.length > 0 ? `${run.stderr}\n${errorText(error)}` : errorText(error),
      exitCode: null,
      timedOut: run.timedOut,
      spawnError: run.aborted ? "agy worker aborted" : errorText(error),
    }));
  });
  run.child.on("close", (code: number | null, closeSignal: NodeJS.Signals | null) => {
    finishRun(run, normalizeAgyOutput({
      outputFormat,
      stdout: run.stdout,
      stderr: run.stderr,
      exitCode: code,
      exitSignal: closeSignal,
      timedOut: run.timedOut,
      spawnError: run.aborted ? "agy worker aborted" : null,
    }));
  });
}

function spawnAgyWorker(resolved: ResolvedAgyWorkerOptions, args: readonly string[]): Promise<AgyWorkerResult> {
  return new Promise((resolvePromise) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(resolved.agyBin, args, {
        cwd: resolved.cwd,
        env: { ...process.env, ...resolved.extraEnv },
        stdio: ["ignore", "pipe", "pipe"],
        detached: process.platform !== "win32",
      });
    } catch (error: unknown) {
      resolvePromise(normalizeAgyOutput({
        outputFormat: resolved.outputFormat,
        stdout: "",
        stderr: "",
        exitCode: null,
        spawnError: errorText(error),
      }));
      return;
    }
    const run: AgyChildRun = {
      child,
      signal: resolved.signal,
      abortListener: undefined,
      stdout: "",
      stderr: "",
      buffer: "",
      timedOut: false,
      aborted: false,
      settled: false,
      timer: undefined,
      killTimer: undefined,
      resolve: resolvePromise,
    };
    const abortListener = (): void => {
      if (run.settled) return;
      run.aborted = true;
      terminateRun(run);
    };
    run.abortListener = abortListener;
    if (resolved.signal !== undefined) resolved.signal.addEventListener("abort", abortListener, { once: true });
    run.timer = setTimeout(() => {
      run.timedOut = true;
      terminateRun(run);
    }, resolved.timeoutMs);
    wireChildOutput(run, resolved.onProgress);
    wireChildExit(run, resolved.outputFormat);
    if (resolved.signal?.aborted === true) abortListener();
  });
}

/**
 * Spawn an agy worker and resolve one normalized WorkerResult. Progress events
 * are delivered to `onProgress` as each complete stream-json line arrives.
 */
export function runAgyWorker(options: AgyWorkerOptions): Promise<AgyWorkerResult> {
  const resolved = resolveWorkerOptions(options);
  if (resolved.signal?.aborted === true) {
    return Promise.resolve(normalizeAgyOutput({
      outputFormat: resolved.outputFormat,
      stdout: "",
      stderr: "",
      exitCode: null,
      spawnError: "agy worker aborted",
    }));
  }
  const args = buildAgyArgs({
    prompt: resolved.prompt,
    model: resolved.model,
    effort: resolved.effort,
    agent: resolved.agent,
    printTimeout: resolved.printTimeout,
    outputFormat: resolved.outputFormat,
    schema: resolved.schema,
    settingsPath: resolved.settingsPath,
    skipPermissions: resolved.skipPermissions,
    disableSlashCommands: resolved.disableSlashCommands,
    sandbox: resolved.sandbox,
    extraArgs: resolved.extraArgs,
  });
  return spawnAgyWorker(resolved, args);
}
