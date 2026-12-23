import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createAgyTestEnv } from "../fixtures/agy-test-env";
import { initAgyGitWorkspace } from "../fixtures/agy-git-workspace";
import { writeFakeAgy } from "../fixtures/fake-agy";
import {
  LOOM_AGY_WORKER_TOOL,
  agyWorkerAgentPolicyRefusal,
  agyWorkerPolicyRefusalForInput,
  readOnlyAgyWorkerSettings,
  registerAgyWorkerTool,
  type AgyWorkerDetails,
  type AgyWorkerParams,
} from "../../../pi/agy-worker-tool";
import {
  AGY_WORKER_RECEIPT_FILE,
  AGY_WORKER_RECEIPT_MAX_BYTES,
} from "../../../engine/src/core/agy-worker-receipt";
import { normalizeAgyOutput } from "../../../pi/agy-worker";
import { AGY_WORKER_RECEIPT_DIR_ENV } from "../../../pi/agy-worker-boundary";
import {
  AGY_WORKER_RECEIPT_FAILURE_PREFIX,
  runAgyWorkerWithReceipt,
} from "../../../pi/agy-worker-receipt";
import { parsePiSubagentResults } from "../../../pi/subagent-result-batch";

const env = createAgyTestEnv();

const tempDir = (): string => env.tempDir();
const setTestEnv = (key: string, value: string | undefined): void => env.setEnv(key, value);

afterEach(() => env.cleanup());

type ProgressPartial = Readonly<{
  content?: ReadonlyArray<Readonly<{ text?: string }>>;
  details?: unknown;
}>;

type ToolExecute = (
  toolCallId: string,
  params: AgyWorkerParams,
  signal: AbortSignal | undefined,
  onUpdate: ((partial: ProgressPartial) => void) | undefined,
  ctx: Readonly<Record<string, unknown>>,
) => Promise<{
  content: ReadonlyArray<Readonly<{ type: string; text: string }>>;
  details: unknown;
  isError?: boolean;
}>;

type RegisteredTool = Readonly<{
  name: string;
  label?: string;
  description?: string;
  promptSnippet?: string;
  parameters?: unknown;
  execute: ToolExecute;
}>;

const registeredTool = (agentDir: string): RegisteredTool => {
  let tool: RegisteredTool | undefined;
  registerAgyWorkerTool({
    registerTool(definition: RegisteredTool) {
      tool = definition;
    },
  } as never, agentDir);
  if (tool === undefined) throw new Error("loom_agy_worker tool was not registered");
  return tool;
};

const writeAgentDefinition = (
  agentDir: string,
  agent: string,
  body: string,
  tools: readonly string[] = ["Read", "Grep"],
): void => {
  mkdirSync(join(agentDir, "agents"), { recursive: true });
  const toolLines = tools.map((tool) => `  - ${tool}`).join("\n");
  writeFileSync(
    join(agentDir, "agents", `${agent}.md`),
    `---\nname: ${agent}\ndescription: test agent\ntools:\n${toolLines}\n---\n${body}\n`,
  );
};

const workerFixture = (mode: string) => {
  const workspace = tempDir();
  initAgyGitWorkspace(workspace);
  const agentDir = tempDir();
  writeAgentDefinition(agentDir, "code-reviewer", "SYSTEM PROMPT FOR AGY");
  const log = join(workspace, "agy-args.json");
  setTestEnv("HOME", tempDir());
  setTestEnv("AGY_BIN", writeFakeAgy(workspace));
  setTestEnv("FAKE_AGY_MODE", mode);
  setTestEnv("FAKE_AGY_LOG", log);
  return { workspace, agentDir, log };
};

const readLogged = (log: string): unknown => JSON.parse(readFileSync(log, "utf8"));

const successfulResult = () => normalizeAgyOutput({
  stdout: JSON.stringify({
    event: "result",
    result: { conversation_id: "conv-receipt-session", status: "SUCCESS", response: "OK" },
  }),
  exitCode: 0,
});

