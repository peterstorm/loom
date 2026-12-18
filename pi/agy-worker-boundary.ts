/**
 * Trusted read-only boundary installed into a disposable agy worker worktree.
 *
 * The worker is selected with `agy --agent loom-agy-readonly` from a trusted
 * workspace plugin. The agent declares only read-only tools with
 * `excludeDefaultComponents: true`, disables subagents, and does not inherit
 * workspace or user MCP/customizations. agy enforces the `tools` allowlist, so
 * `invoke_subagent`, shell, write, network and MCP tools are not declared to
 * the model; the per-session settings file adds permission denies as a second
 * layer.
 */

import { lstatSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

export const AGY_WORKER_PLUGIN_NAME = "loom-agy-worker";
export const AGY_WORKER_AGENT_NAME = "loom-agy-readonly";

export const AGY_WORKER_READ_ONLY_TOOLS = Object.freeze([
  "read_file",
  "list_dir",
  "find_by_name",
  "grep_search",
  "finish",
] as const);

export const AGY_WORKER_PLUGIN_MANIFEST = Object.freeze({
  $schema: "https://antigravity.google/schemas/v1/plugin.json",
  name: AGY_WORKER_PLUGIN_NAME,
  displayName: "Loom Agy Worker",
  version: "0.0.1",
  description: "Trusted read-only worker boundary for Loom agy workers.",
});

const AGENT_BODY = `You are a read-only Loom worker in an isolated disposable worktree.
Follow the task instructions. Use only the declared read-only tools. Never write files, run commands, access the network or MCP, or invoke subagents.`;

export function readOnlyAgyWorkerAgentMarkdown(): string {
  const tools = AGY_WORKER_READ_ONLY_TOOLS.map((tool) => `  - ${tool}`).join("\n");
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
    "commandExecutionPolicy: off",
    "model: inherit",
    "---",
    "",
    AGENT_BODY,
    "",
  ].join("\n");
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
export function installReadOnlyAgyWorkerBoundary(worktreeRoot: string): void {
  const root = resolve(worktreeRoot);
  const agentsDirectory = join(root, ".agents");
  const pluginsDirectory = join(agentsDirectory, "plugins");
  const pluginDirectory = join(pluginsDirectory, AGY_WORKER_PLUGIN_NAME);
  assertDirectoryOrAbsent(agentsDirectory);
  assertDirectoryOrAbsent(pluginsDirectory);
  rmSync(pluginDirectory, { recursive: true, force: true });
  mkdirSync(join(pluginDirectory, "agents"), { recursive: true });
  writeFileSync(join(pluginDirectory, "plugin.json"), `${JSON.stringify(AGY_WORKER_PLUGIN_MANIFEST, null, 2)}\n`);
  writeFileSync(
    join(pluginDirectory, "agents", `${AGY_WORKER_AGENT_NAME}.md`),
    readOnlyAgyWorkerAgentMarkdown(),
  );
}
