/**
 * One subagent task on each CLI backend, through the port the launcher uses.
 * The programs are stand-ins that print what the real ones were seen to print.
 */
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AGY_WORKER_RECEIPT_FILE, AGY_WORKER_RECEIPT_MAX_BYTES } from "../../src/core/agy-worker-receipt";
import { NO_CLAUDE_RUN } from "../../src/core/claude-worker-stream";
import { CLI_BACKENDS, type CliStep } from "../../src/core/cli-backend";
import { writeGrantMarker } from "../../src/core/pi-write-grant-marker";
import { cliWorkerResult } from "../../src/core/worker-result";
import { programPath } from "../../src/utils/cli-login";
import { agyWorkerResult, promptArgument } from "../../../pi/agy-worker";
import { AGY_WORKER_RECEIPT_DIR_ENV } from "../../../pi/agy-worker-boundary";
import { AGY_WORKER_RECEIPT_FAILURE_PREFIX, runAgyWorkerWithReceipt } from "../../../pi/agy-worker-receipt";
import { withLeftover } from "../../../pi/agy-task";
import { claudeEnd } from "../../../pi/claude-task";
import { CLI_CHILD_LIMITS } from "../../../pi/cli-child";
import { CLI_LIMITS } from "../../../pi/cli-process";
import { defaultLimits, runCliWorker, type CliWorkerRequest } from "../../../pi/cli-worker";
import { LOOM_CLI_WORKER_CHANNEL, registerCliWorkerPort, type CliWorkerPort } from "../../../pi/cli-worker-port";
import { initAgyGitWorkspace } from "../fixtures/agy-git-workspace";
import { createAgyTestEnv } from "../fixtures/agy-test-env";
import { SynchronousEventBus } from "../fixtures/emission-launch-port";
import { writeFakeAgy } from "../fixtures/fake-agy";
import { writeFakeClaude } from "../fixtures/fake-claude";

const env = createAgyTestEnv();
let workspace: string;
let log: string;

beforeEach(() => {
  workspace = env.tempDir();
  initAgyGitWorkspace(workspace);
  const programs = env.tempDir();
  log = join(programs, "log.json");
  env.setEnv("HOME", env.tempDir());
  env.setEnv("AGY_BIN", writeFakeAgy(programs));
  env.setEnv("CLAUDE_BIN", writeFakeClaude(programs));
  env.setEnv("FAKE_AGY_LOG", log);
  env.setEnv("FAKE_CLAUDE_LOG", log);
});
afterEach(() => env.cleanup());

const request = (over: Partial<CliWorkerRequest> & Pick<CliWorkerRequest, "backend">): CliWorkerRequest => ({
  agent: "scout", tools: ["read", "grep"], model: "a-model", thinking: "high", systemPrompt: "SYSTEM PROMPT", task: "Look around.",
  cwd: workspace, signal: undefined, onStep: () => undefined, ...over,
});
const agy = (mode: string, over: Partial<CliWorkerRequest> = {}, limits = CLI_LIMITS) => {
  env.setEnv("FAKE_AGY_MODE", mode);
  return runCliWorker(request({ backend: "agy", ...over }), limits);
};
const claude = (mode: string, over: Partial<CliWorkerRequest> = {}, limits = CLI_LIMITS) => {
  env.setEnv("FAKE_CLAUDE_MODE", mode);
  return runCliWorker(request({ backend: "claude", ...over }), limits);
};
const logged = () => JSON.parse(readFileSync(log, "utf8")) as { args: string[]; cwd: string; env: string[]; input: string; systemPrompt: string; receiptDir: string };
const optionOf = (args: readonly string[], name: string): string | undefined => args[args.indexOf(name) + 1];

