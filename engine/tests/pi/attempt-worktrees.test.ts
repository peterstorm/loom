/**
 * Implementation attempts in worktrees of their own on Pi (ADR-0167), through
 * the real extension over a real repository: Loom makes each child's worktree
 * before it starts, confines the child's edits to it, and installs its files
 * when its result settles. A batch that is refused leaves nothing behind.
 */
import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeEach, chai, describe, expect, it, vi } from "vitest";
import { PI_SUBAGENT_ENV } from "../../../pi/subagent-process";
import { piGrantedAgentId } from "../../../pi/write-grant";
import { isRecord } from "../../src/core/plain-record";
import { parseReportSummary } from "../../src/core/structured-test-report";
import type { VerificationPolicy } from "../../src/core/verification-policy";
import { epochOf, fsSessionRegistry, parseAgentType, parseSessionId } from "../../src/machine";
import { NO_HOOKS } from "../../src/utils/git-execution-policy";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";
import { armedTask } from "../fixtures/claude-implementation-attempt";
import { engineRunOrigin } from "../fixtures/engine-run-policy";
import { applyEnvOverlayUntilRestored, withEnvOverlay } from "../fixtures/env-overlay";
import { piProcess, type FakePi } from "../fixtures/fake-pi";
import { fixturePiAgentDirectory } from "../fixtures/fixture-pi-agent-directory";
import { gitOnlyPath } from "../fixtures/git-only-path";
import { withGitShim } from "../fixtures/git-path-shim";
import { committedRepository, gitResult, write } from "../fixtures/git-repository";
import { frozenDocument } from "../fixtures/manifest-documents";
import { AFFECTED_RUNNER } from "../fixtures/stop-check-runners";
import { graphFixture } from "../fixtures/task-lifecycle";

const PACKAGE = fileURLToPath(new URL("../../../", import.meta.url));
const temp = canonicalTempDir("loom-pi-attempt-worktrees-");
const piAgentDir = join(temp, "pi-agent");
mkdirSync(join(temp, "home"));
execFileSync("bash", [join(PACKAGE, "scripts/sync-pi-agents.sh")], {
  cwd: PACKAGE,
  env: { ...process.env, PI_CODING_AGENT_DIR: piAgentDir, HOME: join(temp, "home"), PI_PROVIDER: "", PI_MODEL: "" },
});
cpSync(join(fixturePiAgentDirectory(), "models.json"), join(piAgentDir, "models.json"));

const NOTHING_TO_TEST: VerificationPolicy = {
  regression: { kind: "waived", reason: "documentation-only" },
  newTests: { kind: "waived", reason: "documentation-only" },
};

let count = 0;
let root: string;
/** Where the extension's process runs: not the project, and not `engine/`, whose graph is no case's own (loom#484). */
let elsewhere: string;
let restore: () => void;
const started = process.cwd();
beforeEach(() => {
  root = join(temp, `project-${count += 1}`);
  elsewhere = join(temp, `elsewhere-${count}`);
  mkdirSync(root);
  mkdirSync(elsewhere);
  process.chdir(elsewhere);
  committedRepository(root, { ".gitignore": ".pi/state/\ngen/\n", "src/one.ts": "one\n", "src/two.ts": "two\n", "src/shared.ts": "old\n" });
  // Uncommitted, so only a prepared worktree holds it.
  write(root, "src/shared.ts", "new\n");
  restore = applyEnvOverlayUntilRestored({
    LOOM_STATE_PATH: undefined, LOOM_ORCHESTRATION_RUNS_ROOT: undefined, LOOM_ORCHESTRATION_RUN_DIR: undefined,
    PI_CODING_AGENT_DIR: piAgentDir, LOOM_SUBAGENT_DIR: join(temp, `subagents-${count}`),
  });
});
afterEach(() => { process.chdir(started); restore(); });
afterAll(() => rmSync(temp, { recursive: true, force: true }));

