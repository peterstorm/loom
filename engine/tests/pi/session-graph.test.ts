/**
 * Which TaskGraph governs a Pi session (loom#573). Pi can open a session of
 * one project while its process runs in another (`--session`, `--resume`), so
 * every reader asks for the graph of the session's directory. Here the process
 * runs in one project and the session works in a second, each with a graph of
 * its own, and the real extension is driven through its events.
 */
import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LOOM_INTERACTIVE_SUBAGENT_TOOL } from "../../../pi/interactive-subagent";
import { readKeptStopChecks } from "../../src/orchestration/open-stop-checks-store";
import { StateManager } from "../../src/state-manager";
import type { TaskGraph } from "../../src/types";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";
import { armedTask } from "../fixtures/claude-implementation-attempt";
import { applyEnvOverlayUntilRestored } from "../fixtures/env-overlay";
import { piProcess, type FakePi } from "../fixtures/fake-pi";
import { fixturePiAgentDirectory } from "../fixtures/fixture-pi-agent-directory";
import { committedRepository, write } from "../fixtures/git-repository";
import { frozenDocument } from "../fixtures/manifest-documents";
import { CANONICAL_SPEC } from "../fixtures/spec-index-fixture";
import { AFFECTED_RUNNER } from "../fixtures/stop-check-runners";
import { graphFixture } from "../fixtures/task-lifecycle";

const PACKAGE = fileURLToPath(new URL("../../../", import.meta.url));
const temp = canonicalTempDir("loom-pi-session-graph-");
const agents = join(temp, "pi-agent");
mkdirSync(join(temp, "home"));
execFileSync("bash", [join(PACKAGE, "scripts/sync-pi-agents.sh")], {
  cwd: PACKAGE,
  env: { ...process.env, PI_CODING_AGENT_DIR: agents, HOME: join(temp, "home"), PI_PROVIDER: "", PI_MODEL: "" },
});
cpSync(join(fixturePiAgentDirectory(), "models.json"), join(agents, "models.json"));

const SESSION = "019fca39-f989-7510-8e62-50dadbcaf001";
const GRAPH = ".pi/state/active_task_graph.json";
/** What makes a project a Loom checkout: settlement then restores the attempt's own runtime writes. */
const RUNTIME_PACKAGE = {
  "engine/src/one.ts": "one\n", "pi/extension.ts": "one\n", "package.json": "{}\n",
  "engine/package.json": "{}\n", "engine/bun.lock": "\n",
};
const WAIVED ={ kind: "waived", reason: "documentation-only" } as const;

let count = 0;
/** Where Pi's process runs, and the project its session belongs to. */
let processProject: string;
let sessionProject: string;
let subagents: string;
let restore: () => void;
const started = process.cwd();

