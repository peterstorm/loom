/**
 * A held Pi child from spawn to settlement (ADR-0216), in the installed Pi:
 * a parent extension issues the write grant, a child process runs Pi's own
 * session with the Loom extension loaded by Pi's loader (`pi-held-child.mjs`),
 * and the parent settles what a launcher would hand it. Who is held and when a
 * child is let go is pinned in `child-hold.test.ts`.
 */

import { execFileSync, spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync,readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { FINAL_REPORT_REQUEST } from "../../../pi/child-hold";
import { CHILD_HOLD_MESSAGE } from "../../../pi/child-stop-record";
import { LOOM_INTERACTIVE_SUBAGENT_TOOL } from "../../../pi/interactive-subagent";
import { childAgentEnvironment } from "../../../pi/subagent-process";
import { AFFECTED_STOP_CHECK_MAX_BLOCKS } from "../../src/core/affected-stop-check-types";
import { latestAttemptOf } from "../../src/core/attempt-worktree";
import type { ImplementationAuthorityDigest } from "../../src/core/implementation-completion";
import { STILL_FAILED } from "../../src/core/open-stop-checks";
import { readKeptStopChecks } from "../../src/orchestration/open-stop-checks-store";
import type { Task } from "../../src/types";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";
import { NO_PARENT_MODEL_ENV, withEnvOverlay } from "../fixtures/env-overlay";
import { piProcess } from "../fixtures/fake-pi";
import { fixturePiAgentDirectory } from "../fixtures/fixture-pi-agent-directory";
import { committedRepository, write } from "../fixtures/git-repository";
import { frozenDocument } from "../fixtures/manifest-documents";
import { i6Graph, waivedTask, IMPL } from "../fixtures/red-then-green-status-fixtures";
import { CANONICAL_SPEC } from "../fixtures/spec-index-fixture";
import { AFFECTED_REPORT } from "../fixtures/stop-check-runners";

const PACKAGE = fileURLToPath(new URL("../../../", import.meta.url));
const CHILD_SCRIPT = fileURLToPath(new URL("../fixtures/pi-held-child.mjs", import.meta.url));
const TEST_NAME = "ledger > counts";
const BROKEN = 'export const ledger = (): string => "broken";\n';
const FIXED = 'export const ledger = (): string => "repaired";\n';

const temp = canonicalTempDir("loom-pi-hold-session-");
const agentDir = join(temp, "pi-agent");
afterAll(() => rmSync(temp, { recursive: true, force: true }));
beforeAll(() => {
  const home = join(temp, "home");
  mkdirSync(home);
  execFileSync("bash", [join(PACKAGE, "scripts/sync-pi-agents.sh")], {
    cwd: PACKAGE, env: { ...process.env, PI_CODING_AGENT_DIR: agentDir, HOME: home, PI_PROVIDER: "", PI_MODEL: "" },
  });
  cpSync(join(fixturePiAgentDirectory(), "models.json"), join(agentDir, "models.json"));
}, 60_000);

/** The affected runner: its one test fails while the implementation file says it is broken, and logs each invocation when asked. */
const RUNNER = `
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
if (process.env.LOOM_TEST_RUNNER_LOG) appendFileSync(process.env.LOOM_TEST_RUNNER_LOG, "run\\n");
const failed = readFileSync(${JSON.stringify(IMPL)}, "utf8").includes("broken");
mkdirSync(".loom/completion-reports", { recursive: true });
writeFileSync(${JSON.stringify(AFFECTED_REPORT)}, '<testsuites><testsuite name="s" tests="1"><testcase classname="t" name="${TEST_NAME}">' +
  (failed ? '<failure type="AssertionError"/>' : "") + "</testcase></testsuite></testsuites>");
process.exitCode = failed ? 1 : 0;
`;

type Turn = Readonly<{ text: string }> | Readonly<{ write: Readonly<{ path: string; content: string }> }>;
type Message = Readonly<{ role: string; content: unknown }>;
type Child = Readonly<{ messages: readonly Message[]; holds: readonly string[]; events: readonly string[]; stderr: string }>;

/** Run one child as a launcher does: json ends with its process, rpc at `agent_settled`. */
function runChild(mode: "json" | "rpc", script: string, prompt: string, cwd: string, nodeArgs: readonly string[] = []): Promise<Child> {
  const child = spawn(process.execPath, [...nodeArgs, CHILD_SCRIPT, mode, script], {
    cwd, env: childAgentEnvironment(process.env) as NodeJS.ProcessEnv, stdio: ["pipe", "pipe", "pipe"],
  });
  const messages: Message[] = [];
  const events: string[] = [];
  const holds: string[] = [];
  let stderr = "";
  createInterface({ input: child.stdout }).on("line", (line) => {
    const event = JSON.parse(line) as Readonly<{ type: string; message?: Message; entry?: Readonly<{ customType?: string; content?: unknown }> }>;
    events.push(event.type);
    if (event.type === "entry_appended" && event.entry?.customType === CHILD_HOLD_MESSAGE) holds.push(String(event.entry.content));
    if (event.type === "message_end" && event.message !== undefined) messages.push(event.message);
    if (event.type === "agent_settled" && mode === "rpc") child.kill("SIGTERM");
  });
  child.stderr.on("data", (chunk) => { stderr += String(chunk); });
  if (mode === "rpc") child.stdin.write(`${JSON.stringify({ id: "1", type: "prompt", message: prompt })}\n`);
  else child.stdin.end();
  return new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", () => resolve({ messages, holds, events, stderr }));
  });
}

