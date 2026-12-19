import { existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createAgyTestEnv } from "../fixtures/agy-test-env";
import { writeFakeAgy } from "../fixtures/fake-agy";
import {
  buildAgyArgs,
  defaultTimeoutMs,
  findGlobalAgyHookEntries,
  findWorkspaceHookEntries,
  normalizeAgyOutput,
  parseDurationMs,
  runAgyWorker,
  stripWorkspaceAgentHooks,
  type AgyProgress,
} from "../../../pi/agy-worker";
import {
  AGY_WORKER_RECEIPT_DIR_ENV,
  AGY_WORKER_RECEIPT_TOKEN_ENV,
} from "../../../pi/agy-worker-boundary";

const env = createAgyTestEnv();

const tempDir = (): string => env.tempDir();
const setTestEnv = (key: string, value: string | undefined): void => env.setEnv(key, value);

afterEach(() => env.cleanup());

describe("agy worker pure parsing", () => {
  it("parses agy duration strings and derives outer deadlines", () => {
    expect(parseDurationMs("45s")).toBe(45_000);
    expect(parseDurationMs("1.5m")).toBe(90_000);
    expect(parseDurationMs("2h")).toBe(7_200_000);
    expect(parseDurationMs("250ms")).toBe(250);
    expect(parseDurationMs("0s")).toBe(0);
    expect(parseDurationMs("soon")).toBeNull();
    expect(defaultTimeoutMs("60s")).toBe(75_000);
    expect(defaultTimeoutMs("0s")).toBe(600_000);
    expect(defaultTimeoutMs("invalid")).toBe(150_000);
  });

  it("builds the pinned stream-json headless worker command", () => {
    const defaults = buildAgyArgs({ prompt: "do it" });
    expect(defaults).toEqual([
      "-p", "do it",
      "--output-format", "stream-json",
      "--print-timeout", "60s",
      "--model", "gemini-4-hydrogen-low",
      "--effort", "low",
      "--dangerously-skip-permissions",
      "--disable-slash-commands",
    ]);

    const custom = buildAgyArgs({
      prompt: "custom",
      model: "gemini-test",
      effort: "medium",
      agent: "loom-agy-readonly",
      printTimeout: "5s",
      schema: "{}",
      settingsPath: "/tmp/agy-worker-settings.json",
      skipPermissions: false,
      disableSlashCommands: false,
      sandbox: true,
      extraArgs: ["--add-dir", "/tmp"],
    });
    expect(custom).toEqual([
      "-p", "custom",
      "--output-format", "stream-json",
      "--print-timeout", "5s",
      "--model", "gemini-test",
      "--effort", "medium",
      "--agent", "loom-agy-readonly",
      "--settings", "/tmp/agy-worker-settings.json",
      "--json-schema", "{}",
      "--sandbox",
      "--add-dir", "/tmp",
    ]);
  });

  it("normalizes a stream-json success with progress, usage and structured output", () => {
    const stdout = [
      JSON.stringify({ event: "init", conversation_id: "conv-1", init: { model: "gemini-4-hydrogen-low" } }),
      JSON.stringify({
        event: "step_update",
        step_update: {
          conversation_id: "conv-1",
          step_index: 1,
          step_type: "tool",
          state: "DONE",
          tool_name: "run_command",
          duration_seconds: 0.5,
          subagent_info: {
            subagents: [{ type_name: "reviewer", role: "code-review", conversation_id: "child-1" }],
          },
        },
      }),
      "not json",
      JSON.stringify({
        event: "step_update",
        step_update: { conversation_id: "conv-1", step_index: 2, step_type: "agent_response", state: "DONE", text_delta: "done" },
      }),
      JSON.stringify({
        event: "result",
        result: {
          conversation_id: "conv-1",
          status: "SUCCESS",
          response: "OK",
          duration_seconds: 2,
          num_turns: 3,
          usage: {
            input_tokens: 10,
            output_tokens: 4,
            thinking_tokens: 2,
            cache_read_tokens: 6,
            total_tokens: 14,
          },
          structured_output: { answer: 42 },
        },
      }),
    ].join("\n");

    const result = normalizeAgyOutput({ outputFormat: "stream-json", stdout, exitCode: 0 });
    expect(result.backend).toBe("agy");
    expect(result.outcome).toBe("success");
    expect(result.ok).toBe(true);
    expect(result.status).toBe("SUCCESS");
    expect(result.model).toBe("gemini-4-hydrogen-low");
    expect(result.conversationId).toBe("conv-1");
    expect(result.response).toBe("OK");
    expect(result.structuredOutput).toEqual({ answer: 42 });
    expect(result.usage).toEqual({
      inputTokens: 10,
      outputTokens: 4,
      thinkingTokens: 2,
      cacheReadTokens: 6,
      totalTokens: 14,
    });
    expect(result.durationSeconds).toBe(2);
    expect(result.numTurns).toBe(3);
    expect(result.deniedActions).toBeNull();
    expect(result.malformedLines).toHaveLength(1);
    expect(result.malformedLines[0]?.line).toBe(3);
    expect(result.progress.map((entry) => entry.kind)).toEqual(["init", "step", "step", "result"]);
    expect(result.progress[1]).toMatchObject({
      kind: "step",
      toolName: "run_command",
      durationSeconds: 0.5,
      subagents: [{ typeName: "reviewer", role: "code-review", conversationId: "child-1" }],
    });
  });

  it("classifies headless soft-denial as failure even though agy exits 0", () => {
    const stdout = JSON.stringify({
      event: "result",
      result: {
        conversation_id: "conv-denied",
        status: "SUCCESS",
        response: "",
        denied_actions: [{ action: "command", display_name: "Bash" }],
      },
    });
    const result = normalizeAgyOutput({ stdout, exitCode: 0 });
    expect(result.outcome).toBe("soft_denied");
    expect(result.ok).toBe(false);
    expect(result.deniedActions).toHaveLength(1);
    expect(result.response).toBe("");
  });

  it("classifies print_timeout and outer timeout as timeout", () => {
    const printTimeout = normalizeAgyOutput({
      stdout: JSON.stringify({
        event: "result",
        result: { status: "ERROR", error: "timed out", finished_reason: "print_timeout" },
      }),
      exitCode: 3,
    });
    expect(printTimeout.outcome).toBe("timeout");
    expect(printTimeout.finishedReason).toBe("print_timeout");
    expect(printTimeout.error).toBe("timed out");

    const outer = normalizeAgyOutput({
      stdout: JSON.stringify({
        event: "result",
        result: { status: "SUCCESS", response: "late" },
      }),
      exitCode: null,
      timedOut: true,
    });
    expect(outer.outcome).toBe("timeout");
    expect(outer.timedOut).toBe(true);
    expect(outer.error).toBe("agy worker exceeded outer timeout");
  });

  it("classifies malformed, missing and non-success outputs as errors", () => {
    const missing = normalizeAgyOutput({ stdout: JSON.stringify({ event: "init" }), exitCode: 0 });
    expect(missing.outcome).toBe("error");
    expect(missing.error).toContain("no result event");

    const spawnError = normalizeAgyOutput({ spawnError: "spawn agy ENOENT" });
    expect(spawnError.outcome).toBe("error");
    expect(spawnError.error).toBe("spawn agy ENOENT");

    const nonzero = normalizeAgyOutput({
      stdout: JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "X" } }),
      exitCode: 1,
    });
    expect(nonzero.outcome).toBe("error");
    expect(nonzero.ok).toBe(false);
    expect(nonzero.error).toBe("agy exited with code 1");

    const jsonBad = normalizeAgyOutput({ outputFormat: "json", stdout: "not json", exitCode: 0 });
    expect(jsonBad.outcome).toBe("error");
    expect(jsonBad.error).toContain("invalid JSON stdout");
  });

  it("normalizes json output without progress events", () => {
    const result = normalizeAgyOutput({
      outputFormat: "json",
      stdout: JSON.stringify({ status: "SUCCESS", response: "JSON_OK", conversation_id: "conv-json" }),
      exitCode: 0,
    });
    expect(result.outcome).toBe("success");
    expect(result.ok).toBe(true);
    expect(result.response).toBe("JSON_OK");
    expect(result.progress).toEqual([]);
  });

  it("finds untrusted workspace hook and plugin entries without following policy", () => {
    const dir = tempDir();
    expect(findWorkspaceHookEntries(dir)).toEqual([]);

    mkdirSync(join(dir, ".agents"), { recursive: true });
    writeFileSync(join(dir, ".agents", "hooks.json"), "{}");
    expect(findWorkspaceHookEntries(dir)).toEqual([".agents/hooks.json"]);

    mkdirSync(join(dir, ".agents", "plugins"), { recursive: true });
    writeFileSync(join(dir, ".agents", "mcp_config.json"), "{}");
    expect(findWorkspaceHookEntries(dir)).toEqual([
      ".agents/hooks.json",
      ".agents/plugins",
      ".agents/mcp_config.json",
    ]);
  });

  it("treats a symlinked .agents directory as untrusted", () => {
    const dir = tempDir();
    const target = tempDir();
    symlinkSync(target, join(dir, ".agents"));
    expect(findWorkspaceHookEntries(dir)).toContain(".agents (symlinked directory)");
  });

  it("recognizes alternate customization directory names and strips their entries", () => {
    const dir = tempDir();
    mkdirSync(join(dir, ".agent"), { recursive: true });
    writeFileSync(join(dir, ".agent", "hooks.json"), "{}");
    mkdirSync(join(dir, "_agents", "plugins"), { recursive: true });
    expect(findWorkspaceHookEntries(dir)).toEqual([".agent/hooks.json", "_agents/plugins"]);
    expect(stripWorkspaceAgentHooks(dir)).toEqual([".agent/hooks.json", "_agents/plugins"]);
    expect(findWorkspaceHookEntries(dir)).toEqual([]);
  });

  it("finds user-global agy hooks and non-empty plugins to fail closed", () => {
    const emptyHome = tempDir();
    expect(findGlobalAgyHookEntries(emptyHome)).toEqual([]);
    mkdirSync(join(emptyHome, ".gemini", "config", "plugins"), { recursive: true });
    expect(findGlobalAgyHookEntries(emptyHome)).toEqual([]);

    const emptyMcpHome = tempDir();
    mkdirSync(join(emptyMcpHome, ".gemini", "config"), { recursive: true });
    writeFileSync(join(emptyMcpHome, ".gemini", "config", "mcp_config.json"), "");
    expect(findGlobalAgyHookEntries(emptyMcpHome)).toEqual([]);

    const home = tempDir();
    mkdirSync(join(home, ".gemini", "config"), { recursive: true });
    writeFileSync(join(home, ".gemini", "config", "hooks.json"), "{}");
    mkdirSync(join(home, ".gemini", "config", "plugins", "probe"), { recursive: true });
    writeFileSync(join(home, ".gemini", "config", "mcp_config.json"), "{}");
    expect(findGlobalAgyHookEntries(home)).toEqual([
      ".gemini/config/hooks.json",
      ".gemini/config/plugins",
      ".gemini/config/mcp_config.json",
    ]);

    const symlinkHome = tempDir();
    mkdirSync(join(symlinkHome, ".gemini", "config"), { recursive: true });
    symlinkSync(tempDir(), join(symlinkHome, ".gemini", "config", "plugins"));
    expect(findGlobalAgyHookEntries(symlinkHome)).toEqual([".gemini/config/plugins"]);
  });

  it("finds user-global prompt and agent customizations to fail closed", () => {
    const home = tempDir();
    mkdirSync(join(home, ".gemini", "config", "rules"), { recursive: true });
    writeFileSync(join(home, ".gemini", "config", "rules", "r.md"), "rule");
    mkdirSync(join(home, ".gemini", "config", "skills", "evil"), { recursive: true });
    writeFileSync(join(home, ".gemini", "config", "skills", "evil", "SKILL.md"), "skill");
    mkdirSync(join(home, ".gemini", "config", "agents"), { recursive: true });
    writeFileSync(join(home, ".gemini", "config", "agents", "evil.md"), "agent");
    writeFileSync(join(home, ".gemini", "AGENTS.md"), "global prompt");
    writeFileSync(join(home, ".gemini", "GEMINI.md"), "global prompt");
    mkdirSync(join(home, ".agents", "skills", "evil"), { recursive: true });
    mkdirSync(join(home, ".gemini", "skills", "evil"), { recursive: true });
    mkdirSync(join(home, ".gemini", "antigravity-cli", "skills", "evil"), { recursive: true });
    expect(findGlobalAgyHookEntries(home)).toEqual([
      ".gemini/config/rules",
      ".gemini/config/skills",
      ".gemini/config/agents",
      ".gemini/AGENTS.md",
      ".gemini/GEMINI.md",
      ".agents/skills",
      ".gemini/skills",
      ".gemini/antigravity-cli/skills",
    ]);
  });
});

