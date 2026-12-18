import { existsSync, readFileSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createAgyTestEnv } from "../fixtures/agy-test-env";
import {
  AGY_WORKER_AGENT_NAME,
  AGY_WORKER_PLUGIN_MANIFEST,
  AGY_WORKER_PLUGIN_NAME,
  AGY_WORKER_READ_ONLY_TOOLS,
  installReadOnlyAgyWorkerBoundary,
  readOnlyAgyWorkerAgentMarkdown,
} from "../../../pi/agy-worker-boundary";

const env = createAgyTestEnv();
const tempDir = (): string => env.tempDir();

afterEach(() => env.cleanup());

const EXCLUDED_TOOLS = [
  "write_file",
  "edit_file",
  "run_command",
  "invoke_subagent",
  "define_subagent",
  "manage_subagents",
  "call_mcp_tool",
  "ask_question",
] as const;

describe("read-only agy worker boundary", () => {
  it("declares only read-only tools and disables default components and subagents", () => {
    const markdown = readOnlyAgyWorkerAgentMarkdown();
    expect(markdown).toContain(`name: ${AGY_WORKER_AGENT_NAME}`);
    for (const tool of AGY_WORKER_READ_ONLY_TOOLS) {
      expect(markdown).toContain(`  - ${tool}`);
    }
    expect(markdown).toContain("excludeDefaultComponents: true");
    expect(markdown).toContain("mainAgent: true");
    expect(markdown).toContain("subagent: false");
    expect(markdown).toContain("inheritCustomizations: false");
    expect(markdown).toContain("inheritMcp: false");
    expect(markdown).toContain("commandExecutionPolicy: off");
    for (const excluded of EXCLUDED_TOOLS) {
      expect(markdown).not.toContain(`  - ${excluded}`);
    }
  });

  it("installs the trusted plugin and read-only agent under the worktree .agents/plugins", () => {
    const root = tempDir();
    installReadOnlyAgyWorkerBoundary(root);
    const pluginDir = join(root, ".agents", "plugins", AGY_WORKER_PLUGIN_NAME);
    const pluginPath = join(pluginDir, "plugin.json");
    const agentPath = join(pluginDir, "agents", `${AGY_WORKER_AGENT_NAME}.md`);
    expect(existsSync(pluginPath)).toBe(true);
    expect(existsSync(agentPath)).toBe(true);
    const manifest: unknown = JSON.parse(readFileSync(pluginPath, "utf8"));
    expect(manifest).toMatchObject(AGY_WORKER_PLUGIN_MANIFEST);
    expect(readFileSync(agentPath, "utf8")).toBe(readOnlyAgyWorkerAgentMarkdown());
  });

  it("refuses a non-directory .agents path instead of installing through it", () => {
    const root = tempDir();
    symlinkSync(tempDir(), join(root, ".agents"));
    expect(() => installReadOnlyAgyWorkerBoundary(root)).toThrow(/non-directory .*\.agents/u);
  });
});
