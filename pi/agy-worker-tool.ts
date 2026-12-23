/**
 * Loom-owned Pi tool for a headless Antigravity (agy) worker spawn.
 *
 * One tool, one single-mode Loom agent spawn, one normalized result envelope
 * compatible with `subagent` settlement. Spawn admission, lifecycle claims and
 * settlement live in the Pi extension; this module only loads the rendered
 * agent definition, runs the agy worker, and maps its result into the harness's
 * `details.results` shape.
 *
 * Evidence boundary: the synthesized assistant message carries only the agy
 * final answer, never tool-call evidence. Agents whose settlement needs Pi
 * transcript write/test evidence are refused. The worker launches inside an
 * isolated worktree under its trusted read-only agy plugin agent, whose
 * declared tools allowlist removes writes, commands, network, MCP and
 * subagents (plus `finish` for structured-output spawns); a per-session
 * settings file adds permission denies, and no skip-permissions flag is
 * passed. The plugin hook adds a read-only tool gate and records a
 * parent-verified receipt; a successful result without a valid receipt fails
 * closed. File tools require absolute paths while the sandbox is active, so
 * the prompt states the worktree path.
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseFrontmatter, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import { piAgentDefinitionPath } from "../engine/src/core/pi-agent-directory";
import { resolveAgentPolicy, type LoomAgentName } from "../engine/src/core/model-profiles";
import {
  resolveAgyWorkerRoute,
  type AgyWorkerRoute,
} from "../engine/src/core/agy-worker-routing";
import {
  agyWorkerResultOf,
  type WorkerOutcome,
  type WorkerUsage,
} from "../engine/src/core/worker-result";
import {
  DEFAULT_AGY_PRINT_TIMEOUT,
  findGlobalAgyHookEntries,
  runAgyWorker,
  type AgyProgress,
  type AgyWorkerResult,
} from "./agy-worker";
import { agyWorkerBriefText, deliverAgyWorkerBrief, type AgyWorkerBrief } from "./agy-worker-brief";
import {
  AGY_WORKER_AGENT_NAME,
  installReadOnlyAgyWorkerBoundary,
} from "./agy-worker-boundary";
import { runAgyWorkerWithReceipt } from "./agy-worker-receipt";
import { withAgyWorkerWorkspace } from "./agy-workspace";

export const LOOM_AGY_WORKER_TOOL = "loom_agy_worker";

export const AgyWorkerParamsSchema = Type.Object({
  agent: Type.String({ minLength: 1, description: "Name of the Loom agent to invoke (single mode)" }),
  task: Type.String({ minLength: 1, description: "Task to delegate to the headless agy worker" }),
  cwd: Type.Optional(Type.String({
    description: "Working directory for the agy worker process, relative to the Pi session cwd or absolute",
  })),
  model: Type.Optional(Type.String({
    description: "agy model id (default: gemini-4-hydrogen-low)",
  })),
  effort: Type.Optional(Type.String({
    description: "agy effort level: none, low, medium, high, xhigh, max (default: low)",
  })),
  schema: Type.Optional(Type.String({
    description: "JSON schema text or file path passed to agy --json-schema; an issued request uses its role's own schema instead",
  })),
  printTimeout: Type.Optional(Type.String({
    description: "agy --print-timeout duration, e.g. 60s (default: 60s)",
  })),
});

export type AgyWorkerParams = Static<typeof AgyWorkerParamsSchema>;

export type AgyWorkerMessage = Readonly<{
  role: "assistant";
  content: readonly Readonly<{ type: "text"; text: string }>[];
}>;

export type AgyWorkerSingleResult = Readonly<{
  agent: string;
  agentSource: "user";
  backend: "agy";
  evidence: "agy-result";
  outcome: WorkerOutcome;
  task: string;
  exitCode: number;
  messages: readonly AgyWorkerMessage[];
  stderr: string;
  usage: WorkerUsage;
  model?: string;
  stopReason: string;
  errorMessage?: string;
}>;

export type AgyWorkerDetails = Readonly<{
  mode: "single";
  agentScope: "user";
  projectAgentsDir: null;
  results: readonly AgyWorkerSingleResult[];
}>;

export type AgyAgentPolicy =
  | Readonly<{ ok: true; agent: LoomAgentName }>
  | Readonly<{ ok: false; refusal: string }>;

const assertNever = (value: never): never => {
  throw new Error(`unreachable agy worker value: ${JSON.stringify(value)}`);
};

const agentPolicyRefusal = (refusal: string): AgyAgentPolicy =>
  Object.freeze({ ok: false as const, refusal });

export function resolveAgyWorkerAgent(agent: string): AgyAgentPolicy {
  const resolved = resolveAgentPolicy(agent);
  if (!resolved.ok) {
    return agentPolicyRefusal(
      `loom_agy_worker refuses unknown agent '${agent}': ${resolved.error.message}. Use a Loom read-only or decompose agent.`,
    );
  }
  const canonical = resolved.value.agent;
  const kind = resolved.value.kind;
  switch (kind.kind) {
    case "impl":
      return agentPolicyRefusal(
        `loom_agy_worker refuses implementation agent '${canonical}': agy has no Pi-transcript write/test evidence yet; use subagent.`,
      );
    case "phase":
      return kind.phase === "decompose"
        ? Object.freeze({ ok: true as const, agent: canonical })
        : agentPolicyRefusal(
            `loom_agy_worker refuses phase agent '${canonical}' (${kind.phase}): phase artifact writes need Pi transcript write evidence; use subagent.`,
          );
    case "reviewer":
    case "review-verifier":
    case "spec-check":
    case "security-verdict":
      return Object.freeze({ ok: true as const, agent: canonical });
    case "arch-panel":
    case "utility":
      return agentPolicyRefusal(
        `loom_agy_worker refuses ${kind.kind} agent '${canonical}': only Loom read-only and decompose agents are enabled for agy workers; use subagent.`,
      );
    default:
      return assertNever(kind);
  }
}

export function describeAgyProgress(progress: AgyProgress): string {
  switch (progress.kind) {
    case "init": {
      const model = progress.model === null ? "" : ` on ${progress.model}`;
      const conversation = progress.conversationId === null ? "" : ` (${progress.conversationId})`;
      return `agy worker started${model}${conversation}`;
    }
    case "step": {
      const parts = ["agy step"];
      if (progress.stepType !== null) parts.push(progress.stepType);
      if (progress.state !== null) parts.push(progress.state);
      if (progress.toolName !== null) parts.push(`tool=${progress.toolName}`);
      if (progress.textDelta !== null) {
        const excerpt = progress.textDelta.length > 120 ? `${progress.textDelta.slice(0, 120)}…` : progress.textDelta;
        parts.push(excerpt);
      }
      return parts.join(" ");
    }
    case "result":
      return `agy result${progress.status === null ? "" : `: ${progress.status}`}`;
    default:
      return assertNever(progress);
  }
}

/** The worker's answer: what agy held to the schema where there was one, never the prose beside it, else its response. */
export function agyWorkerResponseText(result: AgyWorkerResult): string {
  if (result.structuredOutput !== null && result.structuredOutput !== undefined) {
    return JSON.stringify(result.structuredOutput) ?? "(no output)";
  }
  return result.response !== null && result.response.length > 0 ? result.response : "(no output)";
}