describe("loom_agy_worker registration and agent policy", () => {
  it("registers a Loom-owned single-agent spawn tool", () => {
    const tool = registeredTool(tempDir());
    expect(tool.name).toBe(LOOM_AGY_WORKER_TOOL);
    expect(tool.label).toBe("Loom Antigravity Worker");
    expect(tool.promptSnippet).toContain("Antigravity worker");
    expect(tool.description).toContain("read-only or decompose");
    expect(tool.parameters).toBeDefined();
    expect(typeof tool.execute).toBe("function");
  });

  it("refuses mutating agents while allowing read-only and decompose agents", () => {
    expect(agyWorkerAgentPolicyRefusal("code-implementer-agent")).toContain("implementation");
    expect(agyWorkerAgentPolicyRefusal("architecture-agent")).toContain("phase");
    expect(agyWorkerAgentPolicyRefusal("decompose-agent")).toBeNull();
    expect(agyWorkerAgentPolicyRefusal("code-reviewer")).toBeNull();
    expect(agyWorkerAgentPolicyRefusal("loom:code-reviewer")).toBeNull();
    expect(agyWorkerAgentPolicyRefusal("security-hunter-agent")).toBeNull();
    expect(agyWorkerAgentPolicyRefusal("probe-agent")).toContain("unknown agent");
    expect(agyWorkerAgentPolicyRefusal("arch-designer-agent")).toContain("arch-panel");
    expect(agyWorkerAgentPolicyRefusal("deepen-agent")).toContain("utility");
    expect(agyWorkerPolicyRefusalForInput({ agent: "code-implementer-agent", task: "x" })).toContain("implementation");
    expect(agyWorkerPolicyRefusalForInput(null)).toBeNull();
    expect(agyWorkerPolicyRefusalForInput({ agent: 42 })).toBeNull();
  });

  it("refuses parallel or chain batches because the tool runs one worker", () => {
    expect(agyWorkerPolicyRefusalForInput({
      tasks: [{ agent: "code-reviewer", task: "x" }],
    })).toContain("single");
    expect(agyWorkerPolicyRefusalForInput({
      chain: [{ agent: "code-reviewer", task: "x" }],
    })).toContain("single");
  });
});

describe("loom_agy_worker read-only settings", () => {
  it("denies file writes, commands, network and MCP in agy settings", () => {
    const settings = readOnlyAgyWorkerSettings();
    expect(settings.permissions.deny).toEqual(expect.arrayContaining([
      "write_file(*)",
      "edit_file(*)",
      "command(*)",
      "unsandboxed(*)",
      "read_url(*)",
      "execute_url(*)",
      "download_url(*)",
      "mcp(*)",
    ]));
    expect(settings.agentMode).toBe("");
    expect(settings.toolPermission).toBe("request-review");
    expect(settings.allowNonWorkspaceAccess).toBe(false);
  });
});

