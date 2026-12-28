import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createAgyTestEnv } from "../fixtures/agy-test-env";
import { writeFakeAgy } from "../fixtures/fake-agy";
import {
  agyStepOf,
  agyWorkerArgs,
  agyWorkerResult,
  findGlobalAgyHookEntries,
  findWorkspaceHookEntries,
  runAgyWorker,
  stripWorkspaceAgentHooks,
  type AgyProgress,
  type AgyWorkerRequest,
} from "../../../pi/agy-worker";
import {
  AGY_WORKER_RECEIPT_DIR_ENV,
  AGY_WORKER_RECEIPT_TOKEN_ENV,
} from "../../../pi/agy-worker-boundary";
import { CLI_LIMITS, type CliProcessEnd } from "../../../pi/cli-process";

const env = createAgyTestEnv();

/** A process that ended by itself, having printed `events`. */
const ended = (events: readonly unknown[], over: Partial<CliProcessEnd> = {}): CliProcessEnd => ({
  stdout: events.map((event) => typeof event === "string" ? event : JSON.stringify(event)).join("\n"),
  stderr: "", exitCode: 0, exitSignal: null, spawnError: null, stopped: null, ...over,
});
const resultEvent = (result: Record<string, unknown>) => ({ event: "result", result });
/** The model's first word: what fails after it is the run's fault, not the program's. */
const BEGAN = { event: "step_update", step_update: { step_type: "agent_response" } };

const tempDir = (): string => env.tempDir();
const setTestEnv = (key: string, value: string | undefined): void => env.setEnv(key, value);

afterEach(() => env.cleanup());

