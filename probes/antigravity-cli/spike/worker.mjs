#!/usr/bin/env node
/**
 * Spike-only Antigravity worker adapter.
 *
 * Spawns a headless `agy -p` worker with stream-json output, parses progress
 * events as they arrive, and returns one normalized WorkerResult that a Pi-
 * hosted Loom engine can treat like any other worker result.
 *
 * Pure parts (fixture-testable without a model):
 *   parseAgyStream, summarizeStreamEvent, normalizeUsage, normalizeAgyOutput,
 *   buildAgyArgs, parseDurationMs, defaultTimeoutMs
 *
 * Shell parts:
 *   runAgyWorker (spawn/stream/timeout), CLI main.
 *
 * Usage:
 *   node worker.mjs --cwd <workspace> --prompt <text> \
 *     --model gemini-4-hydrogen-low --effort low \
 *     --print-timeout 60s [--progress] [--raw-out raw.ndjson] [--raw-err err.txt]
 */

import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const DEFAULT_MODEL = "gemini-4-hydrogen-low";
const DEFAULT_EFFORT = "low";
const DEFAULT_PRINT_TIMEOUT = "60s";

function errorText(error) {
  return error instanceof Error ? error.message : String(error);
}

/** Parse an agy duration string such as "45s", "1m", "2m", or "0s" into ms. */
export function parseDurationMs(duration) {
  if (typeof duration !== "string") return null;
  const match = /^(\d+(?:\.\d+)?)(ms|s|m|h)$/.exec(duration.trim());
  if (!match) return null;
  const value = Number(match[1]);
  if (!Number.isFinite(value) || value < 0) return null;
  const multiplier = match[2] === "ms" ? 1 : match[2] === "s" ? 1000 : match[2] === "m" ? 60_000 : 3_600_000;
  return Math.round(value * multiplier);
}

/** Outer process deadline; leaves room for agy to report its own timeout. */
export function defaultTimeoutMs(printTimeout) {
  const parsed = parseDurationMs(printTimeout);
  if (parsed === null) return 150_000;
  return parsed === 0 ? 600_000 : parsed + 15_000;
}

/** Arguments for the headless worker. Exported so tests can pin the shape. */
export function buildAgyArgs(options) {
  const {
    prompt,
    model = DEFAULT_MODEL,
    effort = DEFAULT_EFFORT,
    printTimeout = DEFAULT_PRINT_TIMEOUT,
    outputFormat = "stream-json",
    schema = null,
    skipPermissions = true,
    disableSlashCommands = true,
    sandbox = false,
    extraArgs = [],
  } = options;
  const args = [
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
  if (schema) args.push("--json-schema", schema);
  if (skipPermissions) args.push("--dangerously-skip-permissions");
  if (disableSlashCommands) args.push("--disable-slash-commands");
  if (sandbox) args.push("--sandbox");
  args.push(...extraArgs);
  return args;
}

/** Parse one stream-json line into an event object, or null when malformed. */
export function parseStreamEventLine(line) {
  const trimmed = line.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function parseRawLine(trimmed) {
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return { ok: true, value: parsed };
    return { ok: false, error: "not a JSON object" };
  } catch (error) {
    return { ok: false, error: errorText(error) };
  }
}

/** Parse a whole stream-json stdout, tracking malformed lines by line number. */
export function parseAgyStream(stdout) {
  const events = [];
  const malformed = [];
  const lines = String(stdout ?? "").split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const trimmed = lines[index].trim();
    if (!trimmed) continue;
    const parsed = parseRawLine(trimmed);
    if (parsed.ok) events.push(parsed.value);
    else malformed.push({ line: index + 1, excerpt: trimmed.slice(0, 120), error: parsed.error });
  }
  return Object.freeze({ events, malformed });
}

function summarizeInitEvent(event) {
  const init = event.init && typeof event.init === "object" ? event.init : {};
  return {
    kind: "init",
    conversationId: typeof event.conversation_id === "string" ? event.conversation_id : null,
    model: typeof init.model === "string" ? init.model : null,
  };
}

function summarizeSubagent(subagent) {
  return {
    typeName: typeof subagent.type_name === "string" ? subagent.type_name : null,
    role: typeof subagent.role === "string" ? subagent.role : null,
    conversationId: typeof subagent.conversation_id === "string" ? subagent.conversation_id : null,
  };
}