function agyWorkerFailureReason(result: AgyWorkerResult): string {
  if (result.error !== null && result.error.length > 0) return result.error;
  if (result.finishedReason !== null) return `finished: ${result.finishedReason}`;
  return result.outcome === "soft_denied" ? "agy soft-denied one or more tool calls" : result.status ?? "unknown error";
}

export function agyWorkerFailureText(result: AgyWorkerResult): string {
  const denied = result.deniedActions === null || result.deniedActions.length === 0
    ? ""
    : ` (${result.deniedActions.length} denied action(s))`;
  return `agy worker failed (${result.outcome}): ${agyWorkerFailureReason(result)}${denied}`;
}

export function agyWorkerAgentPolicyRefusal(agent: string): string | null {
  const policy = resolveAgyWorkerAgent(agent);
  return policy.ok ? null : policy.refusal;
}

/** The tool-call guard's pure policy read over untrusted spawn input. */
export function agyWorkerPolicyRefusalForInput(input: unknown): string | null {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return null;
  const tasks: unknown = Reflect.get(input, "tasks");
  const chain: unknown = Reflect.get(input, "chain");
  if ((Array.isArray(tasks) && tasks.length > 0) || (Array.isArray(chain) && chain.length > 0)) {
    return "loom_agy_worker accepts only a single {agent, task} spawn; use subagent for parallel or chain batches.";
  }
  const agent: unknown = Reflect.get(input, "agent");
  return typeof agent === "string" ? agyWorkerAgentPolicyRefusal(agent) : null;
}

