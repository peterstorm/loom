import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { accessSync, constants as fsConstants, readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import {
  type ExtensionAPI,
  type ExtensionContext,
  parseFrontmatter,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import {
  agentRoutingWorkload,
  NO_ROUTING,
  resolveEffectivePiBindingFromParent,
  type EffectivePiBinding,
  type PiRoutingContext,
} from "../engine/src/core/model-routing";
import { isRoutedPiThinkingLevel, type RoutedPiThinkingLevel } from "../engine/src/core/model-reference";
import { lowerModelProfile, resolveAgentPolicy, resolveModelProfile } from "../engine/src/core/model-profiles";
import { byCliBackend, isCliBackend, type CliBackend } from "../engine/src/core/cli-backend";
import { EMPTY_WORKER_USAGE, type CliWorkerResult } from "../engine/src/core/worker-result";
import { buildPiRoutingContext } from "../engine/src/utils/model-routing-context";
import { countDown, waitingClock } from "./run-clock";
import { inRunFolder } from "./run-folder";
import { childAgentEnvironment } from "./subagent-process";
import { QUESTION_TOOL } from "../engine/src/core/cli-child-dialect";
import { modelRefOf } from "../engine/src/core/model-reference";
import { childEndReporter, type ChildEnd } from "./child-end-report";
import { CHILD_HOLD_MESSAGE } from "./child-stop-record";
import { runCliInterview, type DialogRelay } from "./cli-interview";
import { cliTaskRefusal } from "./cli-worker-port";
import { piAgentDefinitionPath } from "../engine/src/core/pi-agent-directory";
import { validatePiAgentDefinitionFile } from "../engine/src/utils/render-pi-agent";
import {
  cancelledUiResponse,
  confirmUiResponse,
  type ExtensionUiRequest,
  type ExtensionUiResponse,
  MAX_RETAINED_MESSAGE_BYTES,
  parsePiRpcLine,
  StrictLfJsonlDecoder,
  valueUiResponse,
} from "./interactive-rpc";

export const LOOM_INTERACTIVE_SUBAGENT_TOOL = "loom_interactive_subagent";
const MAX_RPC_EVENT_COUNT = 1_000_000;
const MAX_UI_REQUEST_COUNT = 10_000;
const MAX_STDERR_BYTES = 1024 * 1024;
/** How long an interview on a Pi model may take, beside the time it waits for the user. */
const MAX_INTERACTIVE_RUNTIME_MS = 60 * 60 * 1000;

export type InteractiveRoutingAudit = Readonly<{
  decision: "declared" | "override";
  declared: string;
  effective: string;
}>;

type InteractiveAgentSnapshot = Readonly<{
  agent: string;
  agentSource: "user";
  task: string;
  messages: readonly unknown[];
  stderr: string;
  requestedModel: string;
  routing: InteractiveRoutingAudit;
  usage: Readonly<{
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    cost: number;
    contextTokens: number;
    turns: number;
  }>;
  model?: string;
  stopReason?: string;
  errorMessage?: string;
}> & Partial<Pick<CliWorkerResult, "backend" | "evidence" | "outcome">>;

export type InteractiveAgentProgress = InteractiveAgentSnapshot & Readonly<{
  status: "running";
}>;

export type InteractiveAgentResult = InteractiveAgentSnapshot & Readonly<{
  status: "completed";
  exitCode: number;
}>;

type InteractiveAgentDefinition = Readonly<{
  /** What the definition declares, null when it declares none and so has every tool. */
  declaredTools: readonly string[] | null;
  systemPrompt: string;
}>;

type SpawnRpcChild = (
  command: string,
  args: readonly string[],
  cwd: string,
  /** The child's whole environment: the inherited one plus the explicit
   *  subagent marker (`childAgentEnvironment`), so the child's Loom extension
   *  knows it is a subagent whatever its launch flags say. */
  env: Readonly<Record<string, string | undefined>>,
) => ChildProcessWithoutNullStreams;

export type InteractiveSubagentDependencies = Readonly<{
  spawnChild?: SpawnRpcChild;
  /** How long a child that is asked to end gets before it is killed. */
  stopGraceMs?: number;
  runtimeLimitMs?: number;
}>;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const errorText = (error: unknown): string => error instanceof Error ? error.message : String(error);

const formatBinding = (binding: EffectivePiBinding): string =>
  `${binding.provider}/${binding.model}:${binding.thinking}`;

/**
 * The message an RPC event adds to the Agent's transcript, or null. Pi tells of a message at the end of a run, such as
 * the one that holds the Agent open (ADR-0216), as an appended entry and never as a `message_end`.
 */
function transcriptMessageOf(type: string, payload: Readonly<Record<string, unknown>>): Record<string, unknown> | null {
  if (type === "message_end") return isRecord(payload.message) ? payload.message : null;
  const { entry } = payload;
  if (type !== "entry_appended" || !isRecord(entry) || entry.customType !== CHILD_HOLD_MESSAGE) return null;
  return { role: "custom", customType: CHILD_HOLD_MESSAGE, content: entry.content, display: true };
}

/** The Agent's last words. What it said before Loom held it open is no answer any more. */
const textOfLastAssistant = (messages: readonly unknown[]): string => {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (isRecord(message) && message.customType === CHILD_HOLD_MESSAGE) return "";
    if (!isRecord(message) || message.role !== "assistant" || !Array.isArray(message.content)) continue;
    for (const content of message.content) {
      if (isRecord(content) && content.type === "text" && typeof content.text === "string") return content.text;
    }
  }
  return "";
};

function loadInteractiveAgentDefinition(path: string): InteractiveAgentDefinition {
  const parsed = parseFrontmatter<Record<string, string>>(readFileSync(path, "utf8"));
  const declaredTools = typeof parsed.frontmatter.tools === "string"
    ? parsed.frontmatter.tools.split(",").map((tool) => tool.trim()).filter(Boolean)
    : [];
  return Object.freeze({
    declaredTools: declaredTools.length > 0 ? Object.freeze(declaredTools) : null,
    systemPrompt: parsed.body,
  });
}

/** The tools of a Pi child with this definition: the ones it declares or Pi's own, and the one that asks. */
const piToolsOf = ({ declaredTools }: InteractiveAgentDefinition): readonly string[] =>
  [...new Set([...(declaredTools ?? ["read", "bash", "edit", "write"]), "AskUserQuestion"])];

function piInvocation(args: readonly string[]): Readonly<{ command: string; args: readonly string[] }> {
  const currentScript = process.argv[1];
  const isBunVirtualScript = currentScript?.startsWith("/$bunfs/root/") === true;
  if (currentScript && !isBunVirtualScript) {
    try {
      accessSync(currentScript, fsConstants.F_OK);
      return Object.freeze({ command: process.execPath, args: Object.freeze([currentScript, ...args]) });
    } catch (error) {
      const message = errorText(error);
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new Error(`active Pi entry point ${currentScript} is unavailable; refusing PATH fallback: ${message}`);
      }
      throw new Error(`cannot inspect active Pi entry point ${currentScript}: ${message}`);
    }
  }
  const executable = basename(process.execPath).toLowerCase();
  return /^(node|bun)(\.exe)?$/.test(executable)
    ? Object.freeze({ command: "pi", args: Object.freeze([...args]) })
    : Object.freeze({ command: process.execPath, args: Object.freeze([...args]) });
}

