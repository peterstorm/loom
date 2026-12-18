import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createAgyTestEnv } from "../fixtures/agy-test-env";
import {
  AGY_WORKER_AGENT_NAME,
  AGY_WORKER_HOOKS_FILE,
  AGY_WORKER_HOOK_ALLOWED_TOOLS,
  AGY_WORKER_HOOKS_MANIFEST,
  AGY_WORKER_HOOK_SCRIPT_PATH,
  AGY_WORKER_PLUGIN_MANIFEST,
  AGY_WORKER_PLUGIN_NAME,
  AGY_WORKER_READ_ONLY_TOOLS,
  AGY_WORKER_RECEIPT_DIR_ENV,
  AGY_WORKER_RECEIPT_TOKEN_ENV,
  installReadOnlyAgyWorkerBoundary,
  readOnlyAgyWorkerAgentMarkdown,
  readOnlyAgyWorkerHookScript,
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

const HOOK_TOKEN = "a".repeat(64);

const hookScriptPath = (root: string): string =>
  join(root, ".agents", "plugins", AGY_WORKER_PLUGIN_NAME, AGY_WORKER_HOOK_SCRIPT_PATH);

const runHook = (
  root: string,
  input: unknown,
  env: Readonly<Record<string, string>>,
): { status: number | null; stdout: string; stderr: string } => {
  const result = spawnSync(process.execPath, [hookScriptPath(root)], {
    input: typeof input === "string" ? input : JSON.stringify(input),
    env: { ...process.env, ...env },
    encoding: "utf8",
  });
  if (result.error) throw result.error;
  return { status: result.status, stdout: result.stdout.trim(), stderr: result.stderr };
};

const receiptEvents = (receiptDir: string): ReadonlyArray<Record<string, unknown>> => {
  const raw = readFileSync(join(receiptDir, "receipt.jsonl"), "utf8");
  return raw.trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
};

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
    expect(markdown).toContain("hooks:\n  - ../hooks.json");
    expect(markdown).toContain("commandExecutionPolicy: off");
    for (const excluded of EXCLUDED_TOOLS) {
      expect(markdown).not.toContain(`  - ${excluded}`);
    }
    expect(markdown).not.toContain("  - finish");
  });

  it("declares finish only for structured-output spawns", () => {
    const withoutFinish = readOnlyAgyWorkerAgentMarkdown();
    const withFinish = readOnlyAgyWorkerAgentMarkdown({ includeFinish: true });
    expect(withoutFinish).not.toContain("  - finish");
    expect(withFinish).toContain("  - finish");
    for (const excluded of EXCLUDED_TOOLS) {
      expect(withFinish).not.toContain(`  - ${excluded}`);
    }
    const root = tempDir();
    installReadOnlyAgyWorkerBoundary(root, { includeFinish: true });
    const agentPath = join(root, ".agents", "plugins", AGY_WORKER_PLUGIN_NAME, "agents", `${AGY_WORKER_AGENT_NAME}.md`);
    expect(readFileSync(agentPath, "utf8")).toBe(withFinish);
  });

  it("installs the trusted plugin, hooks, hook script and read-only agent under the worktree .agents/plugins", () => {
    const root = tempDir();
    installReadOnlyAgyWorkerBoundary(root);
    const pluginDir = join(root, ".agents", "plugins", AGY_WORKER_PLUGIN_NAME);
    const pluginPath = join(pluginDir, "plugin.json");
    const hooksPath = join(pluginDir, AGY_WORKER_HOOKS_FILE);
    const hookScriptPath = join(pluginDir, AGY_WORKER_HOOK_SCRIPT_PATH);
    const agentPath = join(pluginDir, "agents", `${AGY_WORKER_AGENT_NAME}.md`);
    expect(existsSync(pluginPath)).toBe(true);
    expect(existsSync(hooksPath)).toBe(true);
    expect(existsSync(hookScriptPath)).toBe(true);
    expect(existsSync(agentPath)).toBe(true);
    const manifest: unknown = JSON.parse(readFileSync(pluginPath, "utf8"));
    expect(manifest).toMatchObject(AGY_WORKER_PLUGIN_MANIFEST);
    const hooks: unknown = JSON.parse(readFileSync(hooksPath, "utf8"));
    expect(hooks).toEqual(AGY_WORKER_HOOKS_MANIFEST);
    expect(readFileSync(hookScriptPath, "utf8")).toBe(readOnlyAgyWorkerHookScript());
    expect(readFileSync(agentPath, "utf8")).toBe(readOnlyAgyWorkerAgentMarkdown());
    expect(existsSync(join(pluginDir, "agents", "..", "hooks.json"))).toBe(true);
  });

  it("hook denies tools outside the read-only allowlist and writes the lifecycle receipt", () => {
    const root = tempDir();
    const receiptDir = tempDir();
    installReadOnlyAgyWorkerBoundary(root);
    const env = {
      [AGY_WORKER_RECEIPT_DIR_ENV]: receiptDir,
      [AGY_WORKER_RECEIPT_TOKEN_ENV]: HOOK_TOKEN,
    };
    const start = runHook(root, { hookEventName: "SessionStart", conversationId: "conv-hook" }, env);
    expect(start).toMatchObject({ status: 0, stdout: "{}" });
    const denied = runHook(root, {
      hookEventName: "PreToolUse",
      conversationId: "conv-hook",
      toolCall: { name: "write_file", args: { Path: "/tmp/out", Content: "x" } },
    }, env);
    const denial = JSON.parse(denied.stdout) as { decision?: string; reason?: string };
    expect(denial.decision).toBe("deny");
    expect(denial.reason).toContain("LOOM_AGY_WORKER_POLICY_DENY");
    expect(denial.reason).toContain("write_file");
    const allowed = runHook(root, {
      hookEventName: "PreToolUse",
      conversationId: "conv-hook",
      toolCall: { name: "read_file", args: { Path: "/tmp/in" } },
    }, env);
    expect(allowed).toMatchObject({ status: 0, stdout: "{}" });
    const post = runHook(root, {
      hookEventName: "PostToolUse",
      conversationId: "conv-hook",
      toolCall: { name: "read_file", args: { Path: "/tmp/in" } },
      result: "ok",
      error: "",
    }, env);
    expect(post).toMatchObject({ status: 0, stdout: "{}" });
    const stop = runHook(root, { hookEventName: "Stop", conversationId: "conv-hook" }, env);
    expect(stop).toMatchObject({ status: 0, stdout: "{}" });
    const records = receiptEvents(receiptDir);
    expect(records.map((record) => record.event)).toEqual([
      "SessionStart",
      "PreToolUse",
      "PreToolUse",
      "PostToolUse",
      "Stop",
    ]);
    expect(records[1]).toMatchObject({
      token: HOOK_TOKEN,
      conversationId: "conv-hook",
      toolName: "write_file",
      policy: "deny",
    });
    expect(records[2]).toMatchObject({ token: HOOK_TOKEN, toolName: "read_file", policy: "allow" });
    expect(records[3]).toMatchObject({ token: HOOK_TOKEN, toolName: "read_file", error: null });
  });

  it("hook allows finish for structured-output runs while the agent does not declare it", () => {
    const root = tempDir();
    const receiptDir = tempDir();
    installReadOnlyAgyWorkerBoundary(root);
    const hookResult = runHook(root, {
      hookEventName: "PreToolUse",
      conversationId: "conv-finish",
      toolCall: { name: "finish", args: {} },
    }, {
      [AGY_WORKER_RECEIPT_DIR_ENV]: receiptDir,
      [AGY_WORKER_RECEIPT_TOKEN_ENV]: HOOK_TOKEN,
    });
    expect(hookResult).toMatchObject({ status: 0, stdout: "{}" });
    expect(AGY_WORKER_HOOK_ALLOWED_TOOLS).toContain("finish");
    expect(AGY_WORKER_READ_ONLY_TOOLS).not.toContain("finish");
    expect(receiptEvents(receiptDir)[0]).toMatchObject({ event: "PreToolUse", toolName: "finish", policy: "allow" });
  });

  it("denies PreToolUse when the receipt environment is missing", () => {
    const root = tempDir();
    installReadOnlyAgyWorkerBoundary(root);
    const result = runHook(root, {
      hookEventName: "PreToolUse",
      conversationId: "conv-missing-env",
      toolCall: { name: "read_file" },
    }, { [AGY_WORKER_RECEIPT_DIR_ENV]: "", [AGY_WORKER_RECEIPT_TOKEN_ENV]: "" });
    expect(result.status).toBe(0);
    const denial = JSON.parse(result.stdout) as { decision?: string; reason?: string };
    expect(denial.decision).toBe("deny");
    expect(denial.reason).toContain("worker hook failed");
  });

  it("records a HookError for an invalid payload instead of denying an unknown event", () => {
    const root = tempDir();
    const receiptDir = tempDir();
    installReadOnlyAgyWorkerBoundary(root);
    const env = {
      [AGY_WORKER_RECEIPT_DIR_ENV]: receiptDir,
      [AGY_WORKER_RECEIPT_TOKEN_ENV]: HOOK_TOKEN,
    };
    const result = runHook(root, "not-json", env);
    expect(result).toMatchObject({ status: 0, stdout: "{}" });
    const records = receiptEvents(receiptDir);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ event: "HookError", token: HOOK_TOKEN, conversationId: null });
    expect(records[0]?.message).toContain("not valid JSON");
  });

  it("refuses a non-directory .agents path instead of installing through it", () => {
    const root = tempDir();
    symlinkSync(tempDir(), join(root, ".agents"));
    expect(() => installReadOnlyAgyWorkerBoundary(root)).toThrow(/non-directory .*\.agents/u);
  });
});