const MUTATING_PI_TOOLS: ReadonlySet<string> = Object.freeze(new Set(["write", "edit", "multi_edit", "multiedit", "notebookedit"]));

const READ_ONLY_AGY_DENY_RULES = Object.freeze([
  "write_file(*)",
  "edit_file(*)",
  "command(*)",
  "unsandboxed(*)",
  "read_url(*)",
  "execute_url(*)",
  "download_url(*)",
  "mcp(*)",
] as const);

export type AgyWorkerSettings = Readonly<{
  permissions: Readonly<{ deny: readonly string[] }>;
  agentMode: "";
  toolPermission: "request-review";
  allowNonWorkspaceAccess: false;
}>;

export function readOnlyAgyWorkerSettings(): AgyWorkerSettings {
  const settings: AgyWorkerSettings = Object.freeze({
    permissions: Object.freeze({ deny: READ_ONLY_AGY_DENY_RULES }),
    agentMode: "",
    toolPermission: "request-review",
    allowNonWorkspaceAccess: false,
  });
  return Object.freeze(settings);
}

export type AgyWorkerAgentDefinition = Readonly<{
  systemPrompt: string;
  tools: readonly string[];
}>;

function parseDeclaredTools(raw: unknown): readonly string[] {
  let candidates: readonly unknown[];
  if (Array.isArray(raw)) candidates = raw;
  else if (typeof raw === "string") candidates = raw.split(",");
  else candidates = [];
  const tools: string[] = [];
  for (const candidate of candidates) {
    if (typeof candidate !== "string") continue;
    const trimmed = candidate.trim();
    if (trimmed.length > 0) tools.push(trimmed);
  }
  return Object.freeze(tools);
}

export function loadAgyWorkerAgentDefinition(agentDirectory: string, agent: string): AgyWorkerAgentDefinition {
  const raw = readFileSync(piAgentDefinitionPath(agentDirectory, agent), "utf8");
  const parsed = parseFrontmatter<{ tools?: unknown }>(raw);
  return Object.freeze({
    systemPrompt: parsed.body.trim(),
    tools: parseDeclaredTools(parsed.frontmatter.tools),
  });
}

export function loadAgyWorkerAgentPrompt(agentDirectory: string, agent: string): string {
  return loadAgyWorkerAgentDefinition(agentDirectory, agent).systemPrompt;
}

function loadReadOnlyAgyWorkerDefinition(agentDirectory: string, agent: string): AgyWorkerAgentDefinition {
  const definition = loadAgyWorkerAgentDefinition(agentDirectory, agent);
  const mutating = definition.tools.filter((tool) => MUTATING_PI_TOOLS.has(tool.toLowerCase()));
  if (mutating.length > 0) {
    throw new Error(
      `loom_agy_worker refuses agent '${agent}': its definition declares mutating tools (${mutating.join(", ")}); use subagent.`,
    );
  }
  return definition;
}

export function buildAgyWorkerPrompt(
  systemPrompt: string,
  task: string,
  tools: readonly string[],
  workspaceDir: string,
  brief: AgyWorkerBrief | null,
): string {
  const trimmed = systemPrompt.trim();
  const body = trimmed.length === 0 ? task : `${trimmed}\n\nTask: ${task}`;
  const declared = tools.length === 0 ? "none declared" : tools.join(", ");
  return `Read-only agy worker in an isolated disposable worktree at ${workspaceDir}. The Loom agent declares tools: ${declared}. ` +
    "File writes, shell commands, network access, MCP tools, and subagents are not declared for this worker; do not attempt them. " +
    `Use absolute paths under ${workspaceDir} for file tools; relative paths are rejected while the sandbox is active. ` +
    `If a tool is denied, continue without it.\n\n${brief === null ? "" : `${agyWorkerBriefText(brief)}\n`}${body}`;
}

