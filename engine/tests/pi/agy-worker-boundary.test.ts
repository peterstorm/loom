import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AGY_WORKER_RECEIPT_FILE, verifyAgyWorkerReceipt } from "../../src/core/agy-worker-receipt";
import { createAgyTestEnv } from "../fixtures/agy-test-env";
import {
  AGY_WORKER_AGENT_NAME,
  AGY_WORKER_HOOKS_FILE,
  AGY_WORKER_HOOK_ALLOWED_TOOLS,
  AGY_WORKER_HOOK_SCRIPT_PATH,
  AGY_WORKER_PLUGIN_MANIFEST,
  AGY_WORKER_PLUGIN_NAME,
  AGY_WORKER_READ_ONLY_TOOLS,
  AGY_WORKER_RECEIPT_DIR_ENV,
  AGY_WORKER_RECEIPT_TOKEN_ENV,
  agyWorkerHooksManifest,
  installReadOnlyAgyWorkerBoundary,
  readOnlyAgyWorkerAgentMarkdown,
  readOnlyAgyWorkerHookScript,
} from "../../../pi/agy-worker-boundary";

const env = createAgyTestEnv();
const tempDir = (): string => env.tempDir();

const NODE = process.execPath;
const install = (root: string, options: Readonly<{ includeFinish?: boolean }> = {}): void => installReadOnlyAgyWorkerBoundary(root, { node: NODE, ...options });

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
const HOOK_EVENTS = ["SessionStart", "PreToolUse", "PostToolUse", "Stop"] as const;
const KNOWN_HOOK_EVENTS: ReadonlySet<string> = new Set(HOOK_EVENTS);

const pluginDirOf = (root: string): string =>
  join(root, ".agents", "plugins", AGY_WORKER_PLUGIN_NAME);

const receiptEnv = (receiptDir: string): Readonly<Record<string, string>> => ({
  [AGY_WORKER_RECEIPT_DIR_ENV]: receiptDir,
  [AGY_WORKER_RECEIPT_TOKEN_ENV]: HOOK_TOKEN,
});

type HookCommand = Readonly<{ cwd: string; args: readonly string[] }>;

const hookCommandFor = (root: string, event: string): HookCommand => {
  const pluginDir = pluginDirOf(root);
  const hooksPath = join(pluginDir, AGY_WORKER_HOOKS_FILE);
  const hooks: unknown = JSON.parse(readFileSync(hooksPath, "utf8"));
  if (typeof hooks !== "object" || hooks === null || Array.isArray(hooks)) {
    throw new Error(`installed ${AGY_WORKER_HOOKS_FILE} is not an object`);
  }
  const plugin = Reflect.get(hooks, AGY_WORKER_PLUGIN_NAME);
  if (typeof plugin !== "object" || plugin === null || Array.isArray(plugin)) {
    throw new Error(`installed ${AGY_WORKER_HOOKS_FILE} has no ${AGY_WORKER_PLUGIN_NAME} plugin entry`);
  }
  const entries = Reflect.get(plugin, event);
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new Error(`installed ${AGY_WORKER_HOOKS_FILE} has no ${event} hook entries`);
  }
  const commands: string[] = [];
  for (const entry of entries) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) continue;
    const direct = Reflect.get(entry, "command");
    if (typeof direct === "string" && direct.length > 0) commands.push(direct);
    const nested = Reflect.get(entry, "hooks");
    if (!Array.isArray(nested)) continue;
    for (const handler of nested) {
      if (typeof handler !== "object" || handler === null || Array.isArray(handler)) continue;
      const command = Reflect.get(handler, "command");
      if (typeof command === "string" && command.length > 0) commands.push(command);
    }
  }
  if (commands.length === 0) {
    throw new Error(`installed ${AGY_WORKER_HOOKS_FILE} ${event} has no command handler`);
  }
  const unique = new Set(commands);
  if (unique.size !== 1) {
    throw new Error(`installed ${AGY_WORKER_HOOKS_FILE} ${event} wires inconsistent commands`);
  }
  const [command] = unique;
  const program = `'${NODE}' `;
  const args = (command ?? "").startsWith(program) ? (command ?? "").slice(program.length).trim().split(/\s+/u) : [];
  if (args.length === 0) {
    throw new Error(`installed ${AGY_WORKER_HOOKS_FILE} ${event} command is not a node script: ${command ?? ""}`);
  }
  for (const arg of args) {
    const scriptPath = resolve(pluginDir, arg);
    if (!existsSync(scriptPath)) {
      throw new Error(`installed ${AGY_WORKER_HOOKS_FILE} ${event} script does not exist: ${scriptPath}`);
    }
  }
  return Object.freeze({ cwd: pluginDir, args: Object.freeze(args) });
};