type Run = Readonly<{
  mode: "json" | "rpc";
  agent: string;
  task: string;
  files: Readonly<Record<string, string>>;
  graph: Readonly<Record<string, unknown>>;
  turns: readonly Turn[];
  /** Optional mutation run after the child exits and before parent settlement (e.g. to trigger workspace-digest drift). */
  afterChildExit?: (root: string) => void;
}>;

/** The digest of the attempt T1 was settled with, or null when the TaskGraph holds none. */
function latestAttemptDigest({ tasks }: Readonly<{ tasks: readonly Task[] }>): ImplementationAuthorityDigest | null {
  const task = tasks.find(({ id }) => id === "T1");
  return task === undefined ? null : latestAttemptOf({}, task)?.attempt ?? null;
}

/** Spawn, run and settle one child in its own repository. */
async function spawnedAndSettled(name: string, { mode, agent, task, files, graph, turns, afterChildExit }: Run) {
  const root = join(temp, name);
  mkdirSync(root);
  committedRepository(root, { ".gitignore": ".pi/\n.loom/\n", ...files });
  const graphPath = join(root, ".pi/state/active_task_graph.json");
  mkdirSync(dirname(graphPath), { recursive: true });
  writeFileSync(graphPath, JSON.stringify(graph));
  const subagents = join(temp, `${name}-subagents`);
  const runnerLog = join(temp, `${name}-runner-runs.log`);
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  try {
    return await withEnvOverlay({
      ...NO_PARENT_MODEL_ENV, LOOM_STATE_PATH: undefined, LOOM_ORCHESTRATION_RUNS_ROOT: undefined, LOOM_ORCHESTRATION_RUN_DIR: undefined,
      PI_CODING_AGENT_DIR: agentDir, LOOM_SUBAGENT_DIR: subagents, HOME: join(temp, "home"),
      LOOM_TEST_RUNNER_LOG: runnerLog,
    }, async () => {
      const parent = piProcess();
      const session = { cwd: root, hasUI: true, ui: { notify: () => undefined }, sessionManager: { getSessionId: () => `parent-${name}` } };
      // The parent writes the grant into the task it admits. An Agent that asks the user runs in rpc, by its own tool.
      const toolName = mode === "rpc" ? LOOM_INTERACTIVE_SUBAGENT_TOOL : "subagent";
      const input = { agentScope: "user", agent, task };
      expect(await parent.emit("tool_call", { toolName, toolCallId: "call-1", input }, session)).toEqual([undefined]);
      const prompt = `Task: ${input.task}`;
      const script = join(temp, `${name}.json`);
      writeFileSync(script, JSON.stringify({ work: root, agentDir, extension: join(PACKAGE, "pi/extension.ts"), agent, prompt, turns }));
      const child = await runChild(mode, script, prompt, root);
      const kept = readdirSync(subagents).filter((file) => file.endsWith(".pi-child-stop.json"));
      const runnerRunsBeforeParent = existsSync(runnerLog) ? readFileSync(runnerLog, "utf8").trim().split("\n").filter(Boolean).length : 0;
      afterChildExit?.(root);
      const settled = await parent.emit("tool_result", {
        toolName, toolCallId: "call-1", input, content: [], isError: false,
        details: { mode: "single", results: [{ agent, task, exitCode: 0, messages: child.messages }] },
      }, session);
      const runnerRunsTotal = existsSync(runnerLog) ? readFileSync(runnerLog, "utf8").trim().split("\n").filter(Boolean).length : 0;
      const attempt = latestAttemptDigest(JSON.parse(readFileSync(graphPath, "utf8")));
      const open = attempt === null ? null : readKeptStopChecks(attempt);
      const left = readdirSync(subagents).filter((file) => /(?:pi-child-stop|-stop-check)\.json$/u.test(file));
      return {
        root, child, kept, left, open,
        runnerRunsBeforeParent,
        runnerRunsTotal,
        settled: JSON.stringify(settled),
        graph: JSON.parse(readFileSync(graphPath, "utf8")) as Record<string, unknown>,
      };
    });
  } finally {
    stderr.mockRestore();
  }
}