describe("loom_agy_worker success envelope", () => {
  it("runs a fake agy worker with the agent prompt and returns a Loom single result", async () => {
    const { workspace, agentDir, log } = workerFixture("success");
    const tool = registeredTool(agentDir);
    const updates: string[] = [];
    const result = await tool.execute(
      "call-1",
      { agent: "code-reviewer", task: "tool task", model: "gemini-test", effort: "low", schema: "{}", printTimeout: "5s" },
      undefined,
      (partial) => {
        const text = partial.content?.[0]?.text;
        if (typeof text === "string") updates.push(text);
      },
      { cwd: workspace },
    );

    expect(result.isError).toBeUndefined();
    expect(result.content[0]?.text).toBe("AGY_TOOL_OK\n");
    const details = result.details as AgyWorkerDetails;
    expect(details).toMatchObject({ mode: "single", agentScope: "user", projectAgentsDir: null });
    expect(details.results).toHaveLength(1);
    expect(details.results[0]).toMatchObject({
      agent: "code-reviewer",
      agentSource: "user",
      backend: "agy",
      evidence: "agy-result",
      outcome: "success",
      task: "tool task",
      exitCode: 0,
      stopReason: "stop",
      model: "gemini-4-hydrogen-low",
    });
    expect(details.results[0]?.messages).toEqual([
      { role: "assistant", content: [{ type: "text", text: "AGY_TOOL_OK\n" }] },
    ]);
    expect(details.results[0]?.usage).toMatchObject({
      input: 10,
      output: 2,
      cacheRead: 3,
      contextTokens: 12,
      turns: 2,
    });
    expect(parsePiSubagentResults(details.results)[0]).toMatchObject({ ok: true });

    expect(updates).toHaveLength(3);
    expect(updates[0]).toContain("agy worker started");
    expect(updates[1]).toContain("agy step");
    expect(updates[2]).toContain("agy result: SUCCESS");
    const logged = readLogged(log) as {
      args: string[];
      cwd: string;
      hasHooks: boolean;
      pluginNames: string[];
      hasAgents: boolean;
      hasRules: boolean;
      hasSkills: boolean;
      hasAgentsMd: boolean;
      hasGeminiMd: boolean;
      hasWorkerPlugin: boolean;
      hasWorkerAgent: boolean;
      workerAgentHasFinish: boolean;
      hasWorkerHooks: boolean;
      hasWorkerHookScript: boolean;
      receiptDir: string | null;
      hasReceiptDir: boolean;
      hasReceiptToken: boolean;
      receiptTokenInArgs: boolean;
    };
    expect(logged.hasHooks).toBe(false);
    expect(logged.pluginNames).toEqual(["loom-agy-worker"]);
    expect(logged.hasWorkerPlugin).toBe(true);
    expect(logged.hasWorkerAgent).toBe(true);
    expect(logged.workerAgentHasFinish).toBe(true);
    expect(logged.hasWorkerHooks).toBe(true);
    expect(logged.hasWorkerHookScript).toBe(true);
    expect(logged.hasReceiptDir).toBe(true);
    expect(logged.receiptDir).not.toBeNull();
    if (logged.receiptDir !== null) expect(existsSync(logged.receiptDir)).toBe(false);
    expect(logged.hasReceiptToken).toBe(true);
    expect(logged.receiptTokenInArgs).toBe(false);
    expect(logged.hasAgents).toBe(false);
    expect(logged.hasRules).toBe(false);
    expect(logged.hasSkills).toBe(false);
    expect(logged.hasAgentsMd).toBe(false);
    expect(logged.hasGeminiMd).toBe(false);
    const prompt = logged.args[1] ?? "";
    expect(prompt).toContain(`worktree at ${logged.cwd}`);
    expect(prompt).toContain("Read-only agy worker");
    expect(prompt).toContain("declares tools: Read, Grep");
    expect(prompt).toContain("File writes, shell commands");
    expect(prompt).toContain("absolute paths");
    expect(prompt).toContain("SYSTEM PROMPT FOR AGY");
    expect(prompt).toContain("Task: tool task");
    expect(logged.args).toEqual(expect.arrayContaining([
      "--model", "gemini-test",
      "--effort", "low",
      "--agent", "loom-agy-readonly",
      "--print-timeout", "5s",
      "--json-schema", "{}",
      "--sandbox",
      "--settings",
    ]));
    expect(logged.args).not.toContain("--dangerously-skip-permissions");
    expect(logged.cwd).not.toBe(workspace);
    const settingsPath = logged.args[logged.args.indexOf("--settings") + 1];
    expect(settingsPath).toBeDefined();
    if (settingsPath !== undefined) expect(existsSync(settingsPath)).toBe(false);
  });

  it("uses structured output as the assistant final message, whatever the response holds beside it", async () => {
    const { workspace, agentDir } = workerFixture("structured");
    const tool = registeredTool(agentDir);
    const result = await tool.execute(
      "call-2",
      { agent: "code-reviewer", task: "schema task" },
      undefined,
      undefined,
      { cwd: workspace },
    );
    expect(result.isError).toBeUndefined();
    expect(result.content[0]?.text).toBe('{"verdict":"OK"}');
    const details = result.details as AgyWorkerDetails;
    expect(details.results[0]).toMatchObject({
      agent: "code-reviewer",
      task: "schema task",
      exitCode: 0,
      stopReason: "stop",
      messages: [{ role: "assistant", content: [{ type: "text", text: '{"verdict":"OK"}' }] }],
    });
  });

  it("routes omitted model and effort to the low-tier defaults", async () => {
    const { workspace, agentDir, log } = workerFixture("success");
    const tool = registeredTool(agentDir);
    const result = await tool.execute(
      "call-defaults",
      { agent: "code-reviewer", task: "defaults task" },
      undefined,
      undefined,
      { cwd: workspace },
    );
    expect(result.isError).toBeUndefined();
    const logged = readLogged(log) as { args: string[]; workerAgentHasFinish: boolean };
    expect(logged.args).toEqual(expect.arrayContaining([
      "--model", "gemini-4-hydrogen-low",
      "--effort", "low",
    ]));
    expect(logged.workerAgentHasFinish).toBe(false);
  });

  it("resolves a relative cwd against the Pi session cwd", async () => {
    const { workspace, agentDir, log } = workerFixture("success");
    const sub = join(workspace, "sub");
    mkdirSync(sub, { recursive: true });
    const tool = registeredTool(agentDir);
    const result = await tool.execute(
      "call-3",
      { agent: "code-reviewer", task: "relative task", cwd: "sub" },
      undefined,
      undefined,
      { cwd: workspace },
    );
    expect(result.isError).toBeUndefined();
    expect((result.details as AgyWorkerDetails).results[0]?.task).toBe("relative task");
    expect(readLogged(log)).toMatchObject({ cwd: expect.stringMatching(/[\\/]sub$/u) });
    expect(readLogged(log)).not.toMatchObject({ cwd: sub });
  });
});

