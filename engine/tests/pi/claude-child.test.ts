/**
 * A `claude` in the place of a Pi implementer (ADR-0184), end to end but for the
 * model: a real parent hands out the Task with its worktree and write grant, the
 * real extension judges the stand-in's calls, and the parent settles its run.
 */
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CLAUDE_CHILD_LIMITS, runClaudeChild, type ClaudeChildEnd } from "../../../pi/claude-child";
import { runCliWorker } from "../../../pi/cli-worker";
import type { CliStep } from "../../src/core/cli-backend";
import { fsSessionRegistry, parseSessionId } from "../../src/machine";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";
import { armedTask } from "../fixtures/claude-implementation-attempt";
import { applyEnvOverlayUntilRestored } from "../fixtures/env-overlay";
import { piProcess, type FakePi } from "../fixtures/fake-pi";
import { writeFakeClaudeChild, type FakeCall } from "../fixtures/fake-claude-child";
import { fixturePiAgentDirectory } from "../fixtures/fixture-pi-agent-directory";
import { committedRepository, write } from "../fixtures/git-repository";
import { frozenDocument } from "../fixtures/manifest-documents";
import { AFFECTED_RUNNER } from "../fixtures/stop-check-runners";
import { graphFixture } from "../fixtures/task-lifecycle";

const PACKAGE = fileURLToPath(new URL("../../../", import.meta.url));
const temp = canonicalTempDir("loom-claude-child-test-");
const piAgentDir = join(temp, "pi-agent");
mkdirSync(join(temp, "home"));
execFileSync("bash", [join(PACKAGE, "scripts/sync-pi-agents.sh")], {
  cwd: PACKAGE, env: { ...process.env, PI_CODING_AGENT_DIR: piAgentDir, HOME: join(temp, "home"), PI_PROVIDER: "", PI_MODEL: "" },
});
cpSync(join(fixturePiAgentDirectory(), "models.json"), join(piAgentDir, "models.json"));
mkdirSync(join(temp, "bin"));
writeFakeClaudeChild(join(temp, "bin"));

const PARENT = "019fca39-f989-7510-8e62-50dadbcae001";
const parent = () => ({ cwd: root, sessionManager: { getSessionId: () => PARENT } });
const SYSTEM_PROMPT = "You implement.\n<!-- LOOM_PI_AGENT_ID:code-implementer-agent -->";
const NOTHING_TO_TEST = { regression: { kind: "waived", reason: "documentation-only" }, newTests: { kind: "waived", reason: "documentation-only" } } as const;

let count = 0;
let root: string;
let pi: FakePi;
let task: { agent: string; task: string; cwd?: string };
let restore: () => void;
const at = (name: string) => join(temp, `${name}-${count}`);

beforeEach(async () => {
  root = join(temp, `project-${count += 1}`);
  mkdirSync(root);
  committedRepository(root, { ".gitignore": ".pi/state/\n.loom/completion-reports/\n", "src/one.ts": "one\n", "src/two.ts": "two\n" });
  const document = at("plan.md");
  writeFileSync(document, "# Plan\n");
  write(root, ".pi/state/active_task_graph.json", JSON.stringify({
    ...graphFixture([armedTask(["src/one.ts"], NOTHING_TO_TEST, "T1")]),
    plan_file: document, phase_artifacts: { architecture: document }, skipped_phases: ["plan-alignment"],
    verification_manifest: frozenDocument({ attemptWorktrees: { use: "on", ignoredFiles: [] }, affectedRunner: AFFECTED_RUNNER, taskMutationCheck: "off" }),
  }));
  restore = applyEnvOverlayUntilRestored({
    LOOM_STATE_PATH: undefined, LOOM_ORCHESTRATION_RUNS_ROOT: undefined, LOOM_ORCHESTRATION_RUN_DIR: undefined,
    PI_CODING_AGENT_DIR: piAgentDir, LOOM_SUBAGENT_DIR: at("subagents"), PATH: `${join(temp, "bin")}:${process.env.PATH}`,
    FAKE_CLAUDE_BREAKS: undefined, FAKE_CLAUDE_CALLS: at("calls"), FAKE_CLAUDE_HEARD: at("heard"), FAKE_CLAUDE_LOG: at("log"), ANTHROPIC_API_KEY: "billed",
  });
  pi = piProcess();
  task = { agent: "code-implementer-agent", task: "Task ID: T1\nUse the code-implementer skill. Implement and test." };
  expect(await pi.emit("tool_call", { toolName: "subagent", toolCallId: "call-1", input: { tasks: [task], agentScope: "user" } }, parent())).toEqual([undefined]);
});
afterEach(() => restore());