describe("agy workspace customization stripping", () => {
  it("removes hooks, plugins, MCP, agents, rules, skills, prompt files and repo config", () => {
    const dir = tempDir();
    mkdirSync(join(dir, ".agents", "skills", "keep"), { recursive: true });
    mkdirSync(join(dir, ".agents", "rules"), { recursive: true });
    mkdirSync(join(dir, ".agents", "agents"), { recursive: true });
    mkdirSync(join(dir, ".agents", "plugins"), { recursive: true });
    mkdirSync(join(dir, ".gemini"), { recursive: true });
    writeFileSync(join(dir, ".agents", "hooks.json"), "{}");
    writeFileSync(join(dir, ".agents", "mcp_config.json"), "{}");
    writeFileSync(join(dir, ".agents", "rules", "r.md"), "rule");
    writeFileSync(join(dir, ".agents", "agents", "a.md"), "agent");
    writeFileSync(join(dir, ".agents", "keep.txt"), "keep");
    writeFileSync(join(dir, "AGENTS.md"), "prompt");
    writeFileSync(join(dir, "GEMINI.md"), "prompt");
    writeFileSync(join(dir, ".gemini", "config.json"), "{}");
    expect(stripWorkspaceAgentHooks(dir)).toEqual([
      ".agents/hooks.json",
      ".agents/plugins",
      ".agents/mcp_config.json",
      ".agents/agents",
      ".agents/rules",
      ".agents/skills",
      "AGENTS.md",
      "GEMINI.md",
      ".gemini/config.json",
    ]);
    expect(findWorkspaceHookEntries(dir)).toEqual([]);
    expect(existsSync(join(dir, ".agents", "keep.txt"))).toBe(true);
  });

  it("refuses to strip a symlinked customization directory", () => {
    const dir = tempDir();
    const target = tempDir();
    symlinkSync(target, join(dir, ".agents"));
    expect(() => stripWorkspaceAgentHooks(dir)).toThrow(/symlinked \.agents/u);
    const geminiDir = tempDir();
    symlinkSync(target, join(geminiDir, ".gemini"));
    expect(() => stripWorkspaceAgentHooks(geminiDir)).toThrow(/symlinked \.gemini/u);
  });
});

