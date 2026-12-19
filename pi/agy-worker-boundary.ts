/**
 * Trusted read-only boundary installed into a disposable agy worker worktree.
 *
 * The worker is selected with `agy --agent loom-agy-readonly` from a trusted
 * workspace plugin. The agent declares only the read-only tools (plus `finish`
 * for `--json-schema` spawns) with
 * `excludeDefaultComponents: true`, disables subagents, and does not inherit
 * workspace or user MCP/customizations. agy enforces the `tools` allowlist, so
 * `invoke_subagent`, shell, write, network and MCP tools are not declared to
 * the model; the per-session settings file adds permission denies as a second
 * layer. The plugin hook adds a third layer: it denies tools outside the
 * allowlist and records a per-spawn receipt the parent verifies fail-closed.
 */

import { lstatSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  AGY_WORKER_HOOK_ALLOWED_TOOLS,
  AGY_WORKER_READ_ONLY_TOOLS,
  AGY_WORKER_RECEIPT_FILE,
  AGY_WORKER_RECEIPT_VERSION,
} from "../engine/src/core/agy-worker-receipt";

export { AGY_WORKER_HOOK_ALLOWED_TOOLS, AGY_WORKER_READ_ONLY_TOOLS };

export const AGY_WORKER_PLUGIN_NAME = "loom-agy-worker";
export const AGY_WORKER_AGENT_NAME = "loom-agy-readonly";
export const AGY_WORKER_HOOKS_FILE = "hooks.json";
export const AGY_WORKER_HOOK_SCRIPT_PATH = "scripts/worker-hook.mjs";
export const AGY_WORKER_RECEIPT_DIR_ENV = "LOOM_AGY_WORKER_RECEIPT_DIR";
export const AGY_WORKER_RECEIPT_TOKEN_ENV = "LOOM_AGY_WORKER_RECEIPT_TOKEN";

export type AgyWorkerBoundaryOptions = Readonly<{ includeFinish?: boolean }>;

export const AGY_WORKER_PLUGIN_MANIFEST = Object.freeze({
  $schema: "https://antigravity.google/schemas/v1/plugin.json",
  name: AGY_WORKER_PLUGIN_NAME,
  displayName: "Loom Agy Worker",
  version: "0.0.1",
  description: "Trusted read-only worker boundary and receipt hooks for Loom agy workers.",
});

const HOOK_COMMAND = `node ./${AGY_WORKER_HOOK_SCRIPT_PATH}`;
const HOOK_HANDLER = Object.freeze({ type: "command" as const, command: HOOK_COMMAND, timeout: 10 });
const LIFECYCLE_HOOKS = Object.freeze([HOOK_HANDLER]);
const TOOL_HOOK = Object.freeze({ matcher: ".*", hooks: Object.freeze([HOOK_HANDLER]) });

export const AGY_WORKER_HOOKS_MANIFEST = Object.freeze({
  [AGY_WORKER_PLUGIN_NAME]: Object.freeze({
    enabled: true,
    SessionStart: LIFECYCLE_HOOKS,
    PreToolUse: Object.freeze([TOOL_HOOK]),
    PostToolUse: Object.freeze([TOOL_HOOK]),
    Stop: LIFECYCLE_HOOKS,
  }),
});

const AGENT_BODY = `You are a read-only Loom worker in an isolated disposable worktree.
Follow the task instructions. Use only the declared read-only tools. Never write files, run commands, access the network or MCP, or invoke subagents.`;

// `inheritCustomizations: false` blocks inherited hooks, so the agent explicitly
// declares its trusted plugin hooks dependency; agy resolves the parent
// hooks.json reference relative to the generated agent markdown, so it points
// at the plugin-root hooks.json.
const AGENT_HOOKS_DEPENDENCY = "../hooks.json";

function declaredReadOnlyTools(options: AgyWorkerBoundaryOptions): readonly string[] {
  return options.includeFinish === true ? AGY_WORKER_HOOK_ALLOWED_TOOLS : AGY_WORKER_READ_ONLY_TOOLS;
}

export function readOnlyAgyWorkerAgentMarkdown(options: AgyWorkerBoundaryOptions = {}): string {
  const tools = declaredReadOnlyTools(options).map((tool) => `  - ${tool}`).join("\n");
  return [
    "---",
    `name: ${AGY_WORKER_AGENT_NAME}`,
    "description: Read-only Loom worker boundary",
    "tools:",
    tools,
    "excludeDefaultComponents: true",
    "mainAgent: true",
    "subagent: false",
    "inheritCustomizations: false",
    "inheritMcp: false",
    "hooks:",
    `  - ${AGENT_HOOKS_DEPENDENCY}`,
    "commandExecutionPolicy: off",
    "model: inherit",
    "---",
    "",
    AGENT_BODY,
    "",
  ].join("\n");
}