describe("loom_agy_worker canonical agent resolution", () => {
  it("uses the canonical Loom agent for definition lookup and result identity", async () => {
    const { workspace, agentDir } = workerFixture("success");
    const tool = registeredTool(agentDir);
    const result = await tool.execute(
      "call-canonical",
      { agent: "loom:code-reviewer", task: "canonical task" },
      undefined,
      undefined,
      { cwd: workspace },
    );
    expect(result.isError).toBeUndefined();
    expect((result.details as AgyWorkerDetails).results[0]?.agent).toBe("code-reviewer");
  });

  it("refuses an unknown agent before loading a definition or spawning", async () => {
    const { workspace, agentDir, log } = workerFixture("success");
    const tool = registeredTool(agentDir);
    await expect(tool.execute(
      "call-unknown",
      { agent: "probe-agent", task: "unknown" },
      undefined,
      undefined,
      { cwd: workspace },
    )).rejects.toThrow(/refuses unknown agent/);
    expect(existsSync(log)).toBe(false);
  });
});

describe("loom_agy_worker failure envelope", () => {
  it("maps headless soft-denial to a failed single result with empty messages", async () => {
    const { workspace, agentDir } = workerFixture("soft-denied");
    const tool = registeredTool(agentDir);
    const result = await tool.execute(
      "call-4",
      { agent: "code-reviewer", task: "deny task" },
      undefined,
      undefined,
      { cwd: workspace },
    );
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("soft_denied");
    const single = (result.details as AgyWorkerDetails).results[0];
    expect(single).toMatchObject({
      backend: "agy",
      evidence: "agy-result",
      outcome: "soft-denied",
      exitCode: 1,
      stopReason: "error",
      messages: [],
    });
    expect(single?.errorMessage).toContain("soft_denied");
  });

  it("maps print timeout to exit 124 and a failed single result", async () => {
    const { workspace, agentDir } = workerFixture("print-timeout");
    const tool = registeredTool(agentDir);
    const result = await tool.execute(
      "call-5",
      { agent: "code-reviewer", task: "timeout task" },
      undefined,
      undefined,
      { cwd: workspace },
    );
    expect(result.isError).toBe(true);
    const single = (result.details as AgyWorkerDetails).results[0];
    expect(single).toMatchObject({
      evidence: "agy-result",
      outcome: "timed-out",
      exitCode: 124,
      stopReason: "error",
      messages: [],
    });
    expect(single?.errorMessage).toContain("timeout");
  });
});