describe("agy worker pure parsing", () => {
  it("builds a command that is sandboxed and never skips permissions", () => {
    const request = { prompt: "do it", model: "gemini-test", effort: "medium", agent: "loom-agy-readonly", settingsPath: "/tmp/settings.json" };
    const common = [
      "-p", "do it",
      "--output-format", "stream-json",
      "--print-timeout", "0s",
      "--model", "gemini-test",
      "--effort", "medium",
      "--agent", "loom-agy-readonly",
      "--settings", "/tmp/settings.json",
    ];
    expect(agyWorkerArgs({ ...request, schema: null })).toEqual([...common, "--disable-slash-commands", "--sandbox"]);
    expect(agyWorkerArgs({ ...request, schema: "{}" })).toEqual([...common, "--json-schema", "{}", "--disable-slash-commands", "--sandbox"]);
  });

  it("reads a success: the last result, the model, the usage and the structured answer", () => {
    const result = agyWorkerResult(ended([
      { event: "init", conversation_id: "conv-0", init: { model: "gemini-4-hydrogen-low" } },
      "not json", "[]", "",
      resultEvent({ status: "ERROR", error: "an earlier try" }),
      resultEvent({
        conversation_id: "conv-1", status: "SUCCESS", response: "OK", duration_seconds: 2, num_turns: 3, structured_output: { answer: 42 },
        usage: { input_tokens: 10, output_tokens: 4, thinking_tokens: 2, cache_read_tokens: 6, total_tokens: 14 },
      }),
    ]));
    expect(result).toEqual({
      outcome: "success", model: "gemini-4-hydrogen-low", conversationId: "conv-1", response: "OK", structuredOutput: { answer: 42 },
      usage: { input: 10, output: 4, cacheRead: 6, cacheWrite: 0, cost: 0, contextTokens: 14, turns: 3 },
      error: null, tools: [], reported: true, blame: null, stderr: "",
    });
  });

  it("falls back to what each event alone says about the model and the conversation", () => {
    expect(agyWorkerResult(ended([resultEvent({ status: "SUCCESS", response: "x", model: "m" })]))).toMatchObject({ model: "m", conversationId: null, structuredOutput: null });
    expect(agyWorkerResult(ended([{ event: "init", conversation_id: "conv-0" }]))).toMatchObject({ model: null, conversationId: "conv-0", usage: { input: 0, turns: 0 } });
  });

  it("counts an answer that arrived, however the program ended after it", () => {
    const answer = resultEvent({ status: "SUCCESS", response: "X" });
    for (const over of [{ exitCode: 1 }, { exitCode: null, exitSignal: "SIGTERM" as const }, { exitCode: null, stopped: "deadline" as const }]) {
      expect(agyWorkerResult(ended([answer], over))).toMatchObject({ outcome: "success", response: "X", error: null, blame: null });
    }
  });

  it("tells each call it reported once, by its tool", () => {
    const call = (step_index: number, tool_name: string, state: string) => ({ event: "step_update", step_update: { step_index, step_type: "tool", state, tool_name } });
    expect(agyWorkerResult(ended([
      call(1, "read_file", "ACTIVE"), call(1, "read_file", "DONE"), call(2, "read_file", "ERROR"), { event: "step_update", step_update: { step_index: 3, step_type: "agent_response" } }, call(4, "finish", "DONE"),
    ])).tools).toEqual(["read_file", "read_file", "finish"]);
  });

  it.each<[string, readonly unknown[], Partial<CliProcessEnd>, string, string, "silence" | "program" | "run"]>([
    ["a denial, though agy exits 0", [resultEvent({ status: "SUCCESS", response: "", denied_actions: [{ action: "command" }] })], {}, "soft-denied", "agy soft-denied one or more tool calls", "run"],
    ["agy's own time limit", [resultEvent({ status: "ERROR", error: "timed out", finished_reason: "print_timeout" })], { exitCode: 3 }, "timed-out", "timed out", "run"],
    ["agy's own time limit, unexplained", [resultEvent({ status: "ERROR", finished_reason: "print_timeout" })], { exitCode: 3 }, "timed-out", "agy finished with print_timeout", "run"],
    ["our limit", [{ event: "init" }], { exitCode: null, stopped: "deadline" }, "timed-out", "agy ran for too long and was stopped", "run"],
    ["more output than is kept", [BEGAN], { exitCode: null, stopped: "overflow" }, "failed", "agy printed more than Loom keeps and was stopped", "run"],
    ["silence from the start", [resultEvent({ status: "ERROR", error: "x" })], { exitCode: null, stopped: "unanswered" }, "timed-out", "agy gave no answer in time", "silence"],
    ["an abort, whatever came before it", [resultEvent({ status: "SUCCESS", response: "late" })], { stopped: "aborted" }, "aborted", "agy worker aborted", "run"],
    ["an end before the model began", [{ event: "init" }], { exitCode: 2, stderr: "flags provided but not defined: -x\nUsage of agy:\n" }, "failed", "agy ended without a result event (exit 2): flags provided but not defined: -x", "program"],
    ["an end after it began", [BEGAN], { exitCode: null, exitSignal: "SIGSEGV" }, "failed", "agy ended without a result event (exit SIGSEGV): ", "run"],
    ["a model it does not have", [BEGAN, resultEvent({ status: "ERROR", error: "invalid model selection (--model x)" })], { exitCode: 1 }, "failed", "invalid model selection (--model x)", "program"],
    ["a program that is not there", [], { exitCode: null, spawnError: "spawn agy ENOENT" }, "failed", "spawn agy ENOENT", "program"],
    ["a failure it reports before the model began", [{ event: "init" }, resultEvent({ status: "ERROR", error: "failed to construct executor" })], { exitCode: 1 }, "failed", "failed to construct executor", "program"],
    ["silence after it began", [BEGAN], { exitCode: null, stopped: "silent" }, "timed-out", "agy went quiet and was stopped", "run"],
    ["an error without a word that exits badly", [BEGAN, resultEvent({ status: "ERROR" })], { exitCode: 1 }, "failed", "agy exited with code 1", "run"],
    ["agy's own error", [BEGAN, resultEvent({ status: "ERROR", error: "agent failed" })], { exitCode: 1 }, "failed", "agent failed", "run"],
    ["another status", [BEGAN, resultEvent({ status: "PAUSED" })], {}, "failed", "agy returned status PAUSED", "run"],
    ["no status", [BEGAN, resultEvent({ error: "" })], {}, "failed", "agy returned status none", "run"],
  ])("tells %s", (_name, events, over, outcome, error, blame) => {
    expect(agyWorkerResult(ended(events, over))).toMatchObject({ outcome, error, blame });
  });

  it("shows a tool call once it starts, in Pi's words", () => {
    const step = (over: Partial<Extract<AgyProgress, { kind: "step" }>>): AgyProgress =>
      ({ kind: "step", stepIndex: 1, stepType: "tool", state: "ACTIVE", toolName: "read_file", toolParameters: { Path: "/a" }, ...over });
    expect(agyStepOf(step({}))).toEqual({ name: "read", args: { path: "/a" } });
    expect(agyStepOf(step({ toolName: "other", toolParameters: { x: 1 } }))).toEqual({ name: "other", args: { x: 1 } });
    for (const none of [step({ toolName: "finish" }), step({ state: "DONE" }), step({ stepType: "agent_response" }), step({ toolName: null }), { kind: "result" } as const]) {
      expect(agyStepOf(none)).toBeNull();
    }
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
  const run = (mode: string, over: Partial<AgyWorkerRequest> = {}) => {
    const dir = tempDir();
    setTestEnv("FAKE_AGY_MODE", mode);
    return runAgyWorker({
      agyBin: writeFakeAgy(dir), prompt: "do the thing", cwd: dir, model: "gemini-test", effort: "low", agent: "loom-agy-readonly",
      settingsPath: join(dir, "settings.json"), schema: null, extraEnv: {}, limits: CLI_LIMITS, onProgress: () => undefined, ...over,
    });
  };

  it("spawns agy in the folder, tells its progress and reads the result", async () => {
    const cwd = tempDir();
    const log = join(cwd, "agy-args.json");
    setTestEnv("FAKE_AGY_LOG", log);
    const updates: AgyProgress[] = [];
    const result = await run("success", { cwd, onProgress: (progress) => updates.push(progress) });
    expect(result).toMatchObject({ outcome: "success", response: "AGY_TOOL_OK\n" });
    expect(updates.map((entry) => entry.kind)).toEqual(["step", "result"]);
    expect(JSON.parse(readFileSync(log, "utf8"))).toMatchObject({ cwd, args: expect.arrayContaining(["do the thing", "gemini-test"]) });
  });

  it("merges extraEnv into the agy child environment without exposing the token in argv", async () => {
    const log = join(tempDir(), "agy-env.json");
    setTestEnv("FAKE_AGY_LOG", log);
    const result = await run("success", { extraEnv: { [AGY_WORKER_RECEIPT_DIR_ENV]: tempDir(), [AGY_WORKER_RECEIPT_TOKEN_ENV]: "a".repeat(64) } });
    expect(result.outcome).toBe("success");
    expect(JSON.parse(readFileSync(log, "utf8"))).toMatchObject({ hasReceiptDir: true, hasReceiptToken: true, receiptTokenInArgs: false });
  });

  it("surfaces soft-denied agy output from a real spawned process", async () => {
    expect(await run("soft-denied")).toMatchObject({ outcome: "soft-denied", stderr: expect.stringContaining("jetski: no output produced") });
  });

  it("kills a hung worker at the outer deadline and reports timeout", async () => {
    expect(await run("sleep", { limits: { ...CLI_LIMITS, totalMs: 150 } })).toMatchObject({ outcome: "timed-out", blame: "run", error: "agy ran for too long and was stopped" });
  });

  it("reports spawn failures as errors without throwing", async () => {
    expect(await run("success", { agyBin: join(tempDir(), "missing-agy") })).toMatchObject({ outcome: "failed", error: expect.stringContaining("ENOENT"), stderr: expect.stringContaining("ENOENT") });
  });

  it("refuses to spawn when the caller signal is already aborted", async () => {
    const log = join(tempDir(), "never-written.json");
    setTestEnv("FAKE_AGY_LOG", log);
    expect(await run("success", { signal: AbortSignal.abort() })).toMatchObject({ outcome: "aborted", error: "agy worker aborted" });
    expect(existsSync(log)).toBe(false);
  });
});