const lastText = ({ messages }: Child): string => JSON.stringify(messages.filter(({ role }) => role === "assistant").at(-1)?.content);

const implementation = (turns: readonly Turn[]): Run => {
  const planFile = join(temp, "plan.md");
  writeFileSync(planFile, "# Plan\n");
  return {
    mode: "json", agent: "code-implementer-agent", turns,
    task: "Task ID: T1\nUse the code-implementer skill. Implement and test.",
    files: { [IMPL]: 'export const ledger = (): string => "before";\n', "runner.mjs": RUNNER },
    graph: {
      ...i6Graph([waivedTask("T1", "existing-tests-sufficient")]),
      verification_manifest: frozenDocument({
        affectedRunner: { executable: "node", args: ["runner.mjs", "{files}"], cwd: ".", timeoutMs: 30_000, report: { kind: "required-file", path: AFFECTED_REPORT } },
        taskMutationCheck: "off",
      }),
      spec_trace_version: 2, plan_file: planFile, phase_artifacts: { architecture: planFile }, skipped_phases: ["plan-alignment"],
    },
  };
};

it("the child loads the extension it is given, nothing else its agent directory holds, and connects nowhere", async () => {
  const root = join(temp, "hermetic");
  const own = join(root, "pi-agent");
  const [loaded, connected] = [join(root, "loaded.json"), join(root, "connected.txt")];
  write(own, "AGENTS.md", "PLANTED CONTEXT\n");
  write(own, "extensions/planted.ts", 'export default (pi) => { pi.registerCommand("planted-extension", { description: "planted", handler: async () => {} }); };\n');
  write(own, "skills/planted-skill/SKILL.md", "---\nname: planted-skill\ndescription: planted\n---\n# Planted\n");
  write(own, "prompts/planted-prompt.md", "planted\n");
  write(root, "given.ts", `
import { writeFileSync } from "node:fs";
export default (pi) => { pi.on("before_agent_start", ({ systemPrompt }) => {
  writeFileSync(${JSON.stringify(loaded)}, JSON.stringify({ systemPrompt, commands: pi.getCommands().map(({ name }) => name) }));
}); };
`);
  write(root, "no-network.mjs", `
import { appendFileSync } from "node:fs";
import { Socket } from "node:net";
Socket.prototype.connect = () => { appendFileSync(${JSON.stringify(connected)}, "tried\\n"); throw new Error("no network here"); };
`);
  write(root, "script.json", JSON.stringify({ work: root, agentDir: own, extension: join(root, "given.ts"), agent: "one", prompt: "go", turns: [{ text: "done" }] }));

  const child = await withEnvOverlay({ ...NO_PARENT_MODEL_ENV, PI_CODING_AGENT_DIR: own, HOME: join(temp, "home") }, () =>
    runChild("json", join(root, "script.json"), "go", root, ["--import", join(root, "no-network.mjs")]));

  expect(lastText(child), child.stderr).toContain("done");
  const { systemPrompt, commands } = JSON.parse(readFileSync(loaded, "utf8")) as Readonly<{ systemPrompt: string; commands: readonly string[] }>;
  expect(systemPrompt).toContain("LOOM_PI_AGENT_ID:one");
  expect(systemPrompt).not.toContain("PLANTED CONTEXT");
  expect(commands).toEqual([]);
  expect(existsSync(connected)).toBe(false);
}, 60_000);