const rpcOptions = (
  timeout: number | undefined,
  signal: AbortSignal | undefined,
): Readonly<{ timeout?: number; signal?: AbortSignal }> => Object.freeze({
  ...(timeout === undefined ? {} : { timeout }),
  ...(signal === undefined ? {} : { signal }),
});

export async function relayExtensionUiRequest(
  request: ExtensionUiRequest,
  ctx: ExtensionContext,
  signal?: AbortSignal,
): Promise<ExtensionUiResponse | null> {
  switch (request.kind) {
    case "select": {
      const value = await ctx.ui.select(request.title, [...request.options], rpcOptions(request.timeout, signal));
      return value === undefined ? cancelledUiResponse(request.id) : valueUiResponse(request.id, value);
    }
    case "confirm": {
      const confirmed = await ctx.ui.confirm(request.title, request.message, rpcOptions(request.timeout, signal));
      return signal?.aborted === true
        ? cancelledUiResponse(request.id)
        : confirmUiResponse(request.id, confirmed);
    }
    case "input": {
      const value = await ctx.ui.input(request.title, request.placeholder, rpcOptions(request.timeout, signal));
      return value === undefined ? cancelledUiResponse(request.id) : valueUiResponse(request.id, value);
    }
    case "editor": {
      // Pi's editor API has no AbortSignal option. A child-lifetime relay must
      // not open a modal it cannot dismiss after the child exits.
      if (signal !== undefined) return cancelledUiResponse(request.id);
      const value = await ctx.ui.editor(request.title, request.prefill);
      return value === undefined ? cancelledUiResponse(request.id) : valueUiResponse(request.id, value);
    }
    case "notify":
      ctx.ui.notify(request.message, request.notifyType);
      return null;
    case "set-status":
      ctx.ui.setStatus(request.key, request.text);
      return null;
    case "set-widget":
      ctx.ui.setWidget(request.key, request.lines === undefined ? undefined : [...request.lines], {
        placement: request.placement,
      });
      return null;
    case "set-title":
      ctx.ui.setTitle(request.title);
      return null;
    case "set-editor-text":
      ctx.ui.setEditorText(request.text);
      return null;
  }
}