const AGY_WORKER_HOOK_SCRIPT_TEMPLATE = `#!/usr/bin/env node
import { appendFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

const ALLOWED_TOOLS = new Set(__ALLOWED_TOOLS__);
const RECEIPT_DIR = process.env.__RECEIPT_DIR_ENV__ ?? "";
const RECEIPT_TOKEN = process.env.__RECEIPT_TOKEN_ENV__ ?? "";
const RECEIPT_FILE = __RECEIPT_FILE__;
const RECEIPT_VERSION = __RECEIPT_VERSION__;

function emit(value) {
  process.stdout.write(JSON.stringify(value) + "\\n");
}

function conversationIdOf(payload) {
  return payload !== null && typeof payload === "object" && typeof payload.conversationId === "string"
    ? payload.conversationId
    : null;
}

function receiptPath() {
  return join(RECEIPT_DIR, RECEIPT_FILE);
}

function append(record) {
  if (RECEIPT_DIR.length === 0 || RECEIPT_TOKEN.length === 0) {
    throw new Error("worker receipt environment is missing");
  }
  appendFileSync(
    receiptPath(),
    JSON.stringify({ version: RECEIPT_VERSION, token: RECEIPT_TOKEN, ...record }) + "\\n",
    { encoding: "utf8", mode: 0o600 },
  );
}

function removeReceiptAfterAppendFailure() {
  if (RECEIPT_DIR.length === 0) return;
  try {
    rmSync(receiptPath(), { recursive: true, force: true });
  } catch {
    // Removal is best effort; the parent still fails closed when no valid receipt remains.
  }
}

function toolNameOf(payload) {
  const toolCall = payload !== null && typeof payload === "object" ? payload.toolCall : null;
  const callName = toolCall !== null && typeof toolCall === "object" ? toolCall.name : null;
  if (typeof callName === "string" && callName.length > 0) return callName;
  const legacyName = payload !== null && typeof payload === "object" ? payload.tool_name : null;
  return typeof legacyName === "string" ? legacyName : "";
}

function handle(event, payload) {
  const conversationId = conversationIdOf(payload);
  let record;
  let response = {};
  if (event === "SessionStart" || event === "Stop") {
    record = { event, conversationId };
  } else if (event === "PreToolUse") {
    const toolName = toolNameOf(payload);
    if (toolName.length === 0) throw new Error("PreToolUse payload is missing a tool name");
    if (ALLOWED_TOOLS.has(toolName)) {
      record = { event, conversationId, toolName, policy: "allow", reason: null };
    } else {
      const reason = "LOOM_AGY_WORKER_POLICY_DENY: " + toolName + " is not in the read-only worker tool allowlist";
      record = { event, conversationId, toolName, policy: "deny", reason };
      response = { decision: "deny", reason };
    }
  } else if (event === "PostToolUse") {
    const toolName = toolNameOf(payload);
    if (toolName.length === 0) throw new Error("PostToolUse payload is missing a tool name");
    const errorText = typeof payload.error === "string" && payload.error.length > 0 ? payload.error : null;
    record = { event, conversationId, toolName, error: errorText };
  } else {
    throw new Error("unexpected hook event " + JSON.stringify(event));
  }
  append(record);
  emit(response);
}

let payload = null;
let parseError = null;
try {
  const parsed = JSON.parse(readFileSync(0, "utf8"));
  payload = parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  if (payload === null) parseError = "hook payload is not a JSON object";
} catch {
  parseError = "hook payload is not valid JSON";
}
const event = payload !== null && typeof payload.hookEventName === "string" ? payload.hookEventName : "";

try {
  if (parseError !== null) throw new Error(parseError);
  handle(event, payload);
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  try {
    append({ event: "HookError", conversationId: payload === null ? null : conversationIdOf(payload), message });
  } catch {
    removeReceiptAfterAppendFailure();
  }
  if (event === "PreToolUse") {
    emit({ decision: "deny", reason: "LOOM_AGY_WORKER_POLICY_DENY: worker hook failed" });
  } else {
    emit({});
  }
}
`;

export function readOnlyAgyWorkerHookScript(): string {
  return AGY_WORKER_HOOK_SCRIPT_TEMPLATE
    .replace("__ALLOWED_TOOLS__", JSON.stringify(AGY_WORKER_HOOK_ALLOWED_TOOLS))
    .replace("__RECEIPT_DIR_ENV__", AGY_WORKER_RECEIPT_DIR_ENV)
    .replace("__RECEIPT_TOKEN_ENV__", AGY_WORKER_RECEIPT_TOKEN_ENV)
    .replace("__RECEIPT_FILE__", JSON.stringify(AGY_WORKER_RECEIPT_FILE))
    .replace("__RECEIPT_VERSION__", String(AGY_WORKER_RECEIPT_VERSION));
}

function assertDirectoryOrAbsent(path: string): void {
  try {
    const stat = lstatSync(path);
    if (!stat.isDirectory()) {
      throw new Error(`refusing to install read-only agy worker boundary into non-directory ${path}`);
    }
  } catch (error: unknown) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return;
    throw error;
  }
}

/** Install the trusted read-only plugin and agent into a disposable worktree root. */
export function installReadOnlyAgyWorkerBoundary(worktreeRoot: string, options: AgyWorkerBoundaryOptions = {}): void {
  const root = resolve(worktreeRoot);
  const agentsDirectory = join(root, ".agents");
  const pluginsDirectory = join(agentsDirectory, "plugins");
  const pluginDirectory = join(pluginsDirectory, AGY_WORKER_PLUGIN_NAME);
  assertDirectoryOrAbsent(agentsDirectory);
  assertDirectoryOrAbsent(pluginsDirectory);
  rmSync(pluginDirectory, { recursive: true, force: true });
  mkdirSync(join(pluginDirectory, "agents"), { recursive: true });
  mkdirSync(join(pluginDirectory, "scripts"), { recursive: true });
  writeFileSync(join(pluginDirectory, "plugin.json"), `${JSON.stringify(AGY_WORKER_PLUGIN_MANIFEST, null, 2)}\n`);
  writeFileSync(
    join(pluginDirectory, AGY_WORKER_HOOKS_FILE),
    `${JSON.stringify(AGY_WORKER_HOOKS_MANIFEST, null, 2)}\n`,
  );
  writeFileSync(join(pluginDirectory, AGY_WORKER_HOOK_SCRIPT_PATH), readOnlyAgyWorkerHookScript());
  writeFileSync(
    join(pluginDirectory, "agents", `${AGY_WORKER_AGENT_NAME}.md`),
    readOnlyAgyWorkerAgentMarkdown(options),
  );
}