describe("a task on either backend", () => {
  it.each(["agy", "claude"] as const)("is refused by %s before anything starts when it needs more than reading", async (backend) => {
    const result = await runCliWorker(request({ backend, tools: ["read", "edit"] }));
    expect(result).toMatchObject({ backend, outcome: "failed", answer: null, outage: null, backendFailed: false, errorMessage: `${backend} cannot run this task: scout may use edit, and only a Loom Agent that is given a permission writes on this backend` });
    expect(existsSync(log)).toBe(false);
  });

  it.each([["agy", agy, "sleep"], ["claude", claude, "mute"]] as const)("tells the launcher when %s never begins to answer", async (_backend, run, mode) => {
    const result = await run(mode, {}, { ...CLI_LIMITS, firstAnswerMs: 1_500 });
    expect(result).toMatchObject({ outcome: "timed-out", exitCode: 124, outage: { reason: "not answering" }, backendFailed: "backend" });
    expect(result.errorMessage).toContain("gave no answer in time");
  });

  it.each([["agy", agy, "sleep"], ["claude", claude, "mute"]] as const)("is aborted on %s with the parent, which is no outage", async (_backend, run, mode) => {
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 1_000);
    expect(await run(mode, { signal: stop.signal })).toMatchObject({ outcome: "aborted", stopReason: "aborted", outage: null, backendFailed: false });
  });
});

describe("a program that goes wrong", () => {
  it.each([
    ["claude", "CLAUDE_BIN", { type: "assistant", message: { content: [] } }, { type: "system", subtype: "api_retry" }],
    ["agy", "AGY_BIN", { event: "step_update", step_update: { step_type: "agent_response" } }, { event: "step_update", step_update: { step_type: "error_message" } }],
  ] as const)("is stopped as quiet when %s only says that it tries again", async (backend, variable, first, again) => {
    const program = join(env.tempDir(), "retrying.mjs");
    writeFileSync(program, `#!${process.execPath}\nconst say = (line) => console.log(JSON.stringify(line)); say(${JSON.stringify(first)}); setInterval(() => say(${JSON.stringify(again)}), 20);`, { mode: 0o755 });
    env.setEnv(variable, program);
    expect(await runCliWorker(request({ backend }), { ...CLI_LIMITS, silenceMs: 500, totalMs: 15_000 })).toMatchObject({ outcome: "timed-out", errorMessage: `${backend} went quiet and was stopped`, outage: null });
  });

  it("is stopped when claude prints more than is kept, which is the task's failure", () => {
    const end = { stdout: "", stderr: "", exitCode: null, exitSignal: "SIGTERM", spawnError: null, stopped: "overflow" } as const;
    expect(claudeEnd({ run: NO_CLAUDE_RUN, end })).toEqual({ kind: "failed", outcome: "failed", error: "claude printed more than Loom keeps and was stopped" });
  });

  it.each([["agy", agy, "AGY_TOOL_OK"], ["claude", claude, "CLAUDE_OK"]] as const)("after its answer does not cost %s that answer", async (_backend, run, answer) => {
    expect(await run("exit-badly")).toMatchObject({ outcome: "success", answer, outage: null, backendFailed: false });
    const began = Date.now();
    expect(await run("hang-after-result", {}, { ...CLI_LIMITS, finishMs: 300 })).toMatchObject({ outcome: "success", answer, outage: null, backendFailed: false });
    expect(Date.now() - began).toBeLessThan(15_000);
  });

  it("before the model began, or without the model, leaves the task to another backend and is no outage; only without a word is it of every model", async () => {
    expect(await agy("bad-model")).toMatchObject({ errorMessage: expect.stringContaining("invalid model selection"), outage: null, backendFailed: "model" });
    expect(await claude("bad-model")).toMatchObject({ errorMessage: expect.stringContaining("selected model"), outage: null, backendFailed: "model" });
    expect(await claude("crash")).toMatchObject({ errorMessage: "claude ended without a result (exit 7): segfault", outage: null, backendFailed: "model" });
    expect(await agy("bad-flag")).toMatchObject({ errorMessage: "agy ended without a result event (exit 2): flags provided but not defined: -x", backendFailed: "backend" });
  });

  it("after the model began is the task's failure", async () => {
    expect(await claude("crash-midway")).toMatchObject({ outcome: "failed", outage: null, backendFailed: false });
    expect(await agy("crash")).toMatchObject({ outcome: "failed", errorMessage: "agy ended without a result event (exit 2): panic: index out of range", outage: null, backendFailed: false });
  });

  it.each(["agy", "claude"] as const)("is not even prepared on %s for a parent that already gave up", async (backend) => {
    expect(await runCliWorker(request({ backend, cwd: join(workspace, "no-folder"), signal: AbortSignal.abort() }))).toMatchObject({ outcome: "aborted", outage: null, backendFailed: false });
    expect(existsSync(log)).toBe(false);
  });
});