function summarizeStepEvent(event) {
  const step = event.step_update && typeof event.step_update === "object" ? event.step_update : null;
  if (!step) return null;
  const summary = {
    kind: "step",
    conversationId: typeof step.conversation_id === "string" ? step.conversation_id : null,
    stepIndex: typeof step.step_index === "number" ? step.step_index : null,
    stepType: typeof step.step_type === "string" ? step.step_type : null,
    state: typeof step.state === "string" ? step.state : null,
  };
  if (typeof step.tool_name === "string") summary.toolName = step.tool_name;
  if (typeof step.text_delta === "string") summary.textDelta = step.text_delta;
  if (typeof step.duration_seconds === "number") summary.durationSeconds = step.duration_seconds;
  if (step.subagent_info && Array.isArray(step.subagent_info.subagents)) {
    summary.subagents = step.subagent_info.subagents.map(summarizeSubagent);
  }
  return summary;
}

function summarizeResultEvent(event) {
  const result = event.result && typeof event.result === "object" ? event.result : {};
  return {
    kind: "result",
    conversationId: typeof result.conversation_id === "string" ? result.conversation_id : null,
    status: typeof result.status === "string" ? result.status : null,
    durationSeconds: typeof result.duration_seconds === "number" ? result.duration_seconds : null,
  };
}

/** Compact progress notification for one stream event. */
export function summarizeStreamEvent(event) {
  if (!event || typeof event !== "object") return null;
  if (event.event === "init") return summarizeInitEvent(event);
  if (event.event === "step_update") return summarizeStepEvent(event);
  if (event.event === "result") return summarizeResultEvent(event);
  return null;
}

/** Normalize agy token usage (snake_case) into the spike's common shape. */
export function normalizeUsage(usage) {
  if (!usage || typeof usage !== "object") return null;
  const numberOrNull = (value) => (typeof value === "number" && Number.isFinite(value) ? value : null);
  return {
    inputTokens: numberOrNull(usage.input_tokens),
    outputTokens: numberOrNull(usage.output_tokens),
    thinkingTokens: numberOrNull(usage.thinking_tokens),
    cacheReadTokens: numberOrNull(usage.cache_read_tokens),
    totalTokens: numberOrNull(usage.total_tokens),
  };
}

function emptyParsedRaw(parseError) {
  return {
    rawResult: null,
    rawEvents: [],
    malformedLines: [],
    initConversationId: null,
    initModel: null,
    parseError,
  };
}

function parseStreamJsonRaw(stdout) {
  const parsed = parseAgyStream(stdout);
  const initEvent = parsed.events.find((event) => event.event === "init");
  const initConversationId = initEvent && typeof initEvent.conversation_id === "string"
    ? initEvent.conversation_id
    : null;
  const initModel = initEvent && initEvent.init && typeof initEvent.init.model === "string"
    ? initEvent.init.model
    : null;
  const resultEvents = parsed.events.filter((event) => event.event === "result");
  const lastResult = resultEvents[resultEvents.length - 1];
  const rawResult = lastResult && lastResult.result && typeof lastResult.result === "object" && !Array.isArray(lastResult.result)
    ? lastResult.result
    : null;
  const parseError = rawResult
    ? null
    : `no result event in stream-json output (${parsed.events.length} event(s), ${parsed.malformed.length} malformed line(s))`;
  return {
    rawResult,
    rawEvents: parsed.events,
    malformedLines: parsed.malformed,
    initConversationId,
    initModel,
    parseError,
  };
}

function parseJsonRaw(stdout) {
  const trimmed = stdout.trim();
  if (!trimmed) return emptyParsedRaw("empty stdout");
  try {
    const parsed = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return emptyParsedRaw("JSON stdout is not an object");
    }
    return {
      rawResult: parsed,
      rawEvents: [],
      malformedLines: [],
      initConversationId: null,
      initModel: null,
      parseError: null,
    };
  } catch (error) {
    return emptyParsedRaw(`invalid JSON stdout: ${errorText(error)}`);
  }
}

function parseRawOutput(outputFormat, stdout) {
  if (outputFormat === "stream-json") return parseStreamJsonRaw(stdout);
  if (outputFormat === "json") return parseJsonRaw(stdout);
  return emptyParsedRaw(`unsupported output format: ${outputFormat}`);
}