function agyWorkerStopReason(result: AgyWorkerResult, signal: AbortSignal | undefined): string {
  if (result.ok) return "stop";
  if (signal?.aborted === true || result.error === "agy worker aborted") return "aborted";
  return "error";
}

function agyWorkerUsage(result: AgyWorkerResult): WorkerUsage {
  return Object.freeze({
    input: result.usage?.inputTokens ?? 0,
    output: result.usage?.outputTokens ?? 0,
    cacheRead: result.usage?.cacheReadTokens ?? 0,
    cacheWrite: 0,
    cost: 0,
    contextTokens: result.usage?.totalTokens ?? 0,
    turns: result.numTurns ?? 0,
  });
}

function agyWorkerMessages(result: AgyWorkerResult): readonly AgyWorkerMessage[] {
  if (!result.ok) return Object.freeze([]);
  return Object.freeze([
    Object.freeze({
      role: "assistant" as const,
      content: Object.freeze([Object.freeze({ type: "text" as const, text: agyWorkerResponseText(result) })]),
    }),
  ]);
}

export function agyWorkerSingleResult(
  params: AgyWorkerParams,
  result: AgyWorkerResult,
  signal: AbortSignal | undefined,
): AgyWorkerSingleResult {
  const stopReason = agyWorkerStopReason(result, signal);
  const errorMessage = result.ok ? null : agyWorkerFailureText(result);
  const envelope = agyWorkerResultOf({
    agent: params.agent,
    task: params.task,
    outcome: result.outcome,
    stopReason,
    errorMessage,
    model: result.model,
    usage: agyWorkerUsage(result),
    conversationId: result.conversationId,
    response: result.response,
    structuredOutput: result.structuredOutput,
    deniedActions: result.deniedActions,
    durationSeconds: result.durationSeconds,
    numTurns: result.numTurns,
  });
  return Object.freeze({
    agent: params.agent,
    agentSource: "user",
    backend: "agy",
    evidence: envelope.evidence,
    outcome: envelope.outcome,
    task: params.task,
    exitCode: envelope.exitCode,
    messages: agyWorkerMessages(result),
    stderr: result.stderr,
    usage: envelope.usage,
    ...(envelope.model === null ? {} : { model: envelope.model }),
    stopReason,
    ...(errorMessage === null ? {} : { errorMessage }),
  });
}

type ToolExecute = Parameters<Parameters<ExtensionAPI["registerTool"]>[0]["execute"]>;

function agyWorkerHome(): string {
  const home = process.env.HOME;
  return home !== undefined && home.length > 0 ? home : homedir();
}

function assertNoGlobalAgyHookEntries(): void {
  const entries = findGlobalAgyHookEntries(agyWorkerHome());
  if (entries.length === 0) return;
  throw new Error(
    `Refusing agy worker: untrusted global agy hook entries present (${entries.join(", ")}). ` +
      `Remove or disable them before using ${LOOM_AGY_WORKER_TOOL}.`,
  );
}

async function withAgyWorkerSettings<T>(settings: AgyWorkerSettings, use: (settingsPath: string) => Promise<T>): Promise<T> {
  const settingsDirectory = mkdtempSync(join(tmpdir(), "loom-agy-worker-settings-"));
  try {
    const settingsPath = join(settingsDirectory, "settings.json");
    writeFileSync(settingsPath, JSON.stringify(settings), { mode: 0o600 });
    return await use(settingsPath);
  } finally {
    rmSync(settingsDirectory, { recursive: true, force: true });
  }
}