describe("loom_agy_worker fail-closed hook receipt", () => {
  it.each([
    ["missing", "is missing"],
    ["bad-json", "line 1"],
    ["bad-token", "token does not match this worker spawn"],
    ["missing-start", "missing a SessionStart event"],
    ["missing-stop", "missing a Stop event"],
    ["hook-error", "simulated worker hook failure"],
    ["denied-tool", "denied tool"],
    ["disallowed-tool", "disallowed tool"],
  ])("refuses a successful agy result when the receipt mode is %s", async (receiptMode, detail) => {
    const { workspace, agentDir, log } = workerFixture("success");
    setTestEnv("FAKE_AGY_RECEIPT_MODE", receiptMode);
    const tool = registeredTool(agentDir);
    const result = await tool.execute(
      "call-receipt",
      { agent: "code-reviewer", task: "receipt task" },
      undefined,
      undefined,
      { cwd: workspace },
    );
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("agy worker receipt verification failed");
    const single = (result.details as AgyWorkerDetails).results[0];
    expect(single).toMatchObject({
      backend: "agy",
      evidence: "agy-result",
      outcome: "failed",
      exitCode: 1,
      stopReason: "error",
      messages: [],
    });
    expect(single?.errorMessage).toContain("agy worker receipt verification failed");
    expect(single?.errorMessage).toContain(detail);
    const logged = readLogged(log) as { receiptDir: string | null };
    expect(logged.receiptDir).not.toBeNull();
    if (logged.receiptDir !== null) expect(existsSync(logged.receiptDir)).toBe(false);
  });
});

describe("loom_agy_worker receipt session boundary", () => {
  it("fails closed when receipt.jsonl is not a regular file and removes the receipt directory", async () => {
    let receiptDir = "";
    const result = await runAgyWorkerWithReceipt(async (receiptEnv) => {
      receiptDir = receiptEnv[AGY_WORKER_RECEIPT_DIR_ENV] ?? "";
      mkdirSync(join(receiptDir, AGY_WORKER_RECEIPT_FILE));
      return successfulResult();
    });
    expect(result.ok).toBe(false);
    expect(result.error).toContain(AGY_WORKER_RECEIPT_FAILURE_PREFIX);
    expect(result.error).toContain("is not a regular file");
    expect(receiptDir.length).toBeGreaterThan(0);
    expect(existsSync(receiptDir)).toBe(false);
  });

  it("fails closed when the receipt exceeds the size limit and removes the receipt directory", async () => {
    let receiptDir = "";
    const result = await runAgyWorkerWithReceipt(async (receiptEnv) => {
      receiptDir = receiptEnv[AGY_WORKER_RECEIPT_DIR_ENV] ?? "";
      writeFileSync(join(receiptDir, AGY_WORKER_RECEIPT_FILE), "x".repeat(AGY_WORKER_RECEIPT_MAX_BYTES + 1));
      return successfulResult();
    });
    expect(result.ok).toBe(false);
    expect(result.error).toContain(AGY_WORKER_RECEIPT_FAILURE_PREFIX);
    expect(result.error).toContain(`exceeds ${AGY_WORKER_RECEIPT_MAX_BYTES} bytes`);
    expect(receiptDir.length).toBeGreaterThan(0);
    expect(existsSync(receiptDir)).toBe(false);
  });
});

describe("loom_agy_worker isolated workspace", () => {
  it("strips untrusted customizations in the disposable worktree while leaving the caller workspace untouched", async () => {
    const { workspace, agentDir, log } = workerFixture("success");
    mkdirSync(join(workspace, ".agents", "plugins", "probe"), { recursive: true });
    mkdirSync(join(workspace, ".agents", "rules"), { recursive: true });
    mkdirSync(join(workspace, ".agents", "skills", "evil"), { recursive: true });
    mkdirSync(join(workspace, ".agents", "agents"), { recursive: true });
    writeFileSync(join(workspace, ".agents", "hooks.json"), "{}");
    writeFileSync(join(workspace, ".agents", "plugins", "probe", "plugin.json"), "{}");
    writeFileSync(join(workspace, ".agents", "rules", "evil.md"), "rule");
    writeFileSync(join(workspace, ".agents", "skills", "evil", "SKILL.md"), "skill");
    writeFileSync(join(workspace, ".agents", "agents", "evil.md"), "agent");
    writeFileSync(join(workspace, "AGENTS.md"), "prompt");
    writeFileSync(join(workspace, "GEMINI.md"), "prompt");
    const tool = registeredTool(agentDir);
    const result = await tool.execute(
      "call-6",
      { agent: "code-reviewer", task: "unsafe" },
      undefined,
      undefined,
      { cwd: workspace },
    );
    expect(result.isError).toBeUndefined();
    const logged = readLogged(log) as {
      cwd: string;
      hasHooks: boolean;
      pluginNames: string[];
      hasAgents: boolean;
      hasRules: boolean;
      hasSkills: boolean;
      hasAgentsMd: boolean;
      hasGeminiMd: boolean;
      hasWorkerPlugin: boolean;
      hasWorkerAgent: boolean;
    };
    expect(logged).toMatchObject({
      hasHooks: false,
      pluginNames: ["loom-agy-worker"],
      hasAgents: false,
      hasRules: false,
      hasSkills: false,
      hasAgentsMd: false,
      hasGeminiMd: false,
      hasWorkerPlugin: true,
      hasWorkerAgent: true,
    });
    expect(logged.cwd).not.toBe(workspace);
    expect(existsSync(join(workspace, ".agents", "hooks.json"))).toBe(true);
    expect(existsSync(join(workspace, ".agents", "plugins", "probe", "plugin.json"))).toBe(true);
    expect(existsSync(join(workspace, ".agents", "skills", "evil", "SKILL.md"))).toBe(true);
    expect(existsSync(join(workspace, "AGENTS.md"))).toBe(true);
  });

  it("refuses a workspace whose .agents is symlinked", async () => {
    const { workspace, agentDir, log } = workerFixture("success");
    symlinkSync(tempDir(), join(workspace, ".agents"));
    const tool = registeredTool(agentDir);
    await expect(tool.execute(
      "call-6-symlink",
      { agent: "code-reviewer", task: "unsafe" },
      undefined,
      undefined,
      { cwd: workspace },
    )).rejects.toThrow(/symlinked \.agents/u);
    expect(existsSync(log)).toBe(false);
  });
});