function rawResultFields(rawResult) {
  if (!rawResult) {
    return {
      rawStatus: null,
      finishedReason: null,
      response: null,
      structuredOutput: null,
      rawError: null,
      deniedActions: null,
    };
  }
  return {
    rawStatus: typeof rawResult.status === "string" ? rawResult.status : null,
    finishedReason: typeof rawResult.finished_reason === "string" ? rawResult.finished_reason : null,
    response: typeof rawResult.response === "string" ? rawResult.response : null,
    structuredOutput: Object.hasOwn(rawResult, "structured_output") ? rawResult.structured_output : null,
    rawError: typeof rawResult.error === "string" ? rawResult.error : null,
    deniedActions: Array.isArray(rawResult.denied_actions) ? rawResult.denied_actions : null,
  };
}

function resolveError(rawError, spawnError, timedOut, parseError) {
  let error = rawError;
  if (spawnError) error = spawnError;
  else if (timedOut && !error) error = "agy worker exceeded outer timeout";
  else if (parseError && !error) error = parseError;
  return error;
}

function classifyOutcome(inputs) {
  if (inputs.spawnError) return { outcome: "error", ok: false };
  if (inputs.timedOut) return { outcome: "timeout", ok: false };
  if (!inputs.rawResultPresent) return { outcome: "error", ok: false };
  if (inputs.finishedReason === "print_timeout") return { outcome: "timeout", ok: false };
  if (inputs.rawStatus !== "SUCCESS") return { outcome: "error", ok: false };
  if (inputs.deniedActions && inputs.deniedActions.length > 0) return { outcome: "soft_denied", ok: false };
  if (inputs.exitCode !== 0) return { outcome: "error", ok: false };
  return { outcome: "success", ok: true };
}

function progressFromEvents(events) {
  return events.map(summarizeStreamEvent).filter((summary) => summary !== null);
}

function resultString(rawResult, field) {
  return rawResult && typeof rawResult[field] === "string" ? rawResult[field] : null;
}

function resultNumber(rawResult, field) {
  return rawResult && typeof rawResult[field] === "number" ? rawResult[field] : null;
}

/**
 * Turn raw agy output/exit state into the normalized WorkerResult. Pure.
 * Measures against the recorded 1.5.32 contract:
 *  - success: status SUCCESS, exit 0, no denied_actions
 *  - soft_denied: status SUCCESS + denied_actions (headless cannot prompt)
 *  - timeout: outer deadline or finished_reason print_timeout
 *  - error: spawn failure, unparseable output, or any other non-success
 */