beforeEach(() => {
  count += 1;
  [processProject, sessionProject] = ["process", "session"].map((name) => {
    const root = join(temp, `${name}-${count}`);
    mkdirSync(root);
    committedRepository(root, { ".gitignore": ".pi/\n", "src/one.ts": "one\n", ...RUNTIME_PACKAGE });
    return root;
  }) as [string, string];
  subagents = join(temp, `subagents-${count}`);
  process.chdir(processProject);
  restore = applyEnvOverlayUntilRestored({
    LOOM_STATE_PATH: undefined, LOOM_ORCHESTRATION_RUNS_ROOT: undefined, LOOM_ORCHESTRATION_RUN_DIR: undefined,
    PI_CODING_AGENT_DIR: agents, LOOM_SUBAGENT_DIR: subagents,
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  process.chdir(started);
  restore();
});
afterAll(() => rmSync(temp, { recursive: true, force: true }));

/** Give `root` a graph in execution whose one Task is `id`. */
function orchestrate(root: string, id: string): void {
  const plan = join(root, ".pi", "plan.md");
  write(root, GRAPH, JSON.stringify({
    ...graphFixture([armedTask(["engine/src/one.ts"], { regression: WAIVED, newTests: WAIVED }, id)]),
    plan_file: plan, phase_artifacts: { architecture: plan }, skipped_phases: ["plan-alignment"],
    verification_manifest: frozenDocument({ attemptWorktrees: { use: "off", ignoredFiles: [] }, affectedRunner: AFFECTED_RUNNER, taskMutationCheck: "off" }),
  }));
  writeFileSync(plan, "# Plan\n");
}
const graphBytes = (root: string): string => readFileSync(join(root, GRAPH), "utf8");
const onlyTask = (root: string) => (JSON.parse(graphBytes(root)) as TaskGraph).tasks[0];

/** Pi's context for a session that works in `cwd`, and everything it was told. */
function sessionIn(cwd: string) {
  const told: Array<readonly [string, string]> = [];
  return {
    told,
    context: {
      cwd, hasUI: true, sessionManager: { getSessionId: () => SESSION }, abort: () => undefined,
      ui: { notify: (message: string, level: string) => { told.push([level, message]); } },
    },
  };
}
const toolCall = async (cwd: string, toolName: string, input: Record<string, unknown>, pi: FakePi = piProcess()) =>
  (await pi.emit("tool_call", { toolName, toolCallId: "call-1", input }, sessionIn(cwd).context))[0];
const REFUSED = expect.objectContaining({ block: true });

describe("a Pi session of one project in a process of another: direct edits and the state file", () => {
  const edit = (path: string) => toolCall(sessionProject, "write", { path, content: "x" });

  it("guards the session's project when only it has a graph", async () => {
    orchestrate(sessionProject, "T1");
    expect(await edit("src/one.ts")).toEqual(REFUSED);
    expect(await toolCall(sessionProject, "bash", { command: `rm ${GRAPH}` })).toEqual(REFUSED);
  });

  it("leaves the session's work alone when only the process's project has a graph", async () => {
    orchestrate(processProject, "T1");
    expect(await edit("src/one.ts")).toBeUndefined();
    expect(await edit(join(processProject, "src/one.ts"))).toBeUndefined();
    expect(await toolCall(sessionProject, "bash", { command: `rm ${GRAPH}` })).toBeUndefined();
  });

  it("guards the session's project, not the process's, when both have one", async () => {
    orchestrate(processProject, "T1");
    orchestrate(sessionProject, "T2");
    expect(await edit("src/one.ts")).toEqual(REFUSED);
    expect(await edit(join(processProject, "src/one.ts"))).toBeUndefined();
  });

  it("lets LOOM_STATE_PATH decide before the session's directory", async () => {
    orchestrate(processProject, "T1");
    process.env["LOOM_STATE_PATH"] = join(processProject, GRAPH);
    expect(await edit("src/one.ts")).toBeUndefined();
    expect(await edit(join(processProject, "src/one.ts"))).toEqual(REFUSED);
  });

  it("refuses the call when the session's directory is gone, naming it", async () => {
    const gone = join(temp, "gone");
    expect(await toolCall(gone, "write", { path: "a.ts", content: "x" }))
      .toEqual({ block: true, reason: expect.stringMatching(new RegExp(`guard 'session-graph' crashed.*declared working directory ${gone} cannot be resolved`)) });
  });
});

describe("a Pi session of one project in a process of another: what it is told", () => {
  const resume = (cwd: string) => piProcess().emit("before_agent_start", { prompt: "continue", systemPrompt: "" }, sessionIn(cwd).context);
  const contextNaming = (id: string) => expect.objectContaining({
    message: expect.objectContaining({ customType: "loom-context", content: expect.stringContaining(id) }),
  });
  const status = async (cwd: string) => {
    const { context, told } = sessionIn(cwd);
    await piProcess().commands.get("loom-status")?.handler("", context);
    return told;
  };

  it("resumes and reports the session's graph, not the process's", async () => {
    orchestrate(processProject, "T71");
    orchestrate(sessionProject, "T72");
    const resumed = await resume(sessionProject);
    expect(resumed).toContainEqual(contextNaming("T72"));
    expect(resumed).not.toContainEqual(contextNaming("T71"));
    const [[level, report] = []] = await status(sessionProject);
    expect(level).toBe("info");
    expect(report).toContain("T72");
    expect(report).not.toContain("T71");
  });

  it("says nothing of an orchestration only the process's project has", async () => {
    orchestrate(processProject, "T71");
    expect(await resume(sessionProject)).not.toContainEqual(contextNaming("T71"));
    expect(await status(sessionProject)).toEqual([["info", "No active loom orchestration"]]);
  });

  it("says why when the session's directory is gone, never that no orchestration is active", async () => {
    const gone = join(temp, "gone");
    const named = expect.stringContaining(`declared working directory ${gone} cannot be resolved`);
    expect(await resume(gone)).toContainEqual(expect.objectContaining({
      message: expect.objectContaining({ customType: "loom-context-error", content: named }),
    }));
    expect(await status(gone)).toEqual([["error", named]]);
  });
});

describe("a batch whose items name a directory without a graph", () => {
  const agent = "code-implementer-agent";
  const task = "Task ID: T1\nUse the code-implementer skill. Implement and test.";
  /** Dispatch T1 with a cwd no graph governs, so the session's own graph is the one that applies. */
  const dispatch = (pi: FakePi) => {
    const nowhere = join(temp, `nowhere-${count}`);
    mkdirSync(nowhere);
    return toolCall(sessionProject, "subagent", { agent, task, cwd: nowhere, agentScope: "user" }, pi);
  };
  /** Settle the batch after the session pointer its dispatch wrote was lost: only the session's directory still names the graph. */
  const settle = (pi: FakePi, results: readonly Record<string, unknown>[]) => {
    const pointer = join(subagents, `${SESSION}.task_graph`);
    expect(readFileSync(pointer, "utf8")).toBe(join(sessionProject, GRAPH));
    rmSync(pointer);
    return pi.emit("tool_result", {
      toolName: "subagent", toolCallId: "call-1", input: {}, content: [], isError: false, details: { mode: "single", results },
    }, sessionIn(sessionProject).context);
  };
  const DONE = { agent, task, exitCode: 0, messages: [{ role: "assistant", content: [{ type: "text", text: "Task completed" }] }] };
  let untouched: string;

  beforeEach(() => {
    orchestrate(processProject, "T1");
    orchestrate(sessionProject, "T1");
    untouched = graphBytes(processProject);
  });
  afterEach(() => {
    expect(graphBytes(processProject)).toBe(untouched);
    for (const root of [processProject, sessionProject]) chmodSync(join(root, GRAPH), 0o644);
  });

  it("is registered in the session's graph, and its result settles there", async () => {
    const pi = piProcess();
    expect(await dispatch(pi)).toBeUndefined();
    expect(onlyTask(sessionProject)?.active_implementation_attempt).toBeDefined();
    write(sessionProject, "engine/src/one.ts", "done\n");
    const boundaries = vi.spyOn(StateManager.prototype, "withWriteBoundary");
    await settle(pi, [DONE]);
    expect(boundaries.mock.calls.map(([{ kind }]) => kind)).toEqual(["restoring", "restoring"]);
    expect(onlyTask(sessionProject)?.status).toBe("implemented");
  });

  it("releases a child that never answered in the session's graph", async () => {
    const pi = piProcess();
    expect(await dispatch(pi)).toBeUndefined();
    await settle(pi, []);
    expect(onlyTask(sessionProject)).toMatchObject({ status: "pending", implementation_attempt_history: [{ transition: "infrastructure-blocked" }] });
  });

  it("settles a result whose processing crashed in the session's graph", async () => {
    const pi = piProcess();
    expect(await dispatch(pi)).toBeUndefined();
    const update = StateManager.prototype.updateAndReturn;
    let calls = 0;
    vi.spyOn(StateManager.prototype, "updateAndReturn").mockImplementation(async function (this: StateManager, mutate) {
      calls += 1;
      if (calls === 2) throw new Error("injected result application failure");
      return update.call(this, mutate);
    });
    write(sessionProject, "engine/src/one.ts", "half done\n");
    const boundaries = vi.spyOn(StateManager.prototype, "withWriteBoundary");
    await settle(pi, [DONE]);
    expect(boundaries.mock.calls.map(([{ kind }]) => kind)).toEqual(["restoring", "restoring", "restoring"]);
    expect(JSON.stringify(onlyTask(sessionProject)?.implementation_attempt_history)).toContain("result-processing-crashed");
  });
});

describe("a child of a session's project in a process of another, held before it ends (ADR-0216)", () => {
  const CHILD = "019fca39-f989-7510-8e62-50dadbcaf002";
  const childContext = (entries: readonly unknown[]) => ({
    cwd: sessionProject, hasUI: false, sessionManager: { getSessionId: () => CHILD, getEntries: () => entries },
  });
  /** Spawn `agent` from the session's project and start it, as a child whose process runs in the other project. */
  const startChild = async (toolName: string, agent: string, task: string): Promise<FakePi> => {
    const input = { agent, task, agentScope: "user" };
    expect(await toolCall(sessionProject, toolName, input)).toBeUndefined();
    const child = piProcess();
    const prompt = { messageType: "user", prompt: `Task: ${input.task}`, systemPrompt: `<!-- LOOM_PI_AGENT_ID:${agent} -->` };
    await child.emit("before_agent_start", prompt, childContext([]));
    return child;
  };
  /** What the child is told when its run would end. */
  const heldOver = async (child: FakePi, entries: readonly unknown[] = []) =>
    JSON.stringify(await child.emit("agent_before_settle", { entries: [], continue: false, outcome: "completed" }, childContext(entries)));

  it("judges an implementation child by its session's graph and files, and counts the hold for that attempt", async () => {
    for (const root of [processProject, sessionProject]) orchestrate(root, "T1");
    const untouched = graphBytes(processProject);
    const child = await startChild("subagent", "code-implementer-agent", "Task ID: T1\nUse the code-implementer skill. Implement and test.");
    const path = "engine/src/one.ts";
    write(sessionProject, path, ["export const one = (n: number): string => n > 0", "  ? \"+\"", "  : n < 0", "    ? \"-\"", "    : \"0\";", ""].join("\n"));
    await child.emit("tool_result", { toolName: "write", toolCallId: "w", input: { path }, content: [], isError: false }, childContext([]));
    expect(await heldOver(child)).toContain(`${path}:3 [no-nested-ternary]`);
    const attempt = onlyTask(sessionProject)?.active_implementation_attempt?.authorityDigest;
    if (attempt === undefined) throw new Error("the dispatch reserved an attempt");
    expect(readKeptStopChecks(attempt)).toMatchObject({ ok: true, value: { holds: 1 } });
    expect(graphBytes(processProject)).toBe(untouched);
  });

  it("judges a phase child by the document in its session's project, not by the accepted one in the process's", async () => {
    const specDir = ".claude/specs/2026-12-28-run";
    const spec = `${specDir}/spec.md`;
    for (const [root, text] of [[processProject, CANONICAL_SPEC], [sessionProject, "# spec\n"]] as const) {
      write(root, spec, text);
      write(root, GRAPH, JSON.stringify({
        current_phase: "specify", phase_artifacts: {}, skipped_phases: ["brainstorm"], spec_file: null, plan_file: null,
        spec_dir: specDir, tasks: [], wave_gates: {},
      }));
    }
    const child = await startChild(LOOM_INTERACTIVE_SUBAGENT_TOOL, "specify-agent", `Use the specify skill. Write the specification to ${spec}.`);
    const wrote = { type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "w", name: "write", arguments: { path: spec } }] } };
    expect(await heldOver(child, [wrote])).toContain(`spec file ${spec} is not a canonical specification`);
  });
});