async function runAgyWorkerInWorkspace(
  params: AgyWorkerParams,
  definition: AgyWorkerAgentDefinition,
  route: AgyWorkerRoute,
  signal: ToolExecute[2],
  onUpdate: ToolExecute[3],
  workerCwd: string,
  brief: AgyWorkerBrief | null,
  schema: string | null,
): Promise<AgyWorkerResult> {
  return runAgyWorkerWithReceipt((receiptEnv) =>
    withAgyWorkerSettings(readOnlyAgyWorkerSettings(), async (settingsPath) =>
      runAgyWorker({
        agyBin: process.env.AGY_BIN || "agy",
        prompt: buildAgyWorkerPrompt(definition.systemPrompt, params.task, definition.tools, workerCwd, brief),
        cwd: workerCwd,
        model: route.model,
        effort: route.effort,
        agent: AGY_WORKER_AGENT_NAME,
        printTimeout: params.printTimeout ?? DEFAULT_AGY_PRINT_TIMEOUT,
        schema,
        settingsPath,
        skipPermissions: false,
        sandbox: true,
        extraEnv: receiptEnv,
        ...(signal === undefined ? {} : { signal }),
        onProgress: (progress) => {
          if (onUpdate === undefined) return;
          onUpdate({
            content: [{ type: "text", text: describeAgyProgress(progress) }],
            details: { progress },
          });
        },
      }),
    ),
  );
}

async function executeAgyWorkerTool(
  piAgentDir: string,
  params: AgyWorkerParams,
  signal: ToolExecute[2],
  onUpdate: ToolExecute[3],
  ctx: ToolExecute[4],
) {
  const agentPolicy = resolveAgyWorkerAgent(params.agent);
  if (!agentPolicy.ok) throw new Error(agentPolicy.refusal);
  const agent = agentPolicy.agent;
  const route = resolveAgyWorkerRoute({ model: params.model, effort: params.effort });
  if (!route.ok) throw new Error(`loom_agy_worker: ${route.error.message}`);
  const definition = loadReadOnlyAgyWorkerDefinition(piAgentDir, agent);
  assertNoGlobalAgyHookEntries();
  const workspace = resolve(ctx.cwd, params.cwd ?? ctx.cwd);
  const result = await withAgyWorkerWorkspace(workspace, async (workerCwd, worktreeRoot) => {
    const brief = deliverAgyWorkerBrief(worktreeRoot, agent, params.task);
    const schema = brief?.answerSchema ?? (params.schema || null);
    installReadOnlyAgyWorkerBoundary(worktreeRoot, { includeFinish: schema !== null });
    return await runAgyWorkerInWorkspace(params, definition, route.value, signal, onUpdate, workerCwd, brief, schema);
  });
  const details: AgyWorkerDetails = Object.freeze({
    mode: "single" as const,
    agentScope: "user" as const,
    projectAgentsDir: null,
    results: Object.freeze([agyWorkerSingleResult({ ...params, agent }, result, signal)]),
  });
  return result.ok
    ? { content: [{ type: "text" as const, text: agyWorkerResponseText(result) }], details }
    : { content: [{ type: "text" as const, text: agyWorkerFailureText(result) }], details, isError: true };
}

export function registerAgyWorkerTool(pi: ExtensionAPI, piAgentDir: string): void {
  pi.registerTool({
    name: LOOM_AGY_WORKER_TOOL,
    label: "Loom Antigravity Worker",
    description: "Run one read-only or decompose Loom agent as a headless Antigravity (agy) worker.",
    promptSnippet: "Run a read-only Loom agent as a headless Antigravity worker",
    promptGuidelines: [
      "Use loom_agy_worker only for a single read-only or decompose Loom agent; implementation, non-decompose phase agents, and issued review or spec-check requests need Pi transcript evidence and stay on subagent.",
      "It can do an issued request only for review-verifier-agent and security-verifier-agent: Loom copies the request's Context Packet into the worker's worktree and captures its final answer. Default to subagent; use loom_agy_worker only when the user asks for Antigravity delegation. It returns answer-only evidence and cannot satisfy Pi transcript write, test or read-coverage settlement.",
      "Route an agy worker explicitly with model and effort when needed; omitted fields default to gemini-4-hydrogen-low and effort low.",
    ],
    parameters: AgyWorkerParamsSchema,
    executionMode: "sequential",
    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      return executeAgyWorkerTool(piAgentDir, params, signal, onUpdate, ctx);
    },
  });
}