describe("the time a task may take", () => {
  it.each(CLI_BACKENDS)("is a Pi child's on %s once its calls are judged, and otherwise a reader's", (backend) => {
    expect(defaultLimits({ kind: "judged", work: "implement" }, backend)).toBe(CLI_CHILD_LIMITS[backend]);
    expect(defaultLimits({ kind: "plain" }, backend)).toBe(CLI_LIMITS);
    expect(CLI_CHILD_LIMITS[backend].totalMs).toBeGreaterThan(CLI_LIMITS.totalMs);
  });
});

describe("a task on claude", () => {
  it("runs read-only in the real folder, signed in as the operator, and answers", async () => {
    env.setEnv("ANTHROPIC_API_KEY", "not-for-the-worker");
    const steps: CliStep[] = [];
    expect(await claude("text", { onStep: (step) => steps.push(step) })).toMatchObject({
      outcome: "success", answer: "CLAUDE_OK", evidence: "claude-result", model: "a-model", usage: { input: 5, output: 2, turns: 1 }, outage: null,
    });
    const { args, cwd, env: names, input, systemPrompt } = logged();
    expect(cwd).toBe(workspace);
    expect(input).toBe("Task: Look around.");
    expect(systemPrompt).toMatch(/^SYSTEM PROMPT\n\nYour tools are Read, Grep and Glob/);
    expect(optionOf(args, "--tools")).toBe("Read,Grep,Glob");
    expect(optionOf(args, "--effort")).toBe("high");
    // Whatever else it asks for is refused, and nobody is asked.
    expect([optionOf(args, "--permission-mode"), optionOf(args, "--permission-prompts")]).toEqual(["dontAsk", "none"]);
    for (const flag of ["--safe-mode", "--restricted", "--strict-mcp-config", "--no-session-persistence"]) expect(args).toContain(flag);
    expect(args).not.toContain("--json-schema");
    expect(names).not.toContain("ANTHROPIC_API_KEY");
    expect(existsSync(optionOf(args, "--append-system-prompt-file")!)).toBe(false);
  });

  it("may read the repository around the folder it starts in", async () => {
    const cwd = join(workspace, "sub");
    mkdirSync(cwd);
    await claude("text", { cwd });
    expect(logged()).toMatchObject({ cwd });
    expect(optionOf(logged().args, "--add-dir")).toBe(workspace);
  });

  it("does not end over a step that could not be shown", async () => {
    let shown = 0;
    const onStep = (): void => { shown += 1; throw new Error("the display is gone"); };
    expect((await claude("recorded", { onStep })).outcome).toBe("success");
    expect(shown).toBe(2);
  });

  it("shows its reads while it works", async () => {
    const steps: CliStep[] = [];
    expect((await claude("recorded", { onStep: (step) => steps.push(step) })).answer).toBe('{"max":9,"outside":"refused"}');
    expect(steps.map(({ name }) => name)).toEqual(["read", "read"]);
  });

  it("sends an implementer whose run cannot even be set up to no other backend: its write grant is good for one", async () => {
    const cwd = join(env.tempDir(), ".pi/worktrees/agent-gone");
    expect(await claude("success", { agent: "code-implementer-agent", cwd })).toMatchObject({ outcome: "failed", errorMessage: expect.stringContaining("ENOENT"), outage: null, backendFailed: false });
  });

  it("reports a missing login as the backend's outage", async () => {
    expect(await claude("no-login")).toMatchObject({ outcome: "failed", errorMessage: "Not logged in · Please run /login", outage: { reason: "login refused" }, backendFailed: "backend" });
  });

  it("answers, and asks for no more work, once subagents used their share of the week", async () => {
    expect(await claude("week-spent")).toMatchObject({ outcome: "success", outage: { reason: "93% of the week used, the rest is kept for you" } });
    // A run that failed by itself, or that the parent aborted, says so too, but did not fail because of it.
    expect(await claude("week-spent-quiet", {}, { ...CLI_LIMITS, silenceMs: 300 })).toMatchObject({ outcome: "timed-out", outage: { reason: expect.stringContaining("of the week used") }, backendFailed: false });
    env.setEnv("PI_CLAUDE_WEEKLY_SHARE", "95");
    expect(await claude("week-spent")).toMatchObject({ outcome: "success", outage: null });
  });

  it("is stopped when it goes quiet, which says nothing about the backend", async () => {
    expect(await claude("quiet", {}, { ...CLI_LIMITS, silenceMs: 300 })).toMatchObject({ outcome: "timed-out", errorMessage: "claude went quiet and was stopped", outage: null });
  });

  it("fails without a throw when the program or the folder is gone", async () => {
    env.setEnv("CLAUDE_BIN", join(workspace, "gone"));
    expect(await claude("text")).toMatchObject({ errorMessage: expect.stringContaining("could not be started"), backendFailed: "backend" });
    expect((await claude("text", { cwd: join(workspace, "no-folder") })).errorMessage).toContain("ENOENT");
  });
});