const defaultSpawn: SpawnRpcChild = (command, args, cwd, env) => spawn(command, [...args], {
  cwd,
  env: { ...env },
  shell: false,
  stdio: ["pipe", "pipe", "pipe"],
});

function usageFromMessage(message: Record<string, unknown>): Readonly<{
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
  contextTokens: number;
}> {
  const usage = isRecord(message.usage) ? message.usage : {};
  const cost = isRecord(usage.cost) ? usage.cost : {};
  const number = (value: unknown): number => typeof value === "number" && Number.isFinite(value) ? value : 0;
  return Object.freeze({
    input: number(usage.input),
    output: number(usage.output),
    cacheRead: number(usage.cacheRead),
    cacheWrite: number(usage.cacheWrite),
    cost: number(cost.total),
    contextTokens: number(usage.totalTokens),
  });
}

type InteractiveSubagentInput = Readonly<{
  agent: string;
  task: string;
  cwd: string;
  packageRoot: string;
  piAgentDir: string;
  signal?: AbortSignal;
  routing?: Readonly<{ context: PiRoutingContext; parentThinking?: RoutedPiThinkingLevel }>;
  onUpdate?: (result: InteractiveAgentProgress) => void;
  /** Hears how a child ended, unless Loom ended it, which says nothing of the model it ran on. */
  onEnd?: (end: ChildEnd) => void;
  relay: DialogRelay;
}>;

/** What is known of a child before it starts: its definition, and the model it runs on. */
type InteractiveLaunch = Readonly<{
  definition: InteractiveAgentDefinition;
  effective: EffectivePiBinding;
  requestedModel: string;
  routing: InteractiveRoutingAudit;
}>;

/** Reads the Agent and chooses its model; throws when either cannot be done. */
function interactiveLaunchOf(input: InteractiveSubagentInput): InteractiveLaunch {
  const agentPath = piAgentDefinitionPath(input.piAgentDir, input.agent);
  const validation = validatePiAgentDefinitionFile(
    agentPath,
    input.agent,
    input.packageRoot,
    input.routing?.context ?? null,
  );
  if (!validation.ok) throw new Error(validation.error);
  const definition = loadInteractiveAgentDefinition(agentPath);
  const policy = resolveAgentPolicy(input.agent);
  if (!policy.ok) throw new Error(policy.error.message);
  const profile = resolveModelProfile(policy.value.profile);
  if (!profile.ok) throw new Error(profile.error.message);
  const declared = lowerModelProfile(profile.value, "pi");
  const parentRef = input.routing?.context.parentRef ?? null;
  const parent = parentRef === null
    ? null
    : Object.freeze({
        provider: parentRef.provider,
        model: parentRef.model,
        thinking: input.routing?.parentThinking ?? declared.thinking,
      });
  const resolved = resolveEffectivePiBindingFromParent(
    declared,
    parent,
    input.routing?.context ?? NO_ROUTING,
    {
      ...agentRoutingWorkload(policy.value),
      cliRefusals: byCliBackend((backend) => cliTaskRefusal({ agent: input.agent, tools: definition.declaredTools, task: input.task }, { backend, cwd: input.cwd, hasUser: true })),
    },
  );
  if (!resolved.ok) throw new Error(`Cannot route interactive Pi Agent: ${resolved.error.message}`);
  const effective = resolved.value;
  const declaredModel = `${declared.provider}/${declared.model}:${declared.thinking}`;
  const requestedModel = formatBinding(effective);
  const routing: InteractiveRoutingAudit = Object.freeze({
    decision: requestedModel === declaredModel ? "declared" : "override",
    declared: declaredModel,
    effective: requestedModel,
  });
  return Object.freeze({ definition, effective, requestedModel, routing });
}

