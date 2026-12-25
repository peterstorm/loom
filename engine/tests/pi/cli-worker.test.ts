/**
 * One subagent task on each CLI backend, through the port the launcher uses.
 * The programs are stand-ins that print what the real ones were seen to print.
 */
import { existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AGY_WORKER_RECEIPT_FILE, AGY_WORKER_RECEIPT_MAX_BYTES } from "../../src/core/agy-worker-receipt";
import type { CliStep } from "../../src/core/cli-backend";
import { agyWorkerResult } from "../../../pi/agy-worker";
import { AGY_WORKER_RECEIPT_DIR_ENV } from "../../../pi/agy-worker-boundary";
import { AGY_WORKER_RECEIPT_FAILURE_PREFIX, runAgyWorkerWithReceipt } from "../../../pi/agy-worker-receipt";
import { promptArgument } from "../../../pi/agy-task";
import { CLI_LIMITS } from "../../../pi/cli-process";
import { runCliWorker, type CliWorkerRequest } from "../../../pi/cli-worker";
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
    expect(result).toMatchObject({ backend, outcome: "failed", answer: null, outage: null, backendFailed: false, errorMessage: `${backend} cannot run this task: scout may use edit, and this backend only reads` });
    expect(existsSync(log)).toBe(false);
  });

  it.each([["agy", agy, "sleep"], ["claude", claude, "mute"]] as const)("tells the launcher when %s never begins to answer", async (_backend, run, mode) => {
    const result = await run(mode, {}, { ...CLI_LIMITS, firstAnswerMs: 1_500 });
    expect(result).toMatchObject({ outcome: "timed-out", exitCode: 124, outage: { reason: "not answering" }, backendFailed: true });
    expect(result.errorMessage).toContain("gave no answer in time");
  });

  it.each([["agy", agy, "sleep"], ["claude", claude, "mute"]] as const)("is aborted on %s with the parent, which is no outage", async (_backend, run, mode) => {
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 1_000);
    expect(await run(mode, { signal: stop.signal })).toMatchObject({ outcome: "aborted", stopReason: "aborted", outage: null, backendFailed: false });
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

  it("reports a missing login as the backend's outage, and a crash as the task's failure", async () => {
    expect(await claude("no-login")).toMatchObject({ outcome: "failed", errorMessage: "Not logged in · Please run /login", outage: { reason: "login refused" }, backendFailed: true });
    expect(await claude("crash")).toMatchObject({ outcome: "failed", errorMessage: "claude ended without a result (exit 7): segfault", outage: null, backendFailed: false });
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
    expect(await claude("text")).toMatchObject({ errorMessage: expect.stringContaining("could not be started"), backendFailed: true });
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
    expect(result).toMatchObject({ outcome: "failed", answer: null, outage: null });
    expect(result.errorMessage).toContain(AGY_WORKER_RECEIPT_FAILURE_PREFIX);
    expect(result.errorMessage).toContain(detail);
    expect(existsSync(logged().receiptDir)).toBe(false);
  });

  it("keeps an answer when a tool it tried was denied and so never ran", async () => {
    env.setEnv("FAKE_AGY_RECEIPT_MODE", "denied-tool");
    expect((await agy("success")).outcome).toBe("success");
  });

  it("reports a spent quota as the backend's outage, until the time its report names", async () => {
    const reset = new Date(Date.now() + 3_600_000).toISOString();
    env.setEnv("FAKE_AGY_USAGE", JSON.stringify({ status: "SUCCESS", command: { data: { groups: [{ buckets: [{ remaining_fraction: 0, reset_time: reset }] }] } } }));
    expect(await agy("error")).toMatchObject({ outcome: "failed", errorMessage: "agent failed", outage: { reason: "usage limit reached", until: Date.parse(reset) }, backendFailed: true });
  });

  it("reports an error with quota left, a denied action and an empty run as the task's failure", async () => {
    expect(await agy("error")).toMatchObject({ outcome: "failed", outage: null, backendFailed: false });
    expect(await agy("soft-denied")).toMatchObject({ outcome: "soft-denied", outage: null });
    expect(await agy("empty")).toMatchObject({ outcome: "failed", outage: null });
  });

  it("does not start beside the operator's own global hooks, or in a folder whose customizations are linked elsewhere", async () => {
    symlinkSync(env.tempDir(), join(workspace, ".agents"));
    expect((await agy("success")).errorMessage).toMatch(/symlinked \.agents/);
    const home = env.tempDir();
    mkdirSync(join(home, ".gemini", "config"), { recursive: true });
    writeFileSync(join(home, ".gemini", "config", "hooks.json"), "{}");
    env.setEnv("HOME", home);
    expect(await agy("success")).toMatchObject({ errorMessage: expect.stringContaining("your own global customizations"), outage: null, backendFailed: true });
    expect(existsSync(log)).toBe(false);
  });

  it("fails without a throw outside a Git repository, where another backend may do", async () => {
    expect(await agy("success", { cwd: env.tempDir() })).toMatchObject({ errorMessage: expect.stringContaining("Cannot isolate agy worker workspace"), outage: null, backendFailed: true });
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
    expect(port.refusal({ agent: "scout", tools: ["bash"], task: "x" })).toContain("may use bash");
    expect(["agy", "claude", "openai-codex"].map(port.signedIn)).toEqual([false, false, false]);
    env.setEnv("FAKE_CLAUDE_MODE", "text");
    expect((await port.run(request({ backend: "claude" }))).answer).toBe("CLAUDE_OK");
  });

  it("needs no event bus to load", () => {
    expect(() => registerCliWorkerPort(undefined)).not.toThrow();
  });
});