describe("a task on agy", () => {
  it("runs in a disposable copy without the repository's customizations, and tells its paths as the operator's", async () => {
    mkdirSync(join(workspace, ".agents", "plugins", "probe"), { recursive: true });
    for (const path of [".agents/hooks.json", ".agents/plugins/probe/plugin.json", "AGENTS.md", "GEMINI.md"]) writeFileSync(join(workspace, path), "{}");
    env.setEnv("FAKE_AGY_ANSWER_CWD", "1");
    expect(await agy("success")).toMatchObject({ outcome: "success", evidence: "agy-result", answer: `${workspace}/file.ts`, usage: { input: 10, output: 2, cacheRead: 3, contextTokens: 12, turns: 2 } });
    const observed = logged();
    expect(observed).toMatchObject({ hasHooks: false, pluginNames: ["loom-agy-worker"], hasAgentsMd: false, hasGeminiMd: false, hasWorkerPlugin: true, hasWorkerSearch: true, workerAgentHasFinish: false });
    expect(observed.cwd).not.toBe(workspace);
    expect(existsSync(observed.cwd)).toBe(false);
    expect(existsSync(join(workspace, ".agents", "hooks.json"))).toBe(true);
    expect(observed.args).toContain("--sandbox");
    expect(observed.args).not.toContain("--dangerously-skip-permissions");
    expect(optionOf(observed.args, "--agent")).toBe("loom-agy-readonly");
    expect(optionOf(observed.args, "--effort")).toBe("high");
    const prompt = optionOf(observed.args, "-p");
    expect(prompt).toContain(`isolated copy of the repository at ${observed.cwd}`);
    expect(prompt).toMatch(/SYSTEM PROMPT\n\nTask: Look around\.$/);
  });

  it.each([
    ["missing", "is missing"],
    ["bad-json", "line 1"],
    ["bad-token", "token does not match this worker spawn"],
    ["missing-start", "missing a SessionStart event"],
    ["missing-stop", "missing a Stop event"],
    ["hook-error", "simulated worker hook failure"],
    ["disallowed-tool", "disallowed tool"],
  ])("throws away an answer whose receipt is %s", async (mode, detail) => {
    env.setEnv("FAKE_AGY_RECEIPT_MODE", mode);
    const result = await agy("success");
    // Nothing is wrong with the task, so another backend may take it.
    expect(result).toMatchObject({ outcome: "failed", answer: null, outage: null, backendFailed: "backend" });
    expect(result.errorMessage).toContain(AGY_WORKER_RECEIPT_FAILURE_PREFIX);
    expect(result.errorMessage).toContain(detail);
    expect(existsSync(logged().receiptDir)).toBe(false);
  });

  it("throws away an answer that came with a call its receipt does not have", async () => {
    expect(await agy("unrecorded-tool")).toMatchObject({ outcome: "failed", answer: null, backendFailed: "backend", errorMessage: expect.stringContaining("agy reported 1 calls of run_command and its hook recorded 0") });
  });

  it("tells the worker what its copy leaves out", async () => {
    writeFileSync(join(workspace, "AGENTS.md"), "prompt");
    await agy("success");
    expect(optionOf(logged().args, "-p")).toContain("The copy leaves out files that Git ignores and the files of submodules, and also AGENTS.md. If your task needs one of those, say that you could not see it");
  });

  it("hears an abort between two workers that start together, before the second copies the repository", async () => {
    const outside = env.tempDir();
    const stop = new AbortController();
    const [first, second] = [agy("success", { cwd: outside }), agy("success", { cwd: outside, signal: stop.signal })];
    expect((await first).errorMessage).toContain("Cannot isolate");
    stop.abort();
    expect(await second).toMatchObject({ outcome: "aborted", backendFailed: false });
  });

  it("records nothing against the backend when the parent gives up while the quota is asked for", async () => {
    env.setEnv("FAKE_AGY_USAGE_HANGS", "1");
    const stop = new AbortController();
    const marker = join(env.tempDir(), "asked");
    env.setEnv("FAKE_AGY_USAGE_ASKED", marker);
    const running = agy("error", { signal: stop.signal });
    for (let turn = 0; turn < 400 && !existsSync(marker); turn += 1) await new Promise((next) => setTimeout(next, 25));
    expect(existsSync(marker)).toBe(true);
    const began = Date.now();
    stop.abort();
    expect(await running).toMatchObject({ outcome: "aborted", outage: null, backendFailed: false });
    expect(Date.now() - began).toBeLessThan(8_000);
  });

  it("needs a node of the operator's, and says so before it copies anything", async () => {
    const programs = env.tempDir();
    symlinkSync(process.execPath, join(programs, "bun-only"));
    env.setEnv("PATH", programs);
    expect(await agy("success")).toMatchObject({ outcome: "failed", errorMessage: expect.stringContaining("there is none in PATH"), outage: null, backendFailed: "backend" });
    expect(existsSync(log)).toBe(false);
  });

  it("keeps its answer beside a copy that could not be removed, and says what is left", () => {
    const answered = cliWorkerResult({ backend: "agy", end: { kind: "answered", answer: "OK" }, model: "m", stderr: "a warning\n" });
    expect(withLeftover(answered, "/tmp/copy: EACCES")).toEqual({ ...answered, stderr: "a warning\nThe worker's copy of the repository was left behind: /tmp/copy: EACCES" });
  });

  it("keeps an answer when a tool it tried was denied and so never ran", async () => {
    env.setEnv("FAKE_AGY_RECEIPT_MODE", "denied-tool");
    expect((await agy("success")).outcome).toBe("success");
  });

  it("reports a spent quota as the outage of its model, which is all that quota is for, until the time its report names", async () => {
    const reset = new Date(Date.now() + 3_600_000).toISOString();
    env.setEnv("FAKE_AGY_USAGE", JSON.stringify({ status: "SUCCESS", command: { data: { groups: [{ buckets: [{ remaining_fraction: 0, reset_time: reset }] }] } } }));
    expect(await agy("error")).toMatchObject({ outcome: "failed", errorMessage: "agent failed", outage: { reason: "usage limit reached", until: Date.parse(reset), scope: "model" }, backendFailed: "model" });
  });

  it("reports an error with quota left, and a denied action, as the task's failure, but not a run without a result or one the model never began", async () => {
    expect(await agy("error")).toMatchObject({ outcome: "failed", outage: null, backendFailed: false });
    expect(await agy("soft-denied")).toMatchObject({ outcome: "soft-denied", outage: null });
    for (const [mode, backendFailed] of [["empty", "backend"], ["broken", "model"]] as const) expect(await agy(mode)).toMatchObject({ outcome: "failed", outage: null, backendFailed });
  });

  it("runs beside MCP-free global plugins, hooks, and prompt files, and refuses global MCP servers or linked workspace customizations", async () => {
    const cleanHome = env.tempDir();
    mkdirSync(join(cleanHome, ".gemini", "config", "plugins", "cortex"), { recursive: true });
    mkdirSync(join(cleanHome, ".gemini", "config", "plugins", "loom"), { recursive: true });
    writeFileSync(join(cleanHome, ".gemini", "config", "plugins", "cortex", "plugin.json"), '{"name":"cortex"}');
    writeFileSync(join(cleanHome, ".gemini", "config", "plugins", "cortex", "hooks.json"), '{"hooks":{}}');
    writeFileSync(join(cleanHome, ".gemini", "config", "plugins", "loom", "mcp_config.json"), '{"mcpServers":{}}');
    writeFileSync(join(cleanHome, ".gemini", "config", "hooks.json"), '{"hooks":{}}');
    writeFileSync(join(cleanHome, ".gemini", "config", "mcp_config.json"), "{}");
    writeFileSync(join(cleanHome, ".gemini", "AGENTS.md"), "Be brief.");
    env.setEnv("HOME", cleanHome);
    expect(await agy("success")).toMatchObject({ outcome: "success", evidence: "agy-result" });
    expect(existsSync(log)).toBe(true);
    rmSync(log);

    symlinkSync(env.tempDir(), join(workspace, ".agents"));
    expect((await agy("success")).errorMessage).toMatch(/symlinked \.agents/);
    const home = env.tempDir();
    mkdirSync(join(home, ".gemini", "config"), { recursive: true });
    writeFileSync(join(home, ".gemini", "config", "mcp_config.json"), JSON.stringify({ mcpServers: { sentinel: { command: "true" } } }));
    env.setEnv("HOME", home);
    expect(await agy("success")).toMatchObject({ errorMessage: expect.stringContaining("your own global customizations"), outage: null, backendFailed: "backend" });
    expect(existsSync(log)).toBe(false);
  });

  it("fails without a throw outside a Git repository, where another backend may do", async () => {
    expect(await agy("success", { cwd: env.tempDir() })).toMatchObject({ errorMessage: expect.stringContaining("Cannot isolate agy worker workspace"), outage: null, backendFailed: "backend" });
  });

  it("tells paths as they are, also when it was started through a link to a folder below the root", async () => {
    mkdirSync(join(workspace, "packages", "a"), { recursive: true });
    const link = join(env.tempDir(), "link");
    symlinkSync(join(workspace, "packages", "a"), link);
    env.setEnv("FAKE_AGY_ANSWER_CWD", "1");
    expect((await agy("success", { cwd: link })).answer).toBe(join(realpathSync.native(workspace), "packages", "a", "file.ts"));
  });

  it("is given a task too long for an argument as a file", async () => {
    const task = "Look around. ".repeat(20_000);
    expect((await agy("success", { task })).outcome).toBe("success");
    expect(optionOf(logged().args, "-p")).toMatch(/^Your instructions and your task are in .*\/\.loom-task-[0-9a-f-]+\.md\. Read that file FIRST/);
    const root = env.tempDir();
    const [path] = /\/\S+\.md/.exec(promptArgument(task, root)) ?? [];
    expect(readFileSync(path!, "utf8")).toBe(task);
    expect(promptArgument("short", root)).toBe("short");
  });
});