/** Runs the Agent where its route says, and shows its questions through `input.relay`. */
export async function runInteractiveSubagent(
  input: InteractiveSubagentInput,
  dependencies: InteractiveSubagentDependencies = {},
): Promise<InteractiveAgentResult> {
  const launch = interactiveLaunchOf(input);
  const { provider } = launch.effective;
  return isCliBackend(provider) ? runOnCli(input, launch, provider) : inRunFolder("loom-pi-interactive", (folder) => runInPi(folder, input, launch, dependencies));
}

async function runOnCli(
  { agent, task, cwd, signal, onUpdate, onEnd, relay }: InteractiveSubagentInput,
  { definition, effective, requestedModel, routing }: InteractiveLaunch,
  backend: CliBackend,
): Promise<InteractiveAgentResult> {
  const known = { agent, agentSource: "user", task, requestedModel, routing } as const;
  const steps: unknown[] = [];
  const result = await runCliInterview({
    backend, agent, task, cwd, signal,
    tools: definition.declaredTools, systemPrompt: definition.systemPrompt, model: effective.model, thinking: effective.thinking,
    onStep: ({ name, args }) => {
      steps.push(Object.freeze({ role: "assistant", content: Object.freeze([Object.freeze({ type: "toolCall", id: `step-${steps.length + 1}`, name, arguments: args })]) }));
      onUpdate?.(Object.freeze({ ...known, status: "running", messages: Object.freeze([...steps]), stderr: "", usage: EMPTY_WORKER_USAGE }));
    },
  }, relay);
  const { evidence, outcome, exitCode, stopReason, messages, model, usage, stderr, errorMessage, outage } = result;
  onEnd?.({ provider: backend, model: effective.model, exitCode, stderr, messages: messages ?? [], outage });
  return Object.freeze({
    ...known, status: "completed", backend, evidence, outcome, exitCode, stopReason, usage, stderr,
    messages: messages ?? [],
    ...(model === null ? {} : { model }),
    ...(errorMessage === null ? {} : { errorMessage }),
  });
}