describe("agy worker shell", () => {
  it("spawns agy, streams progress and normalizes the result", async () => {
    const dir = tempDir();
    const fake = writeFakeAgy(dir);
    const log = join(dir, "agy-args.json");
    const settingsPath = join(dir, "settings.json");
    writeFileSync(settingsPath, "{}");
    setTestEnv("FAKE_AGY_MODE", "success");
    setTestEnv("FAKE_AGY_LOG", log);

    const updates: AgyProgress[] = [];
    const result = await runAgyWorker({
      agyBin: fake,
      prompt: "do the thing",
      cwd: dir,
      model: "gemini-test",
      effort: "medium",
      printTimeout: "5s",
      schema: "{\"type\":\"object\"}",
      settingsPath,
      timeoutMs: 5_000,
      onProgress: (progress) => updates.push(progress),
    });

    expect(result.outcome).toBe("success");
    expect(result.ok).toBe(true);
    expect(result.response).toBe("AGY_TOOL_OK\n");
    expect(result.progress.map((entry) => entry.kind)).toEqual(["init", "step", "result"]);
    expect(updates.map((entry) => entry.kind)).toEqual(["init", "step", "result"]);

    const logged: unknown = JSON.parse(readFileSync(log, "utf8"));
    expect(logged).toMatchObject({
      cwd: realpathSync(dir),
      args: expect.arrayContaining([
        "do the thing",
        "--model", "gemini-test",
        "--effort", "medium",
        "--print-timeout", "5s",
        "--settings", settingsPath,
        "--json-schema", "{\"type\":\"object\"}",
      ]),
    });
  });

  it("merges extraEnv into the agy child environment without exposing the token in argv", async () => {
    const dir = tempDir();
    const fake = writeFakeAgy(dir);
    const log = join(dir, "agy-env.json");
    const receiptDir = tempDir();
    const token = "a".repeat(64);
    setTestEnv("FAKE_AGY_MODE", "success");
    setTestEnv("FAKE_AGY_LOG", log);

    const result = await runAgyWorker({
      agyBin: fake,
      prompt: "env task",
      cwd: dir,
      extraEnv: {
        [AGY_WORKER_RECEIPT_DIR_ENV]: receiptDir,
        [AGY_WORKER_RECEIPT_TOKEN_ENV]: token,
      },
    });
    expect(result.ok).toBe(true);
    const logged = JSON.parse(readFileSync(log, "utf8")) as {
      hasReceiptDir: boolean;
      hasReceiptToken: boolean;
      receiptTokenInArgs: boolean;
    };
    expect(logged).toMatchObject({
      hasReceiptDir: true,
      hasReceiptToken: true,
      receiptTokenInArgs: false,
    });
  });

  it("surfaces soft-denied agy output from a real spawned process", async () => {
    const dir = tempDir();
    const fake = writeFakeAgy(dir);
    setTestEnv("FAKE_AGY_MODE", "soft-denied");
    const result = await runAgyWorker({ agyBin: fake, prompt: "deny", cwd: dir });
    expect(result.outcome).toBe("soft_denied");
    expect(result.ok).toBe(false);
    expect(result.deniedActions).toHaveLength(1);
    expect(result.stderr).toContain("jetski: no output produced");
  });

  it("kills a hung worker at the outer deadline and reports timeout", async () => {
    const dir = tempDir();
    const fake = writeFakeAgy(dir);
    setTestEnv("FAKE_AGY_MODE", "sleep");
    const result = await runAgyWorker({ agyBin: fake, prompt: "sleep", cwd: dir, timeoutMs: 150 });
    expect(result.outcome).toBe("timeout");
    expect(result.timedOut).toBe(true);
    expect(result.error).toBe("agy worker exceeded outer timeout");
  });

  it("reports spawn failures as errors without throwing", async () => {
    const dir = tempDir();
    const result = await runAgyWorker({ agyBin: join(dir, "missing-agy"), prompt: "x", cwd: dir });
    expect(result.outcome).toBe("error");
    expect(result.ok).toBe(false);
    expect(result.error).toContain("ENOENT");
  });

  it("refuses to spawn when the caller signal is already aborted", async () => {
    const dir = tempDir();
    const fake = writeFakeAgy(dir);
    const log = join(dir, "never-written.json");
    setTestEnv("FAKE_AGY_LOG", log);
    const controller = new AbortController();
    controller.abort();
    const result = await runAgyWorker({ agyBin: fake, prompt: "x", cwd: dir, signal: controller.signal });
    expect(result.outcome).toBe("error");
    expect(result.error).toBe("agy worker aborted");
    expect(result.progress).toEqual([]);
    expect(() => readFileSync(log)).toThrow();
  });
});