export function normalizeAgyOutput(input) {
  const {
    outputFormat = "stream-json",
    stdout = "",
    stderr = "",
    exitCode = null,
    exitSignal = null,
    timedOut = false,
    spawnError = null,
  } = input;
  const parsed = parseRawOutput(outputFormat, stdout);
  const rawResult = parsed.rawResult;
  const fields = rawResultFields(rawResult);
  const error = resolveError(fields.rawError, spawnError, timedOut, parsed.parseError);
  const classified = classifyOutcome({
    spawnError,
    timedOut,
    rawResultPresent: Boolean(rawResult),
    finishedReason: fields.finishedReason,
    rawStatus: fields.rawStatus,
    deniedActions: fields.deniedActions,
    exitCode,
  });
  const initModel = parsed.initModel;
  return Object.freeze({
    backend: "agy",
    protocol: 1,
    outcome: classified.outcome,
    ok: classified.ok,
    status: fields.rawStatus,
    model: initModel ?? resultString(rawResult, "model"),
    conversationId: resultString(rawResult, "conversation_id") ?? parsed.initConversationId,
    response: fields.response,
    structuredOutput: fields.structuredOutput,
    usage: rawResult ? normalizeUsage(rawResult.usage) : null,
    durationSeconds: resultNumber(rawResult, "duration_seconds"),
    numTurns: resultNumber(rawResult, "num_turns"),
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

function writeOptional(path, content) {
  if (!path) return;
  mkdirSync(dirname(resolve(path)), { recursive: true });
  writeFileSync(path, content);
}

function resolveWorkerOptions(options) {
  const {
    agyBin = process.env.AGY_BIN || "agy",
    prompt,
    cwd,
    model = DEFAULT_MODEL,
    effort = DEFAULT_EFFORT,
    printTimeout = DEFAULT_PRINT_TIMEOUT,
    outputFormat = "stream-json",
    timeoutMs,
    schema = null,
    skipPermissions = true,
    disableSlashCommands = true,
    sandbox = false,
    extraArgs = [],
    rawStdoutPath = null,
    rawStderrPath = null,
    onProgress = () => {},
  } = options;
  if (typeof prompt !== "string" || prompt.trim().length === 0) {
    throw new Error("runAgyWorker requires a non-empty prompt");
  }
  if (typeof cwd !== "string" || cwd.length === 0) {
    throw new Error("runAgyWorker requires a cwd");
  }
  const outerTimeoutMs = typeof timeoutMs === "number" && timeoutMs > 0 ? timeoutMs : defaultTimeoutMs(printTimeout);
  return {
    agyBin,
    prompt,
    cwd,
    model,
    effort,
    printTimeout,
    outerTimeoutMs,
    outputFormat,
    schema,
    skipPermissions,
    disableSlashCommands,
    sandbox,
    extraArgs,
    rawStdoutPath,
    rawStderrPath,
    onProgress,
  };
}

function signalOrSkip(child, signal) {
  try {
    child.kill(signal);
  } catch {
    /* process already gone */
  }
}

function terminateRun(run) {
  signalOrSkip(run.child, "SIGTERM");
  run.killTimer = setTimeout(() => signalOrSkip(run.child, "SIGKILL"), 2_000);
  run.killTimer.unref?.();
}

function finishRun(run, result) {
  if (run.settled) return;
  run.settled = true;
  clearTimeout(run.timer);
  if (run.killTimer) clearTimeout(run.killTimer);
  writeOptional(run.rawStdoutPath, run.stdout);
  writeOptional(run.rawStderrPath, run.stderr);
  run.resolve(result);
}

function emitProgressLine(line, onProgress) {
  const event = parseStreamEventLine(line);
  if (!event) return;
  const summary = summarizeStreamEvent(event);
  if (!summary) return;
  try {
    onProgress(summary);
  } catch {
    /* progress is advisory; never break the worker */
  }
}

function wireChildOutput(run, onProgress) {
  run.child.stdout.setEncoding("utf8");
  run.child.stdout.on("data", (chunk) => {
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
  run.child.stderr.setEncoding("utf8");
  run.child.stderr.on("data", (chunk) => {
    run.stderr += chunk;
  });
}

function wireChildExit(run, outputFormat) {
  run.child.on("error", (error) => {
    finishRun(run, normalizeAgyOutput({
      outputFormat,
      stdout: run.stdout,
      stderr: run.stderr + (run.stderr ? "\n" : "") + errorText(error),
      exitCode: null,
      timedOut: run.timedOut,
      spawnError: errorText(error),
    }));
  });
  run.child.on("close", (code, signal) => {
    finishRun(run, normalizeAgyOutput({
      outputFormat,
      stdout: run.stdout,
      stderr: run.stderr,
      exitCode: code,
      exitSignal: signal ?? null,
      timedOut: run.timedOut,
    }));
  });
}

function spawnAgyWorker(resolved, args) {
  return new Promise((resolvePromise) => {
    let child;
    try {
      child = spawn(resolved.agyBin, args, { cwd: resolved.cwd, env: { ...process.env }, stdio: ["ignore", "pipe", "pipe"] });
    } catch (error) {
      resolvePromise(normalizeAgyOutput({ outputFormat: resolved.outputFormat, stdout: "", stderr: "", exitCode: null, spawnError: errorText(error) }));
      return;
    }
    const run = {
      child,
      stdout: "",
      stderr: "",
      buffer: "",
      timedOut: false,
      settled: false,
      timer: undefined,
      killTimer: undefined,
      resolve: resolvePromise,
      rawStdoutPath: resolved.rawStdoutPath,
      rawStderrPath: resolved.rawStderrPath,
    };
    run.timer = setTimeout(() => {
      run.timedOut = true;
      terminateRun(run);
    }, resolved.outerTimeoutMs);
    wireChildOutput(run, resolved.onProgress);
    wireChildExit(run, resolved.outputFormat);
  });
}

/**
 * Spawn an agy worker and resolve one normalized WorkerResult. Progress events
 * are delivered to `onProgress` as each complete stream-json line arrives.
 */
export function runAgyWorker(options) {
  const resolved = resolveWorkerOptions(options);
  const args = buildAgyArgs({
    prompt: resolved.prompt,
    model: resolved.model,
    effort: resolved.effort,
    printTimeout: resolved.printTimeout,
    outputFormat: resolved.outputFormat,
    schema: resolved.schema,
    skipPermissions: resolved.skipPermissions,
    disableSlashCommands: resolved.disableSlashCommands,
    sandbox: resolved.sandbox,
    extraArgs: resolved.extraArgs,
  });
  return spawnAgyWorker(resolved, args);
}

function usage() {
  return [
    "Usage: node worker.mjs --prompt <text> [options]",
    "  --cwd <dir>                 worker workspace (default: cwd)",
    "  --model <id>                default gemini-4-hydrogen-low",
    "  --effort <level>            default low",
    "  --print-timeout <duration>  agy --print-timeout, e.g. 60s (default 60s)",
    "  --timeout-ms <n>            outer kill deadline (default: print timeout + 15s)",
    "  --schema <json-or-path>     pass through to agy --json-schema",
    "  --output-format <fmt>       stream-json (default) or json",
    "  --agy <path>                agy binary (default: $AGY_BIN or agy)",
    "  --raw-out <path>            save raw agy stdout",
    "  --raw-err <path>            save raw agy stderr",
    "  --extra-arg <arg>           append one pass-through agy argument (repeatable)",
    "  --progress                  print progress NDJSON to stderr",
    "  --no-skip-permissions       do not pass --dangerously-skip-permissions",
    "  --allow-slash-commands      do not pass --disable-slash-commands",
    "  --sandbox                   pass --sandbox",
    "  --help                      show this help",
  ].join("\n");
}

const CLI_VALUE_FLAGS = {
  "--prompt": "prompt",
  "--cwd": "cwd",
  "--model": "model",
  "--effort": "effort",
  "--print-timeout": "printTimeout",
  "--schema": "schema",
  "--output-format": "outputFormat",
  "--agy": "agyBin",
  "--raw-out": "rawStdoutPath",
  "--raw-err": "rawStderrPath",
};

function defaultCliOptions() {
  return {
    agyBin: process.env.AGY_BIN || "agy",
    prompt: null,
    cwd: process.cwd(),
    model: DEFAULT_MODEL,
    effort: DEFAULT_EFFORT,
    printTimeout: DEFAULT_PRINT_TIMEOUT,
    timeoutMs: undefined,
    schema: null,
    outputFormat: "stream-json",
    skipPermissions: true,
    disableSlashCommands: true,
    sandbox: false,
    extraArgs: [],
    rawStdoutPath: null,
    rawStderrPath: null,
    progress: false,
  };
}

function validateCliOptions(options) {
  if (typeof options.prompt !== "string" || options.prompt.trim().length === 0) {
    throw new Error("--prompt is required");
  }
  if (options.outputFormat !== "stream-json" && options.outputFormat !== "json") {
    throw new Error("--output-format must be stream-json or json");
  }
  if (parseDurationMs(options.printTimeout) === null) {
    throw new Error(`invalid --print-timeout: ${options.printTimeout}`);
  }
  if (options.timeoutMs !== undefined && (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0)) {
    throw new Error("--timeout-ms must be a positive number");
  }
}

function parseCli(argv) {
  const options = defaultCliOptions();
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--help" || arg === "-h") return { help: true };
    if (arg === "--progress") options.progress = true;
    else if (arg === "--no-skip-permissions") options.skipPermissions = false;
    else if (arg === "--allow-slash-commands") options.disableSlashCommands = false;
    else if (arg === "--sandbox") options.sandbox = true;
    else if (arg === "--timeout-ms") options.timeoutMs = Number(argv[++index]);
    else if (arg === "--extra-arg") options.extraArgs.push(argv[++index] ?? "");
    else if (CLI_VALUE_FLAGS[arg]) options[CLI_VALUE_FLAGS[arg]] = argv[++index] ?? null;
    else throw new Error(`unknown argument: ${arg}`);
  }
  validateCliOptions(options);
  return options;
}

async function main(argv) {
  let options;
  try {
    options = parseCli(argv);
  } catch (error) {
    console.error(`worker: ${errorText(error)}\n\n${usage()}`);
    return 2;
  }
  if (options.help) {
    console.log(usage());
    return 0;
  }
  const result = await runAgyWorker({
    ...options,
    onProgress: (summary) => {
      if (options.progress) process.stderr.write(`${JSON.stringify({ progress: summary })}\n`);
    },
  });
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  return result.ok ? 0 : 1;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