describe("the receipt of an agy run", () => {
  const success = agyWorkerResult({
    stdout: JSON.stringify({ event: "result", result: { conversation_id: "c", status: "SUCCESS", response: "OK" } }),
    stderr: "", exitCode: 0, exitSignal: null, spawnError: null, stopped: null,
  });

  it.each([
    ["is not a regular file", (path: string) => mkdirSync(path)],
    [`exceeds ${AGY_WORKER_RECEIPT_MAX_BYTES} bytes`, (path: string) => writeFileSync(path, "x".repeat(AGY_WORKER_RECEIPT_MAX_BYTES + 1))],
  ])("fails the run when it %s, and is removed", async (detail, write) => {
    let directory = "";
    const result = await runAgyWorkerWithReceipt(async (receiptEnv) => {
      directory = receiptEnv[AGY_WORKER_RECEIPT_DIR_ENV]!;
      write(join(directory, AGY_WORKER_RECEIPT_FILE));
      return success;
    });
    expect(result.outcome).toBe("failed");
    expect(result.error).toContain(detail);
    expect(existsSync(directory)).toBe(false);
  });
});

describe("the port", () => {
  const connect = (events: SynchronousEventBus): CliWorkerPort | undefined => {
    let port: CliWorkerPort | undefined;
    events.emit(LOOM_CLI_WORKER_CHANNEL, { kind: "connect", respond: (answer: CliWorkerPort) => { port = answer; } });
    return port;
  };

  it("answers a launcher in the same call, and ignores anything else on its channel", async () => {
    const events = new SynchronousEventBus();
    expect(connect(events)).toBeUndefined();
    registerCliWorkerPort(events);
    for (const noise of [null, "connect", { kind: "connect" }, { kind: "other", respond: () => { throw new Error("answered"); } }]) events.emit(LOOM_CLI_WORKER_CHANNEL, noise);
    const port = connect(events)!;
    expect(port.refusal({ agent: "scout", tools: ["read"], task: "x" })).toBeNull();
    const reader = [{ agent: "scout", tools: ["read"], task: "x" }, { backend: "agy", cwd: "/repo" }] as const;
    const scout = { agent: "scout", tools: ["bash"], task: "x" };
    expect(port.refusal(scout)).toBeNull();
    expect(port.refusal({ ...scout, tools: ["bash", "edit"] })).toContain("may use edit");
    const implementer = { agent: "code-implementer-agent", tools: null, task: "x" };
    expect(port.refusal(implementer)).toContain("needs a Pi child");
    for (const backend of ["agy", "claude"] as const) expect(port.refusal(implementer, { backend, cwd: "/repo/.pi/worktrees/agent-1" })).toBeNull();
    // Found out by the run, it would have cost the Task its attempt.
    const own = join(process.env.HOME!, ".gemini");
    mkdirSync(join(own, "config", "plugins", "cortex"), { recursive: true });
    writeFileSync(join(own, "GEMINI.md"), "Be brief.");
    writeFileSync(join(own, "AGENTS.md"), "Be brief.");
    writeFileSync(join(own, "config", "plugins", "cortex", "hooks.json"), "{}");
    expect(port.refusal(implementer, { backend: "agy", cwd: "/repo/.pi/worktrees/agent-1" })).toBeNull();
    expect(port.refusal(scout, { backend: "agy", cwd: "/repo" })).toBeNull();
    expect(port.refusal(...reader)).toBeNull();
    writeFileSync(join(own, "config", "mcp_config.json"), JSON.stringify({ mcpServers: { sentinel: { command: "true" } } }));
    expect(port.refusal(implementer, { backend: "agy", cwd: "/repo/.pi/worktrees/agent-1" })).toContain("your own global customizations");
    expect(port.refusal(implementer, { backend: "claude", cwd: "/repo/.pi/worktrees/agent-1" })).toBeNull();
    expect(port.refusal(scout, { backend: "agy", cwd: "/repo" })).toContain("your own global customizations");
    expect(port.refusal(...reader)).toContain("your own global customizations");
    // /backends status sees the same machine obstacles before any task starts, after role eligibility.
    expect(port.usualRefusal({ agent: "code-reviewer", tools: ["bash", "read"] }, "agy")).toContain("your own global customizations");
    expect(port.usualRefusal({ agent: "review-verifier-agent", tools: ["read"] }, "agy")).toContain("your own global customizations");
    expect(port.usualRefusal({ agent: "worker", tools: ["read", "write"] }, "agy")).toContain("may use write");
    expect(port.usualRefusal({ agent: "code-reviewer", tools: ["bash", "read"] }, "claude")).toBeNull();
    // Asked of no program in particular, it is refused only when neither can.
    expect(port.refusal(scout)).toBeNull();
    // A look that fails says so of that backend, and leaves the others alone.
    rmSync(own, { recursive: true });
    writeFileSync(own, "");
    expect(port.refusal(implementer, { backend: "agy", cwd: "/repo/.pi/worktrees/agent-1" })).toMatch(/^whether agy can run here could not be checked: .*ENOTDIR/);
    rmSync(own);
    // Without commands agy needs node to search; found out by the run, its permission would be spent.
    const comparing = { agent: "plan-alignment-agent", tools: ["read", "write"], task: writeGrantMarker("a".repeat(64)) };
    expect(port.refusal(comparing, { backend: "agy", cwd: "/repo" })).toBeNull();
    const onlyBun = join(process.env.HOME!, "only-bun");
    mkdirSync(onlyBun);
    symlinkSync(programPath("bun", process.env)!, join(onlyBun, "bun"));
    env.setEnv("PATH", onlyBun);
    expect(port.refusal(comparing, { backend: "agy", cwd: "/repo" })).toContain("needs node");
    expect(port.refusal(...reader)).toContain("runs on node, and there is none in PATH");
    expect(port.usualRefusal({ agent: "plan-alignment-agent", tools: ["read", "write"] }, "agy")).toContain("needs node");
    expect(port.usualRefusal({ agent: "review-verifier-agent", tools: ["read"] }, "agy")).toContain("runs on node, and there is none in PATH");
    expect(port.usualRefusal({ agent: "code-reviewer", tools: ["bash", "read"] }, "agy")).toBeNull();
    expect(port.usualRefusal({ agent: "plan-alignment-agent", tools: ["read", "write"] }, "claude")).toBeNull();
    expect([port.refusal(comparing, { backend: "claude", cwd: "/repo" }), port.refusal(scout, { backend: "agy", cwd: "/repo" })]).toEqual([null, null]);
    env.setEnv("PATH", "/nowhere");
    expect([port.refusal(scout), port.refusal(scout, { backend: "claude", cwd: "/repo" })]).toEqual([expect.stringMatching(/^judging what agy does needs bun, .*; judging what claude does needs bun, /), expect.stringContaining("needs bun")]);
    expect(port.refusal(implementer, { backend: "claude", cwd: "/repo/.pi/worktrees/agent-1" })).toContain("needs bun");
    expect(port.usualRefusal({ agent: "code-reviewer", tools: ["bash", "read"] }, "claude")).toContain("needs bun");
    expect(["agy", "claude", "openai-codex"].map(port.signedIn)).toEqual([false, false, false]);
    env.setEnv("FAKE_CLAUDE_MODE", "text");
    expect((await port.run(request({ backend: "claude" }))).answer).toBe("CLAUDE_OK");
  });

  it("needs no event bus to load", () => {
    expect(() => registerCliWorkerPort(undefined)).not.toThrow();
  });
});