describe("a held child of the installed Pi", () => {
  it("json: repairs the failing test it is held over, reuses its verified stop receipt in the parent, and its last message is its answer", async () => {
    const run = await spawnedAndSettled("repaired", implementation([
      { write: { path: IMPL, content: BROKEN } }, { text: "FIRST: done" },
      { write: { path: IMPL, content: FIXED } }, { text: "SECOND: the whole report" }, { text: "THIRD: never asked for" },
    ]));
    const holds = run.child.holds;
    expect(holds, holds.join("\n\n")).toHaveLength(1);
    expect(holds[0]).toContain(TEST_NAME);
    expect(holds[0]).toContain(FINAL_REPORT_REQUEST);
    expect(readFileSync(join(run.root, IMPL), "utf8")).toBe(FIXED);
    expect(lastText(run.child)).toContain("SECOND: the whole report");
    expect(run.child.events).not.toContain("extension_error");
    expect(run.kept).toHaveLength(1);
    expect(run.left).toEqual([]);
    expect(run.settled).not.toContain(TEST_NAME);
    expect(run.settled).toContain("stop checks: every acceptance, affected-test, Task mutation, Task owner and lint check that ran for T1 passes");
    expect(run.settled).toContain("this child checked itself and was held open 1 time(s) before it ended");
    // Child ran the runner twice (fail -> hold, then fix -> pass + receipt); parent verified the receipt and ran it 0 times (loom#624).
    expect(run.runnerRunsBeforeParent).toBe(2);
    expect(run.runnerRunsTotal).toBe(2);
  }, 60_000);

  it("json: re-runs stop checks in the parent when the workspace drifts after the child exited (loom#624)", async () => {
    const run = await spawnedAndSettled("drifted", {
      ...implementation([{ write: { path: IMPL, content: FIXED } }, { text: "DONE: clean" }]),
      afterChildExit: (repoRoot) => {
        writeFileSync(join(repoRoot, IMPL), BROKEN);
      },
    });
    expect(run.child.holds).toHaveLength(0);
    expect(run.runnerRunsBeforeParent).toBe(1);
    // Workspace drifted after child exit -> parent rejected receipt and re-ran the affected runner, catching the regression.
    expect(run.runnerRunsTotal).toBe(2);
    expect(run.settled).toContain(TEST_NAME);
    expect(run.left).toEqual([]);
  }, 60_000);

  it("json: is let go at the cap, and its parent says that it was held", async () => {
    const again = { text: "it cannot be repaired" };
    const run = await spawnedAndSettled("capped", implementation([{ write: { path: IMPL, content: BROKEN } }, again, again, again, again, { text: "never asked for" }]));
    expect(run.child.holds, run.child.stderr).toHaveLength(AFFECTED_STOP_CHECK_MAX_BLOCKS);
    expect(lastText(run.child)).toContain(again.text);
    expect(run.settled).toContain(TEST_NAME);
    expect(run.settled).toContain(`this child was held open ${AFFECTED_STOP_CHECK_MAX_BLOCKS} time(s), and its last check of itself did not decide: `);
    // Counted by the child through the real extension, and not once more by the parent that only reports.
    expect(run.open).toEqual({ ok: true, value: { open: [{ check: "affected", standing: STILL_FAILED }], holds: AFFECTED_STOP_CHECK_MAX_BLOCKS } });
    expect(run.left).toEqual([]);
  }, 60_000);

  it("rpc: a specify child repairs the spec the next phase refuses, and its parent moves the phase", async () => {
    const specDir = ".claude/specs/2026-12-28-run";
    const spec = `${specDir}/spec.md`;
    const run = await spawnedAndSettled("specified", {
      mode: "rpc", agent: "specify-agent", task: `Use the specify skill. Write the specification to ${spec}.`, files: { "README.md": "# Fixture\n" },
      graph: {
        current_phase: "specify", phase_artifacts: {}, skipped_phases: ["brainstorm"], spec_file: null, plan_file: null,
        spec_dir: specDir, tasks: [], wave_gates: {},
      },
      turns: [
        { write: { path: spec, content: "# spec\n" } }, { text: "FIRST: written" },
        { write: { path: spec, content: CANONICAL_SPEC } }, { text: "SECOND: the whole report" }, { text: "THIRD: never asked for" },
      ],
    });
    const holds = run.child.holds;
    expect(holds, run.child.stderr).toHaveLength(1);
    expect(holds[0]).toContain("is not a canonical specification");
    expect(lastText(run.child)).toContain("SECOND: the whole report");
    expect(run.child.events).not.toContain("extension_error");
    expect(run.graph).toMatchObject({ phase_artifacts: { specify: expect.stringContaining(spec) } });
    expect(run.left).toEqual([]);
  }, 60_000);
});