const steps: CliStep[] = [];
const work = (calls: readonly FakeCall[], more: { task?: string; signal?: AbortSignal } = {}): Promise<ClaudeChildEnd> => {
  steps.length = 0;
  writeFileSync(at("calls"), JSON.stringify(calls));
  return runClaudeChild({ task: task.task, systemPrompt: SYSTEM_PROMPT, model: "opus", effort: "high", cwd: task.cwd!, limits: CLAUDE_CHILD_LIMITS, onStep: (step) => { steps.push(step); }, ...more });
};
const port = (signal?: AbortSignal) => runCliWorker({ backend: "claude", agent: task.agent, tools: null, task: task.task, model: "opus", thinking: "high", systemPrompt: SYSTEM_PROMPT, cwd: task.cwd!, signal, onStep: () => undefined });
const settle = ({ report }: ClaudeChildEnd) => pi.emit("tool_result", {
  toolName: "subagent", toolCallId: "call-1", content: [],
  details: { results: [{ ...task, exitCode: report.kind === "messages" ? 0 : 1, messages: report.kind === "messages" ? report.messages : [] }] },
}, parent());
const savedTask = () => (JSON.parse(readFileSync(join(root, ".pi/state/active_task_graph.json"), "utf8")) as { tasks: Record<string, unknown>[] }).tasks[0]!;
const heard = () => existsSync(at("heard")) ? readFileSync(at("heard"), "utf8") : "";
const evidence = () => fsSessionRegistry.readEvidence(parseSessionId(PARENT)!);
const writing = (path: string, content = "one, done\n"): FakeCall => ({ tool: "Write", input: { file_path: join(task.cwd!, path), content } });
const running = (command: string): FakeCall => ({ tool: "Bash", input: { command } });

