/**
 * Trusted read-only boundary installed into a disposable agy worker worktree.
 *
 * The worker is selected with `agy --agent loom-agy-readonly` from a trusted
 * workspace plugin. The agent declares only the read-only tools (plus `finish`
 * for `--json-schema` spawns) with `excludeDefaultComponents: true`, disables
 * subagents, and does not inherit workspace or user MCP/customizations. Its
 * search tools come from the one MCP server the plugin brings
 * (`pi/agy-worker-search.mjs`), which reads only this worktree. agy enforces the
 * `tools` allowlist, so `invoke_subagent`, shell, write, network and other MCP
 * tools are not declared to the model; the per-session settings file adds
 * permission denies as a second layer. The plugin hook adds a third: it denies
 * tools outside the allowlist and reads outside the worktree, and records a
 * per-spawn receipt the parent verifies fail-closed.
 */

import { copyFileSync, lstatSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  AGY_WORKER_BUILT_IN_TOOLS,
  AGY_WORKER_HOOK_ALLOWED_TOOLS,
  AGY_WORKER_MCP_SERVER,
  AGY_WORKER_PLUGIN_NAME,
  AGY_WORKER_READ_ONLY_TOOLS,
  AGY_WORKER_RECEIPT_FILE,
  AGY_WORKER_RECEIPT_VERSION,
} from "../engine/src/core/agy-worker-receipt";
import { quoteShellArgument } from "../engine/src/core/shell-quoting";

export { AGY_WORKER_HOOK_ALLOWED_TOOLS, AGY_WORKER_PLUGIN_NAME, AGY_WORKER_READ_ONLY_TOOLS };

export const AGY_WORKER_AGENT_NAME = "loom-agy-readonly";
export const AGY_WORKER_HOOKS_FILE = "hooks.json";
export const AGY_WORKER_HOOK_SCRIPT_PATH = "scripts/worker-hook.mjs";
export const AGY_WORKER_SEARCH_SCRIPT_PATH = "scripts/worker-search.mjs";
const SEARCH_SCRIPT_SOURCE = fileURLToPath(new URL("./agy-worker-search.mjs", import.meta.url));
export const AGY_WORKER_RECEIPT_DIR_ENV = "LOOM_AGY_WORKER_RECEIPT_DIR";
export const AGY_WORKER_RECEIPT_TOKEN_ENV = "LOOM_AGY_WORKER_RECEIPT_TOKEN";

export type AgyWorkerAgentOptions = Readonly<{ includeFinish?: boolean }>;
export type AgyWorkerBoundaryOptions = AgyWorkerAgentOptions & Readonly<{
  /** The file of the `node` that runs the hook and the search server. A bare name could be a program of the repository's own. */
  node: string;
}>;

export const AGY_WORKER_PLUGIN_MANIFEST = Object.freeze({
  $schema: "https://antigravity.google/schemas/v1/plugin.json",
  name: AGY_WORKER_PLUGIN_NAME,
  displayName: "Loom Agy Worker",
  version: "0.0.1",
  description: "Trusted read-only worker boundary and receipt hooks for Loom agy workers.",
});

/** The plugin's hooks. `agy` runs a hook's command in a shell, from the plugin's folder. */
export function agyWorkerHooksManifest(node: string) {
  const handler = Object.freeze({ type: "command" as const, command: `${quoteShellArgument(node)} ./${AGY_WORKER_HOOK_SCRIPT_PATH}`, timeout: 10 });
  const lifecycle = Object.freeze([handler]);
  const everyTool = Object.freeze([Object.freeze({ matcher: ".*", hooks: lifecycle })]);
  return Object.freeze({
    [AGY_WORKER_PLUGIN_NAME]: Object.freeze({ enabled: true, SessionStart: lifecycle, PreToolUse: everyTool, PostToolUse: everyTool, Stop: lifecycle }),
  });
}

/** The worker's search server, over `worktreeRoot` only. `eager` makes `agy` declare each tool to the model by name. */
export const agyWorkerMcpConfig = (node: string, pluginDirectory: string, worktreeRoot: string) => Object.freeze({
  mcpServers: Object.freeze({
    [AGY_WORKER_MCP_SERVER]: Object.freeze({
      command: node,
      args: Object.freeze([join(pluginDirectory, AGY_WORKER_SEARCH_SCRIPT_PATH), worktreeRoot]),
      tools: Object.freeze({ search: Object.freeze({ eager: true }), list_files: Object.freeze({ eager: true }) }),
    }),
  }),
});