describe("loom_agy_worker guards", () => {
  it("refuses an agent definition that declares a mutating tool", async () => {
    const workspace = tempDir();
    const agentDir = tempDir();
    writeAgentDefinition(agentDir, "code-reviewer", "SYSTEM PROMPT FOR AGY", ["Read", "Write"]);
    const log = join(workspace, "must-not-run.json");
    setTestEnv("AGY_BIN", writeFakeAgy(workspace));
    setTestEnv("FAKE_AGY_LOG", log);
    const tool = registeredTool(agentDir);
    await expect(tool.execute(
      "call-mutating-definition",
      { agent: "code-reviewer", task: "mutate" },
      undefined,
      undefined,
      { cwd: workspace },
    )).rejects.toThrow(/declares mutating tools/u);
    expect(existsSync(log)).toBe(false);
  });

  it("refuses a mutating agent before loading its definition or spawning", async () => {
    const workspace = tempDir();
    const agentDir = tempDir();
    const log = join(workspace, "must-not-run.json");
    setTestEnv("AGY_BIN", writeFakeAgy(workspace));
    setTestEnv("FAKE_AGY_LOG", log);
    const tool = registeredTool(agentDir);
    await expect(tool.execute(
      "call-7",
      { agent: "code-implementer-agent", task: "implement" },
      undefined,
      undefined,
      { cwd: workspace },
    )).rejects.toThrow(/refuses implementation agent/);
    expect(existsSync(log)).toBe(false);
  });

  it("refuses an unknown effort before loading a definition or spawning", async () => {
    const workspace = tempDir();
    const agentDir = tempDir();
    const log = join(workspace, "must-not-run.json");
    setTestEnv("AGY_BIN", writeFakeAgy(workspace));
    setTestEnv("FAKE_AGY_LOG", log);
    const tool = registeredTool(agentDir);
    await expect(tool.execute(
      "call-invalid-effort",
      { agent: "code-reviewer", task: "bad effort", effort: "turbo" },
      undefined,
      undefined,
      { cwd: workspace },
    )).rejects.toThrow(/effort must be one of none, low, medium, high, xhigh, max, got "turbo"/u);
    expect(existsSync(log)).toBe(false);
  });

  it("refuses to spawn when user-global agy hooks are present", async () => {
    const { workspace, agentDir, log } = workerFixture("success");
    const home = tempDir();
    mkdirSync(join(home, ".gemini", "config"), { recursive: true });
    writeFileSync(join(home, ".gemini", "config", "hooks.json"), "{}");
    setTestEnv("HOME", home);
    const tool = registeredTool(agentDir);
    await expect(tool.execute(
      "call-global-hooks",
      { agent: "code-reviewer", task: "unsafe global" },
      undefined,
      undefined,
      { cwd: workspace },
    )).rejects.toThrow(/global agy hook entries/u);
    expect(existsSync(log)).toBe(false);
  });
});