async function runInPi(
  promptDir: string,
  input: InteractiveSubagentInput,
  { definition, effective, requestedModel, routing }: InteractiveLaunch,
  dependencies: InteractiveSubagentDependencies,
): Promise<InteractiveAgentResult> {
  const promptPath = join(promptDir, "agent.md");
  await writeFile(promptPath, definition.systemPrompt, { encoding: "utf8", mode: 0o600 });

  const args = [
    "--mode", "rpc",
    "--no-session",
    "--no-extensions",
    "--extension", join(input.packageRoot, "pi", "extension.ts"),
    "--extension", join(input.packageRoot, "pi", "ask-user-question.ts"),
    "--model", requestedModel,
    "--tools", piToolsOf(definition).join(","),
    "--append-system-prompt", promptPath,
  ];
  const invocation = piInvocation(args);
  const child = (dependencies.spawnChild ?? defaultSpawn)(invocation.command, invocation.args, input.cwd,
    childAgentEnvironment(process.env));

  const messages: unknown[] = [];
  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 };
  let model: string | undefined;
  let stopReason: string | undefined;
  let errorMessage: string | undefined;
  let stderr = "";
  let retainedMessageBytes = 0;
  let rpcEventCount = 0;
  let settled = false;
  let aborted = false;
  let protocolFailure: string | null = null;
  /** Why Pi did not take the prompt, such as a login it lacks. */
  let refusal: string | null = null;
  /** Whether Loom ended the child before it was done. */
  let cutShort = false;
  let forcedKill: NodeJS.Timeout | undefined;
  let pipeTimer: NodeJS.Timeout | undefined;
  const graceMs = dependencies.stopGraceMs ?? 5000;
  const decoder = new StrictLfJsonlDecoder();
  const observedUiRequestIds = new Set<string>();
  const childLifetime = new AbortController();
  const waiting = waitingClock();
  const isRunning = (): boolean => child.exitCode === null && child.signalCode === null;
  const terminateChild = (): void => {
    cutShort ||= isRunning() && !settled && refusal === null;
    childLifetime.abort();
    child.kill("SIGTERM");
    forcedKill ??= setTimeout(() => {
      if (isRunning()) child.kill("SIGKILL");
    }, graceMs);
  };

  const currentSnapshot = (): InteractiveAgentSnapshot => Object.freeze({
    agent: input.agent,
    agentSource: "user",
    task: input.task,
    messages: Object.freeze([...messages]),
    stderr,
    requestedModel,
    routing,
    usage: Object.freeze({ ...usage }),
    ...(model === undefined ? {} : { model }),
    ...(stopReason === undefined ? {} : { stopReason }),
    ...(errorMessage === undefined ? {} : { errorMessage }),
  });
  const currentProgress = (): InteractiveAgentProgress => Object.freeze({
    ...currentSnapshot(),
    status: "running",
  });
  const currentResult = (exitCode: number): InteractiveAgentResult => Object.freeze({
    ...currentSnapshot(),
    status: "completed",
    exitCode,
  });

  const writeFrame = (
    frame: ExtensionUiResponse | Readonly<{ type: "prompt"; message: string }> | Readonly<{ type: "abort" }>,
  ): void => {
    if (!child.stdin.writable) throw new Error("Pi RPC child stdin is not writable");
    child.stdin.write(`${JSON.stringify(frame)}\n`);
  };

  /** Admit one child UI request (bounded count, unique id) and relay its answer back. */
  const relayUiRequest = async (request: ExtensionUiRequest): Promise<void> => {
    if (observedUiRequestIds.size >= MAX_UI_REQUEST_COUNT) {
      throw new Error(`Pi RPC child exceeded ${MAX_UI_REQUEST_COUNT} UI requests`);
    }
    if (observedUiRequestIds.has(request.id)) {
      throw new Error(`Pi RPC child repeated UI request id ${request.id}`);
    }
    observedUiRequestIds.add(request.id);
    waiting.begin();
    const response = await input.relay(request, childLifetime.signal).finally(waiting.end);
    if (response !== null) writeFrame(response);
  };

  const handleLine = async (line: string): Promise<void> => {
    const parsed = parsePiRpcLine(line);
    if (!parsed.ok) throw new Error(parsed.error);
    rpcEventCount += 1;
    if (rpcEventCount > MAX_RPC_EVENT_COUNT) {
      throw new Error(`Pi RPC child exceeded ${MAX_RPC_EVENT_COUNT} events`);
    }
    if (parsed.value.kind === "extension-ui") return relayUiRequest(parsed.value.request);
    const { payload, type } = parsed.value;
    const message = transcriptMessageOf(type, payload);
    if (message !== null) {
      retainedMessageBytes += Buffer.byteLength(JSON.stringify(message), "utf8");
      if (retainedMessageBytes > MAX_RETAINED_MESSAGE_BYTES) {
        throw new Error(`Pi RPC retained messages exceeded ${MAX_RETAINED_MESSAGE_BYTES} bytes`);
      }
      messages.push(Object.freeze({ ...message }));
      if (message.role === "assistant") {
        usage.turns += 1;
        const observed = usageFromMessage(message);
        usage.input += observed.input;
        usage.output += observed.output;
        usage.cacheRead += observed.cacheRead;
        usage.cacheWrite += observed.cacheWrite;
        usage.cost += observed.cost;
        usage.contextTokens = observed.contextTokens;
        if (typeof message.model === "string") model = message.model;
        if (typeof message.stopReason === "string") stopReason = message.stopReason;
        if (typeof message.errorMessage === "string") errorMessage = message.errorMessage;
      }
      input.onUpdate?.(currentProgress());
      return;
    }
    if (type === "extension_error") {
      throw new Error(`Pi RPC child extension failed: ${String(payload.error ?? "unknown extension error")}`);
    }
    if (type === "response" && payload.success === false) {
      if (payload.command === "prompt") refusal = String(payload.error);
      throw new Error(`Pi RPC command ${String(payload.command ?? "unknown")} failed: ${String(payload.error ?? "unknown error")}`);
    }
    if (type === "agent_settled") {
      settled = true;
      terminateChild();
    }
  };

  const failProtocol = (error: unknown): void => {
    protocolFailure ??= errorText(error);
    terminateChild();
  };
  let processing = Promise.resolve();
  child.stdout.on("data", (chunk: Buffer) => {
    processing = processing.then(async () => {
      const lines = decoder.push(chunk);
      if (!lines.ok) throw new Error(lines.error);
      for (const line of lines.value) await handleLine(line);
    }).catch(failProtocol);
  });
  child.once("close", () => childLifetime.abort());
  // What the child left running may hold its pipes open for ever; the run is over all the same.
  child.once("exit", () => { pipeTimer = setTimeout(() => [child.stdout, child.stderr].forEach((pipe) => pipe.destroy()), graceMs); });
  child.stdout.on("error", failProtocol);
  child.stdin.on("error", failProtocol);
  child.stderr.on("error", failProtocol);
  child.stderr.on("data", (chunk: Buffer) => {
    if (Buffer.byteLength(stderr, "utf8") >= MAX_STDERR_BYTES) return;
    stderr += chunk.toString("utf8");
    if (Buffer.byteLength(stderr, "utf8") > MAX_STDERR_BYTES) {
      stderr = Buffer.from(stderr, "utf8").subarray(0, MAX_STDERR_BYTES).toString("utf8") + "\n[stderr truncated]";
    }
  });

  const abort = (): void => {
    aborted = true;
    try {
      writeFrame({ type: "abort" });
    } catch (error) {
      protocolFailure ??= `failed to send Pi RPC abort frame: ${errorText(error)}`;
    }
    terminateChild();
  };
  if (input.signal?.aborted) abort();
  else input.signal?.addEventListener("abort", abort, { once: true });
  const limitMs = dependencies.runtimeLimitMs ?? MAX_INTERACTIVE_RUNTIME_MS;
  const stopRuntimeLimit = countDown(limitMs, waiting.elapsed, () => failProtocol(`the interview took longer than ${limitMs / 1000} seconds beside the time it waited for you`));

  try {
    writeFrame({ type: "prompt", message: `Task: ${input.task}` });
    const exitCode = await new Promise<number>((resolveExit) => {
      child.once("error", (error) => {
        protocolFailure = `cannot start Pi RPC child: ${error.message}`;
        resolveExit(1);
      });
      child.once("close", (code) => resolveExit(code ?? (settled ? 0 : 1)));
    });
    await processing;
    const finished = decoder.finish();
    if (!finished.ok && protocolFailure === null) protocolFailure = finished.error;
    if (protocolFailure !== null) {
      errorMessage = protocolFailure;
      stopReason = "error";
    } else if (aborted) {
      errorMessage = "Interactive Pi subagent was aborted";
      stopReason = "aborted";
    } else if (!settled) {
      errorMessage = `Pi RPC child exited before agent_settled (exit ${exitCode})`;
      stopReason = "error";
    }
    const result = currentResult(protocolFailure === null && settled && !aborted ? 0 : Math.max(1, exitCode));
    // One cut short may have said an error last that Pi was about to retry.
    if (!cutShort) {
      const { provider, model: id } = effective;
      // In Pi's other modes the refusal is on stderr, where the launcher looks for it.
      input.onEnd?.({ provider, model: id, exitCode: result.exitCode, stderr: refusal === null ? stderr : `${stderr}\n${refusal}`, messages: result.messages });
    }
    return result;
  } finally {
    stopRuntimeLimit();
    clearTimeout(forcedKill);
    clearTimeout(pipeTimer);
    input.signal?.removeEventListener("abort", abort);
    try {
      if (isRunning()) child.kill("SIGKILL");
    } catch (error) {
      process.stderr.write(`loom(pi): interactive subagent cleanup failed: kill child: ${errorText(error)}\n`);
    }
  }
}