const statePath = () => join(root, ".pi", "state", "active_task_graph.json");
const savedGraph = () => JSON.parse(readFileSync(statePath(), "utf8")) as { tasks: Record<string, unknown>[] };
const savedTask = (id: string) => savedGraph().tasks.find((task) => task["id"] === id);
const worktrees = () => gitResult(root, ["worktree", "list", "--porcelain"]).stdout.split("\n").flatMap((line) => line.startsWith("worktree ") ? [line.slice(9)] : []).slice(1);
const inMain = (path: string) => readFileSync(join(root, path), "utf8");

const manifest = (use: "on" | "off") => frozenDocument({ attemptWorktrees: { use, ignoredFiles: [] }, affectedRunner: AFFECTED_RUNNER, taskMutationCheck: "off" });

function plan(
  use: "on" | "off" = "on",
  files: Readonly<Record<string, readonly string[]>> = { T1: ["src/one.ts"], T2: ["src/two.ts"] },
  policy: VerificationPolicy = NOTHING_TO_TEST,
): void {
  const document = join(temp, "plan.md");
  writeFileSync(document, "# Plan\n");
  write(root, ".pi/state/active_task_graph.json", JSON.stringify({
    ...graphFixture(Object.entries(files).map(([id, list]) => armedTask(list, policy, id))),
    plan_file: document, phase_artifacts: { architecture: document }, skipped_phases: ["plan-alignment"],
    verification_manifest: manifest(use),
    ...(policy.regression.kind === "required" ? { test_evidence: { kind: "engine-run", manifestDigest: manifest(use).manifestDigest, adoptedBy: "population" } } : {}),
  }));
}

type Item = { agent: string; task: string; cwd?: string };
const item = (id: string): Item => ({ agent: "code-implementer-agent", task: `Task ID: ${id}\nUse the code-implementer skill. Implement and test.` });
/** A headless session. What the extension tells its user without asking for a UI first, such as a TaskGraph it cannot resume, fails the case in its own words (loom#484). */
const session = (id: string, cwd: string = root) => ({
  cwd, sessionManager: { getSessionId: () => id }, hasUI: false,
  ui: { notify: (message: string): never => { throw new Error(`the extension told its user: ${message}`); } },
});
const PARENT = "019fca39-f989-7510-8e62-50dadbcae001";
const CHILD = "019fca39-f989-7510-8e62-50dadbcae002";

// A refusal is longer than the 40 characters a failed comparison prints by default, and its cause is at the end (loom#484).
chai.config.truncateThreshold = 4_000;
/** What each handler answers a tool call with. A refusal is given as its reason, because a failed comparison of the whole answer prints "…(1)" for it (loom#484). */
const answers = (given: readonly unknown[]) => given.map((answer) => isRecord(answer) && answer["block"] === true ? `refused: ${String(answer["reason"])}` : answer);
const dispatch = async (pi: FakePi, toolCallId: string, tasks: Item[], sessionCwd: string = root) =>
  answers(await pi.emit("tool_call", { toolName: "subagent", toolCallId, input: { tasks, agentScope: "user" } }, session(PARENT, sessionCwd)));
const finish = (pi: FakePi, toolCallId: string, tasks: readonly Item[], exitCode = 0) => pi.emit("tool_result", {
  toolName: "subagent", toolCallId, content: [],
  details: { results: tasks.map(({ agent, task }) => ({ agent, task, exitCode, messages: [{ role: "assistant", content: [{ type: "text", text: "Task completed" }] }] })) },
}, session(PARENT));