const hookEventOf = (input: unknown): string => {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return "SessionStart";
  const event = Reflect.get(input, "hookEventName");
  return typeof event === "string" && KNOWN_HOOK_EVENTS.has(event) ? event : "SessionStart";
};

const runHook = (
  root: string,
  input: unknown,
  hookEnv: Readonly<Record<string, string>>,
): { status: number | null; stdout: string; stderr: string } => {
  const command = hookCommandFor(root, hookEventOf(input));
  const result = spawnSync(process.execPath, [...command.args], {
    cwd: command.cwd,
    input: typeof input === "string" ? input : JSON.stringify(input),
    env: { ...process.env, ...hookEnv },
    encoding: "utf8",
  });
  if (result.error) throw result.error;
  return { status: result.status, stdout: result.stdout.trim(), stderr: result.stderr };
};

const readReceiptText = (receiptDir: string): string =>
  readFileSync(join(receiptDir, AGY_WORKER_RECEIPT_FILE), "utf8");

const receiptEvents = (receiptDir: string): ReadonlyArray<Record<string, unknown>> =>
  readReceiptText(receiptDir).trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);

describe("read-only agy worker boundary", () => {
  it("declares only read-only tools and disables default components and subagents", () => {
    const markdown = readOnlyAgyWorkerAgentMarkdown();
    expect(markdown).toContain(`name: ${AGY_WORKER_AGENT_NAME}`);
    // The search tools come from the plugin's server; agy refuses an agent that also lists them.
    expect(markdown).toContain("tools:\n  - read_file\nexclude");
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
    install(root, { includeFinish: true });
    const agentPath = join(root, ".agents", "plugins", AGY_WORKER_PLUGIN_NAME, "agents", `${AGY_WORKER_AGENT_NAME}.md`);
    expect(readFileSync(agentPath, "utf8")).toBe(withFinish);
  });

  it("installs the trusted plugin, hooks, hook script and read-only agent under the worktree .agents/plugins", () => {
    const root = tempDir();
    install(root);
    const pluginDir = join(root, ".agents", "plugins", AGY_WORKER_PLUGIN_NAME);
    const pluginPath = join(pluginDir, "plugin.json");
    const hooksPath = join(pluginDir, AGY_WORKER_HOOKS_FILE);
    const installedHookScriptPath = join(pluginDir, AGY_WORKER_HOOK_SCRIPT_PATH);
    const agentPath = join(pluginDir, "agents", `${AGY_WORKER_AGENT_NAME}.md`);
    expect(existsSync(pluginPath)).toBe(true);
    expect(existsSync(hooksPath)).toBe(true);
    expect(existsSync(installedHookScriptPath)).toBe(true);
    expect(existsSync(agentPath)).toBe(true);
    const manifest: unknown = JSON.parse(readFileSync(pluginPath, "utf8"));
    expect(manifest).toMatchObject(AGY_WORKER_PLUGIN_MANIFEST);
    const hooks: unknown = JSON.parse(readFileSync(hooksPath, "utf8"));
    expect(hooks).toEqual(agyWorkerHooksManifest(NODE));
    expect(readFileSync(installedHookScriptPath, "utf8")).toBe(readOnlyAgyWorkerHookScript(realpathSync(root)));
    expect(readFileSync(agentPath, "utf8")).toBe(readOnlyAgyWorkerAgentMarkdown());
    expect(existsSync(join(pluginDir, "agents", "..", "hooks.json"))).toBe(true);
    for (const event of HOOK_EVENTS) {
      const command = hookCommandFor(root, event);
      expect(command.cwd).toBe(pluginDir);
      expect(command.args).toHaveLength(1);
      expect(resolve(command.cwd, command.args[0] ?? "")).toBe(installedHookScriptPath);
      expect(existsSync(installedHookScriptPath)).toBe(true);
    }
  });

  it("round-trips installed hook output through the core receipt verifier", () => {
    const root = tempDir();
    const receiptDir = tempDir();
    install(root);
    const hookEnv = receiptEnv(receiptDir);
    const payloads = [
      { hookEventName: "SessionStart", conversationId: "conv-roundtrip" },
      { hookEventName: "PreToolUse", conversationId: "conv-roundtrip", toolCall: { name: "read_file", args: { Path: join(root, "a.ts") } } },
      {
        hookEventName: "PostToolUse",
        conversationId: "conv-roundtrip",
        toolCall: { name: "read_file", args: {} },
        error: "",
      },
      { hookEventName: "Stop", conversationId: "conv-roundtrip" },
    ];
    for (const payload of payloads) {
      expect(runHook(root, payload, hookEnv)).toMatchObject({ status: 0, stdout: "{}" });
    }
    const verified = verifyAgyWorkerReceipt({
      raw: readReceiptText(receiptDir),
      expectedToken: HOOK_TOKEN,
      expectedConversationId: "conv-roundtrip",
      reportedTools: ["read_file"],
    });
    expect(verified.ok).toBe(true);
    if (verified.ok) {
      expect(verified.value.records.map((record) => record.event)).toEqual([
        "SessionStart",
        "PreToolUse",
        "PostToolUse",
        "Stop",
      ]);
    }
  });

  it("hook denies tools outside the read-only allowlist and writes the lifecycle receipt", () => {
    const root = tempDir();
    const receiptDir = tempDir();
    install(root);
    const hookEnv = receiptEnv(receiptDir);
    const start = runHook(root, { hookEventName: "SessionStart", conversationId: "conv-hook" }, hookEnv);
    expect(start).toMatchObject({ status: 0, stdout: "{}" });
    const denied = runHook(root, {
      hookEventName: "PreToolUse",
      conversationId: "conv-hook",
      toolCall: { name: "write_file", args: { Path: "/tmp/out", Content: "x" } },
    }, hookEnv);
    const denial = JSON.parse(denied.stdout) as { decision?: string; reason?: string };
    expect(denial.decision).toBe("deny");
    expect(denial.reason).toContain("LOOM_AGY_WORKER_POLICY_DENY");
    expect(denial.reason).toContain("write_file");
    const allowed = runHook(root, {
      hookEventName: "PreToolUse",
      conversationId: "conv-hook",
      toolCall: { name: "read_file", args: { Path: join(root, "in") } },
    }, hookEnv);
    expect(allowed).toMatchObject({ status: 0, stdout: "{}" });
    const post = runHook(root, {
      hookEventName: "PostToolUse",
      conversationId: "conv-hook",
      toolCall: { name: "read_file", args: { Path: "/tmp/in" } },
      result: "ok",
      error: "",
    }, hookEnv);
    expect(post).toMatchObject({ status: 0, stdout: "{}" });
    const stop = runHook(root, { hookEventName: "Stop", conversationId: "conv-hook" }, hookEnv);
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

  it("hook denies a read outside the worktree, over which agy itself would end the run", () => {
    const root = tempDir();
    const elsewhere = tempDir();
    writeFileSync(join(elsewhere, "secret"), "x");
    writeFileSync(join(root, "in"), "x");
    install(root);
    symlinkSync(join(elsewhere, "secret"), join(root, "link"));
    const hookEnv = receiptEnv(tempDir());
    const decisionOn = (args: unknown): string | undefined => (JSON.parse(runHook(root, {
      hookEventName: "PreToolUse", conversationId: "conv-read", toolCall: { name: "read_file", args },
    }, hookEnv).stdout) as { decision?: string }).decision;
    for (const path of ["/etc/hostname", join(elsewhere, "secret"), join(root, "link"), join(root, "..", "x")]) expect(decisionOn({ Path: path })).toBe("deny");
    for (const args of [{ Path: join(root, "in") }, { AbsolutePath: join(root, "in") }, { Path: join(root, "missing") }]) expect(decisionOn(args)).toBeUndefined();
    // A path the hook cannot read is one it cannot vouch for.
    for (const args of [{ Path: "in" }, { path: "/etc/hostname" }, { Path: join(root, "in"), AbsolutePath: "/etc/hostname" }, { Path: 1 }, {}, null]) expect(decisionOn(args)).toBe("deny");
  });

  it("starts its search server over the worktree and nothing else", () => {
    const root = tempDir();
    install(root);
    const pluginDir = join(root, ".agents", "plugins", AGY_WORKER_PLUGIN_NAME);
    const { mcpServers } = JSON.parse(readFileSync(join(pluginDir, "mcp_config.json"), "utf8")) as { mcpServers: Record<string, { command: string; args: string[] }> };
    expect(mcpServers).toEqual({ loom: { command: NODE, args: [join(pluginDir, "scripts/worker-search.mjs"), root], tools: { search: { eager: true }, list_files: { eager: true } } } });
    writeFileSync(join(root, "a.ts"), "x");
    const listing = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_files", arguments: {} } };
    const { stdout } = spawnSync(mcpServers.loom!.command, mcpServers.loom!.args, { input: `${JSON.stringify(listing)}\n`, encoding: "utf8" });
    // The operator's repository holds no Loom plugin, so the worker is not shown one.
    expect(JSON.parse(stdout)).toMatchObject({ result: { content: [{ text: join(root, "a.ts") }] } });
  });

  it("runs its hook with the node it was given, whatever that path holds and whatever is called node in the folder", () => {
    const root = tempDir();
    const odd = join(tempDir(), "it's $(touch ran) `x`");
    symlinkSync(NODE, odd);
    installReadOnlyAgyWorkerBoundary(root, { node: odd });
    const { [AGY_WORKER_PLUGIN_NAME]: hooks } = agyWorkerHooksManifest(odd);
    const receiptDir = tempDir();
    writeFileSync(join(pluginDirOf(root), "node"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const { status, stdout } = spawnSync("sh", ["-c", hooks!.SessionStart[0]!.command], {
      cwd: pluginDirOf(root), encoding: "utf8", input: JSON.stringify({ hookEventName: "SessionStart", conversationId: "conv-node" }),
      env: { ...process.env, ...receiptEnv(receiptDir), PATH: `.:${process.env.PATH}` },
    });
    expect({ status, stdout: stdout.trim() }).toEqual({ status: 0, stdout: "{}" });
    expect(receiptEvents(receiptDir)).toHaveLength(1);
    expect(existsSync(join(pluginDirOf(root), "ran"))).toBe(false);
  });

  it("hook allows finish for structured-output runs while the agent does not declare it", () => {
    const root = tempDir();
    const receiptDir = tempDir();
    install(root);
    const hookResult = runHook(root, {
      hookEventName: "PreToolUse",
      conversationId: "conv-finish",
      toolCall: { name: "finish", args: {} },
    }, receiptEnv(receiptDir));
    expect(hookResult).toMatchObject({ status: 0, stdout: "{}" });
    expect(AGY_WORKER_HOOK_ALLOWED_TOOLS).toContain("finish");
    expect(AGY_WORKER_READ_ONLY_TOOLS).not.toContain("finish");
    expect(receiptEvents(receiptDir)[0]).toMatchObject({ event: "PreToolUse", toolName: "finish", policy: "allow" });
  });

  it("denies PreToolUse when the receipt environment is missing", () => {
    const root = tempDir();
    install(root);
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
    install(root);
    const result = runHook(root, "not-json", receiptEnv(receiptDir));
    expect(result).toMatchObject({ status: 0, stdout: "{}" });
    const records = receiptEvents(receiptDir);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ event: "HookError", token: HOOK_TOKEN, conversationId: null });
    expect(records[0]?.message).toContain("not valid JSON");
  });

  it("records HookError and fails verification for unknown events and non-object payloads", () => {
    const root = tempDir();
    install(root);
    const payloads: readonly unknown[] = [
      { hookEventName: "Mystery", conversationId: "conv-hook" },
      [],
      null,
    ];
    for (const payload of payloads) {
      const receiptDir = tempDir();
      const result = runHook(root, payload, receiptEnv(receiptDir));
      expect(result).toMatchObject({ status: 0, stdout: "{}" });
      const records = receiptEvents(receiptDir);
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({ event: "HookError", token: HOOK_TOKEN });
      if (typeof payload === "object" && payload !== null && !Array.isArray(payload)) {
        expect(records[0]?.conversationId).toBe("conv-hook");
      } else {
        expect(records[0]?.conversationId).toBeNull();
      }
      const verified = verifyAgyWorkerReceipt({
        raw: readReceiptText(receiptDir),
        expectedToken: HOOK_TOKEN,
        expectedConversationId: "conv-hook",
      reportedTools: [],
      });
      expect(verified.ok).toBe(false);
      if (!verified.ok) expect(verified.error.kind).toBe("hook-error");
    }
  });

  it("records HookError and denies when PreToolUse omits the tool name", () => {
    const root = tempDir();
    const receiptDir = tempDir();
    install(root);
    const result = runHook(root, {
      hookEventName: "PreToolUse",
      conversationId: "conv-hook",
      toolCall: {},
    }, receiptEnv(receiptDir));
    expect(result.status).toBe(0);
    const denial = JSON.parse(result.stdout) as { decision?: string; reason?: string };
    expect(denial.decision).toBe("deny");
    expect(denial.reason).toContain("worker hook failed");
    const records = receiptEvents(receiptDir);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ event: "HookError", token: HOOK_TOKEN, conversationId: "conv-hook" });
    expect(records[0]?.message).toContain("missing a tool name");
    const verified = verifyAgyWorkerReceipt({
      raw: readReceiptText(receiptDir),
      expectedToken: HOOK_TOKEN,
      expectedConversationId: "conv-hook",
      reportedTools: [],
    });
    expect(verified.ok).toBe(false);
    if (!verified.ok) expect(verified.error.kind).toBe("hook-error");
  });

  it("records HookError when PostToolUse omits the tool name", () => {
    const root = tempDir();
    const receiptDir = tempDir();
    install(root);
    const result = runHook(root, {
      hookEventName: "PostToolUse",
      conversationId: "conv-hook",
      toolCall: { name: "" },
    }, receiptEnv(receiptDir));
    expect(result).toMatchObject({ status: 0, stdout: "{}" });
    const records = receiptEvents(receiptDir);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ event: "HookError", token: HOOK_TOKEN, conversationId: "conv-hook" });
    const verified = verifyAgyWorkerReceipt({
      raw: readReceiptText(receiptDir),
      expectedToken: HOOK_TOKEN,
      expectedConversationId: "conv-hook",
      reportedTools: [],
    });
    expect(verified.ok).toBe(false);
    if (!verified.ok) expect(verified.error.kind).toBe("hook-error");
  });

  it("removes the receipt when appending fails so verification fails closed", () => {
    const root = tempDir();
    const receiptDir = tempDir();
    install(root);
    mkdirSync(join(receiptDir, AGY_WORKER_RECEIPT_FILE), { recursive: true });
    const result = runHook(root, {
      hookEventName: "SessionStart",
      conversationId: "conv-append-failure",
    }, receiptEnv(receiptDir));
    expect(result).toMatchObject({ status: 0, stdout: "{}" });
    expect(existsSync(join(receiptDir, AGY_WORKER_RECEIPT_FILE))).toBe(false);
  });

  it("refuses a non-directory .agents path instead of installing through it", () => {
    const root = tempDir();
    symlinkSync(tempDir(), join(root, ".agents"));
    expect(() => install(root)).toThrow(/non-directory .*\.agents/u);
  });
});