/** What the user sees while the Agent works: its last words, or else where it runs and what it does. */
function progressText({ agent, requestedModel, messages }: InteractiveAgentProgress): string {
  const said = textOfLastAssistant(messages);
  if (said !== "") return said;
  const last = messages.at(-1);
  const call = isRecord(last) && Array.isArray(last.content) ? last.content.find((part) => isRecord(part) && part.type === "toolCall") : undefined;
  const step = !isRecord(call) || typeof call.name !== "string" ? "" : call.name === QUESTION_TOOL ? " (waits for your answer)" : ` (${call.name})`;
  return `${agent} runs on ${requestedModel}${step}…`;
}

const subagentDetails = (result: InteractiveAgentProgress | InteractiveAgentResult) => Object.freeze({
  mode: "single" as const,
  agentScope: "user" as const,
  projectAgentsDir: null,
  results: Object.freeze([result]),
});

export function registerInteractiveSubagentTool(
  pi: ExtensionAPI,
  packageRoot: string,
  piAgentDir: string,
  dependencies: InteractiveSubagentDependencies = {},
): void {
  const running = new Map<AbortController, Promise<unknown>>();
  pi.on("session_shutdown", async () => {
    running.forEach((_run, stop) => stop.abort());
    await Promise.allSettled(running.values());
  });

  pi.registerTool({
    name: LOOM_INTERACTIVE_SUBAGENT_TOOL,
    label: "Loom Interactive Subagent",
    description: "Run one interactive Loom phase agent on the model or program its route names, and show its questions in the parent TUI.",
    promptSnippet: "Run a Loom phase agent that must ask the user questions",
    promptGuidelines: [
      "Use loom_interactive_subagent instead of subagent for specify-agent, clarify-agent, architecture-agent, and arch-interviewer-agent when they must question the user.",
    ],
    parameters: Type.Object({
      agent: Type.String({ description: "Interactive Loom phase agent name" }),
      task: Type.String({ description: "Fully substituted phase task prompt" }),
      agentScope: Type.Optional(Type.Literal("user", { default: "user" })),
      cwd: Type.Optional(Type.String({ description: "Working directory for the child" })),
    }),
    executionMode: "sequential",
    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      if (!ctx.hasUI) throw new Error("loom_interactive_subagent requires a parent TUI or RPC UI client");
      const parentRef = ctx.model === undefined ? null : modelRefOf(ctx.model.provider, ctx.model.id);
      const builtRouting = buildPiRoutingContext(process.env, piAgentDir, parentRef);
      if (builtRouting.configError !== null) {
        throw new Error(`Cannot route interactive Pi Agent: ${builtRouting.configError}`);
      }
      const parentThinking = isRoutedPiThinkingLevel(ctx.thinkingLevel) ? ctx.thinkingLevel : undefined;
      const stop = new AbortController();
      const run = runInteractiveSubagent({
        agent: params.agent,
        task: params.task,
        cwd: resolve(ctx.cwd, params.cwd ?? ctx.cwd),
        packageRoot,
        piAgentDir,
        signal: signal === undefined ? stop.signal : AbortSignal.any([signal, stop.signal]),
        routing: Object.freeze({
          context: builtRouting.context,
          ...(parentThinking === undefined ? {} : { parentThinking }),
        }),
        relay: (request, childSignal) => relayExtensionUiRequest(request, ctx, childSignal),
        onEnd: childEndReporter(pi.events),
        onUpdate: onUpdate === undefined ? undefined : (partial) => onUpdate({
          content: [{ type: "text", text: progressText(partial) }],
          details: subagentDetails(partial),
        }),
      }, dependencies);
      running.set(stop, run);
      const result = await run.finally(() => running.delete(stop));
      const output = textOfLastAssistant(result.messages) || result.errorMessage || "(no output)";
      return {
        content: [{ type: "text", text: output }],
        details: subagentDetails(result),
      };
    },
    renderCall(args, theme) {
      return new Text(
        `${theme.fg("toolTitle", theme.bold("loom interactive "))}${theme.fg("accent", args.agent)}\n` +
          theme.fg("dim", args.task.length > 80 ? `${args.task.slice(0, 80)}…` : args.task),
        0,
        0,
      );
    },
  });
}