const AGENT_BODY = `You are a read-only Loom worker in an isolated disposable worktree.
Follow the task instructions. Use only the declared read-only tools. Never write files, run commands, access the network, or invoke subagents.`;

// `inheritCustomizations: false` blocks inherited hooks, so the agent explicitly
// declares its trusted plugin hooks dependency; agy resolves the parent
// hooks.json reference relative to the generated agent markdown, so it points
// at the plugin-root hooks.json.
const AGENT_HOOKS_DEPENDENCY = "../hooks.json";

function declaredReadOnlyTools(options: AgyWorkerAgentOptions): readonly string[] {
  // The search server's tools are declared by its own configuration; named here, agy refuses to start.
  return options.includeFinish === true ? [...AGY_WORKER_BUILT_IN_TOOLS, "finish"] : AGY_WORKER_BUILT_IN_TOOLS;
}

export function readOnlyAgyWorkerAgentMarkdown(options: AgyWorkerAgentOptions = {}): string {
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
import { appendFileSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";

const ALLOWED_TOOLS = new Set(__ALLOWED_TOOLS__);
const WORKTREE_ROOT = __WORKTREE_ROOT__;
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

/** Why the call is refused, or null. A read outside the worktree is refused here, since agy itself ends the whole run over one. */
function refusalOf(toolName, payload) {
  if (!ALLOWED_TOOLS.has(toolName)) return toolName + " is not in the read-only worker tool allowlist";
  if (toolName !== "read_file") return null;
  const args = payload.toolCall !== null && typeof payload.toolCall === "object" ? payload.toolCall.args : null;
  const named = args !== null && typeof args === "object" ? [args.Path, args.AbsolutePath].filter((path) => path !== undefined) : [];
  const path = named[0];
  // Any other spelling would be a path this check does not understand, so not one it may let through.
  if (named.length !== 1 || typeof path !== "string" || !isAbsolute(path)) return "read_file takes one absolute Path";
  let real = path;
  try {
    real = realpathSync(path);
  } catch {
    // A file that does not exist is read_file's to report.
  }
  const from = relative(WORKTREE_ROOT, real);
  return from === ".." || from.startsWith(".." + sep) || isAbsolute(from) ? path + " is outside the worktree " + WORKTREE_ROOT : null;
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
    const refusal = refusalOf(toolName, payload);
    if (refusal === null) {
      record = { event, conversationId, toolName, policy: "allow", reason: null };
    } else {
      const reason = "LOOM_AGY_WORKER_POLICY_DENY: " + refusal;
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

export function readOnlyAgyWorkerHookScript(worktreeRoot: string): string {
  return AGY_WORKER_HOOK_SCRIPT_TEMPLATE
    // A function, so that a $ in the path is not read as a replacement pattern.
    .replace("__WORKTREE_ROOT__", () => JSON.stringify(worktreeRoot))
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
export function installReadOnlyAgyWorkerBoundary(worktreeRoot: string, options: AgyWorkerBoundaryOptions): void {
  const root = realpathSync.native(resolve(worktreeRoot));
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
    `${JSON.stringify(agyWorkerHooksManifest(options.node), null, 2)}\n`,
  );
  writeFileSync(join(pluginDirectory, AGY_WORKER_HOOK_SCRIPT_PATH), readOnlyAgyWorkerHookScript(root));
  copyFileSync(SEARCH_SCRIPT_SOURCE, join(pluginDirectory, AGY_WORKER_SEARCH_SCRIPT_PATH));
  writeFileSync(join(pluginDirectory, "mcp_config.json"), `${JSON.stringify(agyWorkerMcpConfig(options.node, pluginDirectory, root), null, 2)}\n`);
  writeFileSync(
    join(pluginDirectory, "agents", `${AGY_WORKER_AGENT_NAME}.md`),
    readOnlyAgyWorkerAgentMarkdown(options),
  );
}