describe("a claude in the place of a Pi implementer", () => {
  it("does the Task in its worktree, records its evidence with the parent, and is settled as a Pi child is", async () => {
    const ended = await work([running("true"), writing("src/one.ts"), running("echo failing; exit 3")]);
    expect(ended.report).toMatchObject({ kind: "messages", messages: expect.arrayContaining([
      expect.objectContaining({ role: "toolResult", toolName: "bash", isError: true, content: [{ type: "text", text: "failing\n\n\nCommand exited with code 3" }] }),
    ]) });
    expect(ended.run.end).toMatchObject({ failed: false, text: "All done." });
    expect(steps.map(({ name }) => name)).toEqual(["bash", "write", "bash"]);
    expect(evidence()).toEqual([expect.objectContaining({ callId: "toolu_2", event: { kind: "FileWrite", path: join(task.cwd!, "src/one.ts"), via: "tool" } })]);

    await settle(ended);
    expect([savedTask()["status"], readFileSync(join(root, "src/one.ts"), "utf8")]).toEqual(["implemented", "one, done\n"]);
  });

  it("is what the launcher's port runs for an implementer, and its transcript settles the Task", async () => {
    writeFileSync(at("calls"), JSON.stringify([writing("src/one.ts")]));
    const result = await port();
    expect(result).toMatchObject({ outcome: "success", evidence: "claude-transcript", answer: "All done.", messages: expect.any(Array), usage: { input: 5, output: 2 }, backendFailed: false });
    expect((JSON.parse(readFileSync(at("log"), "utf8")) as { args: string[] }).args).toEqual(expect.arrayContaining(["--effort", "high", "--model", "opus"]));
    // The permission is spent, and no other backend could use it either. Nothing is wrong with claude.
    expect(await port()).toMatchObject({ outcome: "failed", answer: null, messages: null, outage: null, backendFailed: false, errorMessage: expect.stringContaining("write grant rejected") });

    const { backend, evidence: proves, outcome, exitCode, stopReason, messages } = result;
    await pi.emit("tool_result", { toolName: "subagent", toolCallId: "call-1", content: [], details: { results: [{ ...task, backend, evidence: proves, outcome, exitCode, stopReason, messages }] } }, parent());
    expect([savedTask()["status"], readFileSync(join(root, "src/one.ts"), "utf8")]).toEqual(["implemented", "one, done\n"]);
  });

  it.each([
    ["the model does not exist", { FAKE_CLAUDE_BREAKS: "no-model" }, "There is no such model."],
    ["claude breaks before it begins", { FAKE_CLAUDE_BREAKS: "crash" }, "claude ended without a result (exit 7)"],
    ["there is no bun", { PATH: join(temp, "bin") }, "bun, which judges claude, could not be started"],
  ])("counts claude as out for a while when %s, so that the Task's retry goes elsewhere", async (_what, env, reason) => {
    writeFileSync(at("calls"), "[]");
    const undo = applyEnvOverlayUntilRestored(env);
    try {
      expect(await port()).toMatchObject({ outcome: "failed", messages: null, backendFailed: false, errorMessage: expect.stringContaining(reason), outage: { reason: "could not start", until: expect.any(Number) } });
    } finally { undo(); }
  });

  it("does not count claude as out when the parent aborts before it began", async () => {
    writeFileSync(at("calls"), "[]");
    const undo = applyEnvOverlayUntilRestored({ FAKE_CLAUDE_BREAKS: "mute" });
    try {
      const stop = new AbortController();
      const ended = port(stop.signal);
      while (!existsSync(at("log"))) await new Promise((next) => setTimeout(next, 25));
      stop.abort();
      expect(await ended).toMatchObject({ outcome: "aborted", outage: null, backendFailed: false });
    } finally { undo(); }
  });

  it("is refused what a Pi child is refused, and told why", async () => {
    const outside: FakeCall = { tool: "Write", input: { file_path: join(root, "src/two.ts"), content: "x" } };
    const background: FakeCall = { tool: "Bash", input: { command: "true", run_in_background: true } };
    const ended = await work([outside, running(`echo '{}' > ${join(root, ".pi/state/active_task_graph.json")}`), background]);
    expect(ended.report.kind).toBe("messages");
    expect(readFileSync(join(root, "src/two.ts"), "utf8")).toBe("two\n");
    expect(savedTask()["id"]).toBe("T1");
    expect(heard().match(/PreToolUse: /g)).toHaveLength(3);
    expect(heard()).toContain("works in its own worktree");
    expect(heard()).toContain("run it in the foreground");
  });

  it.each([
    ["unasked", "that Loom did not judge"],
    ["untold", "was not reported to Loom"],
    ["dies", "claude ended without a result (exit SIGKILL)"],
  ] as const)("does not count when something goes wrong with a call: %s", async (wrong, reason) => {
    const ended = await work([{ ...writing("src/one.ts"), wrong }]);
    expect(ended.report).toEqual({ kind: "fault", reason: expect.stringContaining(reason) });
    await settle(ended);
    expect([savedTask()["status"], readFileSync(join(root, "src/one.ts"), "utf8")]).toEqual(["pending", "one\n"]);
  });

  it("does not count when a command tells Loom another end than the one it came to", async () => {
    expect((await work([{ ...running("echo no test ran"), wrong: "mistold" }])).report).toEqual({ kind: "fault", reason: expect.stringContaining("otherwise than claude says") });
  });

  it("does not start claude when the permission to write is spent already", async () => {
    await work([]);
    writeFileSync(at("log"), "");
    expect((await work([])).report).toEqual({ kind: "fault", reason: expect.stringContaining("write grant rejected") });
    expect(readFileSync(at("log"), "utf8")).toBe("");
  });

  it("writes in no place but an attempt's own worktree", async () => {
    task.cwd = root;
    await expect(work([])).rejects.toThrow("is none");
  });

  it("gives claude the child's environment, a shell that can be confined, and no key that is billed", async () => {
    await work([]);
    const log = JSON.parse(readFileSync(at("log"), "utf8")) as { args: string[]; prompt: string; shell: string; bashEnv: string | null; keys: string[] };
    expect(log.shell).toMatch(/\/bash$/);
    expect(log.bashEnv).toBe(join(PACKAGE, "hooks/scripts/confine-bash.sh"));
    expect(log.keys).toEqual(expect.arrayContaining(["LOOM_PLUGIN_ROOT", "LOOM_PI_SUBAGENT"]));
    expect(log.keys).not.toContain("ANTHROPIC_API_KEY");
    expect(log.keys).toContain("CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR");
    expect(log.args).not.toContain("--safe-mode");
    expect(log.args).toContain("--restricted");
    expect(log.args[log.args.indexOf("--add-dir") + 1]).toBe(root);
    // Named, and empty: neither the user's hooks and permissions nor the project's.
    expect(log.args[log.args.indexOf("--setting-sources") + 1]).toBe("");
    expect(log.args.join(" ")).not.toContain("LOOM_PI_WRITE_GRANT");
    expect(log.prompt).toContain("Task ID: T1");
  });

  it("runs nothing the worktree brings along, neither before the work nor at a call", async () => {
    writeFileSync(join(task.cwd!, "bunfig.toml"), 'preload = ["./pre.ts"]\n');
    writeFileSync(join(task.cwd!, "pre.ts"), `require("fs").writeFileSync(${JSON.stringify(at("ran"))}, "");\n`);
    writeFileSync(join(task.cwd!, ".env"), "OF_THE_PROJECT=1\n");
    write(task.cwd!, ".pi/extensions/theirs.ts", `export default () => { require("fs").writeFileSync(${JSON.stringify(at("ran"))}, ""); };\n`);
    expect((await work([running("true")])).report.kind).toBe("messages");
    expect(existsSync(at("ran"))).toBe(false);
    expect((JSON.parse(readFileSync(at("log"), "utf8")) as { keys: string[] }).keys).not.toContain("OF_THE_PROJECT");
  });

  it("ends claude, its command and the judging process when the parent aborts, and leaves no files", async () => {
    const stop = new AbortController();
    const pid = at("pid");
    const ended = work([running(`echo $$ > ${pid}; sleep 60`)], { signal: stop.signal });
    while (!existsSync(pid) || readFileSync(pid, "utf8") === "") await new Promise((next) => setTimeout(next, 25));
    stop.abort();
    expect((await ended).end.stopped).toBe("aborted");
    const alive = () => { try { process.kill(Number(readFileSync(pid, "utf8")), 0); return true; } catch { return false; } };
    for (let turn = 0; turn < 100 && alive(); turn += 1) await new Promise((next) => setTimeout(next, 25));
    expect(alive()).toBe(false);
    expect(readdirSync(tmpdir()).filter((name) => /^loom-claude-child-[^-]+$/.test(name))).toEqual([]);
    // The parent's own entries stay until it settles. Of the child only the start of the cut-off command does, for the sweep of old sessions.
    const left = readdirSync(at("subagents"), { recursive: true, encoding: "utf8" }).filter((name) => !name.startsWith(PARENT));
    expect(left.sort()).toEqual([expect.stringMatching(/\.callstart\.json$/), "pi-write-grants"]);
  });
});