describe("a Pi batch whose attempts have worktrees of their own", () => {
  it("starts each child in one that holds the main tree's uncommitted work, and installs what each did", async () => {
    plan();
    const pi = piProcess();
    const tasks = [item("T1"), item("T2")];
    expect(await dispatch(pi, "call-1", tasks)).toEqual([undefined]);

    const [one, two] = tasks.map(({ cwd }) => cwd ?? "none");
    expect(worktrees().sort()).toEqual([one, two].sort());
    expect(one).toMatch(new RegExp(`^${root}/\\.pi/worktrees/agent-`));
    for (const path of [one!, two!]) expect(readFileSync(join(path, "src/shared.ts"), "utf8")).toBe("new\n");
    // The project does not ignore the worktrees; Git must not list them in the main tree.
    expect(gitResult(root, ["status", "--porcelain", "--untracked-files=all"]).stdout).toBe(" M src/shared.ts\n");

    write(one!, "src/one.ts", "one, done\n");
    write(two!, "src/two.ts", "two, done\n");
    expect([inMain("src/one.ts"), inMain("src/two.ts")]).toEqual(["one\n", "two\n"]);
    await finish(pi, "call-1", tasks);
    expect([savedTask("T1")?.["status"], savedTask("T2")?.["status"]]).toEqual(["implemented", "implemented"]);
    expect([inMain("src/one.ts"), inMain("src/two.ts")]).toEqual(["one, done\n", "two, done\n"]);
  });

  it.runIf(process.platform === "linux").each([["on", [expect.stringContaining("no sandbox is installed (bubblewrap)")]], ["off", []]] as const)("says on stderr when children in worktrees of their own (%s) are not confined", async (use, notices) => {
    const gitOnly = gitOnlyPath(join(temp, `no-sandbox-${use}`));
    plan(use);
    const written = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    try {
      expect(await withEnvOverlay({ PATH: gitOnly }, () => dispatch(piProcess(), "call-1", [item("T1")]))).toEqual([undefined]);
      expect(written.mock.calls.map(([text]) => String(text)).filter((text) => text.includes("containment is off"))).toEqual(notices);
    } finally {
      written.mockRestore();
    }
  });

  it.runIf(process.platform === "linux")("asks the shell with the settings the child's worktree holds, not an ignored file only the main tree has", async () => {
    const bash = execFileSync("/bin/sh", ["-c", "command -v bash"], { encoding: "utf8" }).trim();
    const shells = mkdtempSync(join(temp, "shells-"));
    symlinkSync(bash, join(shells, "sh"));
    write(shells, "bwrap", "#!/bin/sh\nexit 0\n");
    chmodSync(join(shells, "bwrap"), 0o755);
    // The user's own setting is a shell that skips BASH_ENV; the project overrides it in a file Git ignores.
    const user = mkdtempSync(join(temp, "user-"));
    cpSync(piAgentDir, user, { recursive: true });
    writeFileSync(join(user, "settings.json"), JSON.stringify({ shellPath: join(shells, "sh") }));
    plan();
    write(root, ".git/info/exclude", ".pi/settings.json\n");
    write(root, ".pi/settings.json", JSON.stringify({ shellPath: bash }));
    const written = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    try {
      expect(await withEnvOverlay({ PATH: `${shells}:${process.env.PATH}`, PI_CODING_AGENT_DIR: user }, () => dispatch(piProcess(), "call-1", [item("T1")]))).toEqual([undefined]);
      expect(written.mock.calls.map(([text]) => String(text)).filter((text) => text.includes("containment is off")))
        .toEqual([expect.stringContaining(`${join(shells, "sh")}, which does not read BASH_ENV`)]);
    } finally {
      written.mockRestore();
    }
  });

  it("has a child's shells read the confining script, and leaves the parent's alone", () => {
    const child = join(root, ".pi", "worktrees", "agent-1");
    mkdirSync(child, { recursive: true });
    const register = `const { piProcess } = await import(${JSON.stringify(join(PACKAGE, "engine/tests/fixtures/fake-pi.ts"))}); piProcess(); console.log("BASH_ENV=" + process.env.BASH_ENV);`;
    const { BASH_ENV: _own, ...env } = process.env;
    const bashEnvOf = (cwd: string) => execFileSync("bun", ["-e", register], { cwd, env, encoding: "utf8" }).split("\n").filter((line) => line.startsWith("BASH_ENV="));
    expect(bashEnvOf(child)).toEqual([`BASH_ENV=${join(PACKAGE, "hooks", "scripts", "confine-bash.sh")}`]);
    expect(bashEnvOf(root)).toEqual(["BASH_ENV=undefined"]);
  });

  it("lets a child edit its own worktree and refuses the main tree", async () => {
    plan();
    const pi = piProcess();
    const tasks = [item("T1")];
    expect(await dispatch(pi, "call-1", tasks)).toEqual([undefined]);
    const child = session(CHILD, tasks[0]!.cwd);
    await pi.emit("before_agent_start", { prompt: `Task: ${tasks[0]!.task}`, systemPrompt: "<!-- LOOM_PI_AGENT_ID:code-implementer-agent -->" }, child);
    const edit = async (path: string) => answers(await pi.emit("tool_call", { toolName: "write", toolCallId: "w", input: { path, content: "x" } }, child));

    expect(await edit("src/one.ts")).toEqual([undefined]);
    expect(await edit(join(root, "src/one.ts"))).toEqual([expect.stringMatching(/^refused: .*works in its own worktree/su)]);
    // Pi takes each of these for a file outside the worktree, whatever they look like to the guard.
    for (const spelling of [`@${join(root, "src/one.ts")}`, "~/one.ts", `file://${join(root, "src/one.ts")}`]) {
      expect(await edit(spelling), spelling).toEqual([expect.stringMatching(/^refused: .*which Pi would read as another path/su)]);
    }
    await pi.emit("session_shutdown", {}, child);
    await finish(pi, "call-1", tasks, 1);
  });

  it("tells the parent session to dispatch the Wave, and never a child", async () => {
    plan();
    // The process's directory holds no graph, so LOOM_STATE_PATH names the project's graph for the resume text.
    const context = expect.objectContaining({ message: expect.objectContaining({ customType: "loom-context" }) });
    const answersTo = (prompt: string, marker?: string) => withEnvOverlay(
      { LOOM_STATE_PATH: statePath(), [PI_SUBAGENT_ENV]: marker },
      () => piProcess().emit("before_agent_start", { prompt, systemPrompt: "" }, session(CHILD)),
    );
    expect(await answersTo("continue")).toContainEqual(context);
    expect(await answersTo("Task: do T1", "1")).not.toContainEqual(context);
  });

  it("has a retry continue what the failed attempt changed, and start over from the main tree when it changed nothing", async () => {
    plan();
    const pi = piProcess();
    const first = [item("T1"), item("T2")];
    expect(await dispatch(pi, "call-1", first)).toEqual([undefined]);
    write(first[0]!.cwd!, "src/one.ts", "half done\n");
    await finish(pi, "call-1", first, 1);
    expect([savedTask("T1")?.["status"], inMain("src/one.ts")]).toEqual(["pending", "one\n"]);
    write(root, "src/two.ts", "a person's edit\n");

    const second = [item("T1"), item("T2")];
    expect(await dispatch(pi, "call-2", second)).toEqual([undefined]);
    expect(second[0]!.cwd).not.toBe(first[0]!.cwd);
    expect(readFileSync(join(second[0]!.cwd!, "src/one.ts"), "utf8")).toBe("half done\n");
    expect(readFileSync(join(second[1]!.cwd!, "src/two.ts"), "utf8")).toBe("a person's edit\n");
    write(second[0]!.cwd!, "src/one.ts", "done\n");
    write(second[1]!.cwd!, "src/two.ts", "done on top\n");
    await finish(pi, "call-2", second);
    expect([inMain("src/one.ts"), inMain("src/two.ts")]).toEqual(["done\n", "done on top\n"]);
  });

  it("removes the worktrees of a batch it refuses, and gives each item its own cwd back", async () => {
    plan("on", { T1: ["src/one.ts"], T2: ["gen"] });
    write(root, "gen/made.txt", "ignored as a whole\n");
    const tasks: Item[] = [{ ...item("T1"), cwd: "." }, item("T2")];
    expect(await dispatch(piProcess(), "call-1", tasks)).toEqual([expect.stringMatching(/^refused: .*the worktree of Task T2 is not ready: Git ignores the declared directory gen/su)]);
    expect(worktrees()).toEqual([]);
    expect(existsSync(join(root, ".pi", "worktrees"))).toBe(true);
    expect(tasks.map((entry) => [entry.cwd, "cwd" in entry])).toEqual([[".", true], [undefined, false]]);
    expect(tasks.some(({ task }) => task.includes("LOOM_PI_WRITE_GRANT"))).toBe(false);
    expect(savedTask("T1")?.["active_implementation_attempt"]).toBeUndefined();
  });

  it("leaves nothing of a batch when only its second worktree cannot be made", async () => {
    plan();
    const seen = join(temp, `seen-${count}`);
    const tasks: Item[] = [{ ...item("T1"), cwd: "." }, item("T2")];
    const second = { command: ["-C", root, ...NO_HOOKS, "worktree", "add"], script: `[ -e ${seen} ] && exit 1\n: > ${seen}` };
    await withGitShim(join(temp, `bin-${count}`), second, async () =>
      expect(await dispatch(piProcess(), "call-1", tasks)).toEqual([expect.stringMatching(/^refused: .*git worktree/su)]));
    expect(existsSync(seen)).toBe(true);
    expect(worktrees()).toEqual([]);
    expect(tasks.map((entry) => [entry.cwd, "cwd" in entry])).toEqual([[".", true], [undefined, false]]);
    expect(savedTask("T1")?.["active_implementation_attempt"]).toBeUndefined();
  });

  it("refuses a batch whose project stopped isolating its attempts while its worktrees were made", async () => {
    plan("off");
    const sharing = join(temp, `sharing-${count}.json`);
    cpSync(statePath(), sharing);
    plan("on");
    const switched = { command: ["-C", root, ...NO_HOOKS, "worktree", "add"], script: `cp -f ${sharing} ${statePath()}` };
    const tasks = [item("T1")];
    await withGitShim(join(temp, `bin-${count}`), switched, async () =>
      expect(await dispatch(piProcess(), "call-1", tasks)).toEqual([expect.stringMatching(/^refused: .*no longer gives attempts worktrees/su)]));
    expect([worktrees(), "cwd" in tasks[0]!, savedTask("T1")?.["active_implementation_attempt"]]).toEqual([[], false, undefined]);
  });

  it("judges a child's engine runs at the worktree it worked in, and counts none made elsewhere", async () => {
    const files = { T1: ["src/one.ts"], T2: ["src/two.ts"], T3: ["src/three.ts"] };
    plan("on", files, { regression: { kind: "required" }, newTests: { kind: "waived", reason: "documentation-only" } });
    const pi = piProcess();
    const tasks = [item("T1"), item("T2"), item("T3")];
    expect(await dispatch(pi, "call-1", tasks)).toEqual([undefined]);
    // What `helper run-tests` records for each child: T1 ran in its worktree, T2 in the main tree, T3 not at all.
    for (const [task, ranIn] of [[tasks[0]!, tasks[0]!.cwd!], [tasks[1]!, root]] as const) {
      const agentId = piGrantedAgentId(/LOOM_PI_WRITE_GRANT:([0-9a-f]{64})/.exec(task.task)?.[1] ?? "");
      const [session, type] = [parseSessionId(PARENT), parseAgentType(task.agent)];
      if (agentId === null || session === null || type === null) throw new Error("the child has no epoch");
      fsSessionRegistry.appendEvidence(session, epochOf(agentId, type), [{
        kind: "TestRun", origin: engineRunOrigin(ranIn, manifest("on").manifestDigest), command: "run", exit: 0, report: parseReportSummary(1, 0, "junit-xml", undefined),
      }]);
    }
    for (const [index, path] of ["src/one.ts", "src/two.ts", "src/three.ts"].entries()) write(tasks[index]!.cwd!, path, "done\n");
    await finish(pi, "call-1", tasks);
    expect(["T1", "T2", "T3"].map((id) => savedTask(id)?.["status"])).toEqual(["implemented", "pending", "pending"]);
    expect(inMain("src/one.ts")).toBe("done\n");
    expect(inMain("src/two.ts")).toBe("two\n");
  });

  it("starts a single child at its worktree's root, whatever directory of the project the spawn named", async () => {
    plan();
    const pi = piProcess();
    const input = { ...item("T1"), cwd: "src", agentScope: "user" };
    const subagent = (event: "tool_call" | "tool_result", more: object) =>
      pi.emit(event, { toolName: "subagent", toolCallId: "call-1", input, ...more }, session(PARENT));
    expect(answers(await subagent("tool_call", {}))).toEqual([undefined]);
    expect(worktrees()).toEqual([input.cwd]);
    write(input.cwd, "src/one.ts", "one, done\n");
    await subagent("tool_result", { content: [], details: { results: [{ agent: input.agent, task: input.task, exitCode: 0, messages: [{ role: "assistant", content: [{ type: "text", text: "Task completed" }] }] }] } });
    expect([savedTask("T1")?.["status"], inMain("src/one.ts")]).toEqual(["implemented", "one, done\n"]);
  });

  it("clears settled attempts' worktrees at the next dispatch", async () => {
    plan();
    const pi = piProcess();
    const first = [item("T1")];
    expect(await dispatch(pi, "call-1", first)).toEqual([undefined]);
    write(first[0]!.cwd!, "src/one.ts", "done\n");
    await finish(pi, "call-1", first);
    expect(worktrees()).toEqual([first[0]!.cwd]);
    const second = [item("T2")];
    expect(await dispatch(pi, "call-2", second)).toEqual([undefined]);
    expect(worktrees()).toEqual([second[0]!.cwd]);
    await finish(pi, "call-2", second, 1);
  });

  it("makes none for a project that shares the main tree", async () => {
    plan("off");
    const pi = piProcess();
    const tasks = [item("T1")];
    expect(await dispatch(pi, "call-1", tasks)).toEqual([undefined]);
    expect([worktrees(), "cwd" in tasks[0]!, existsSync(join(root, ".pi", "worktrees"))]).toEqual([[], false, false]);
    await finish(pi, "call-1", tasks, 1);
  });

  describe("dispatched while the extension's process runs in another directory", () => {
    const amend = (change: object) =>
      write(root, ".pi/state/active_task_graph.json", JSON.stringify({ ...savedGraph(), ...change }));

    it("is ordered by its own graph and that project's files, not by a corrupt graph where the process runs (loom#484)", async () => {
      write(elsewhere, ".claude/state/active_task_graph.json", "{}");
      plan("off");
      write(root, "plans/plan.md", "# Plan\n");
      amend({ plan_file: "plans/plan.md", phase_artifacts: { architecture: "plans/plan.md" } });
      const pi = piProcess();
      const tasks = [item("T1")];
      expect(await dispatch(pi, "call-1", tasks)).toEqual([undefined]);
      await finish(pi, "call-1", tasks, 1);
    });

    it("is refused out of its own graph's phase order, though no graph is where the process runs", async () => {
      plan("off");
      amend({ current_phase: "specify" });
      expect(await dispatch(piProcess(), "call-1", [item("T1")])).toEqual([expect.stringContaining("Invalid phase transition: specify → execute")]);
    });

    it("is ordered by the graph of the repository its items name, not by the session's own, which would admit it", async () => {
      plan("off");
      committedRepository(elsewhere, { ".gitignore": ".pi/state/\n" });
      write(elsewhere, ".pi/state/active_task_graph.json", JSON.stringify(savedGraph()));
      amend({ current_phase: "specify" });
      expect(await dispatch(piProcess(), "call-1", [{ ...item("T1"), cwd: root }], elsewhere))
        .toEqual([expect.stringContaining("Invalid phase transition: specify → execute")]);
    });
  });
});
