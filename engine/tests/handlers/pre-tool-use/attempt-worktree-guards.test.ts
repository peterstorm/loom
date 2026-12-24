/**
 * Claude Code's hooks for an attempt with a worktree of its own (ADR-0167),
 * through the real handlers: the spawn is rewritten to start in one, the
 * agent's first write waits for it to be prepared, and its edits stay in it.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SUBAGENT_DIR } from "../../../src/config";
import { shouldBlockDirectEdit, type AttemptWriteTree, type EditTargets } from "../../../src/core/block-direct-edits";
import blockDirectEdits from "../../../src/handlers/pre-tool-use/block-direct-edits";
import guardRedThenGreen from "../../../src/handlers/pre-tool-use/guard-red-then-green";
import guardSubagentAuthority from "../../../src/handlers/pre-tool-use/guard-subagent-authority";
import readyWorktree from "../../../src/handlers/pre-tool-use/ready-attempt-worktree";
import { confineSessionShells, recordUnconfinedReport, unconfinedReported } from "../../../src/orchestration/session-bash-environment";
import { claudeContainmentFault, createValidateTaskExecutionHandler } from "../../../src/handlers/pre-tool-use/validate-task-execution";
import { fsSessionRegistry } from "../../../src/machine";
import { ARMED_ARTIFACT, armedClaudeImplementation, armedTask, REGRESSION_ONLY, type ArmedClaudeImplementation } from "../../fixtures/claude-implementation-attempt";
import { withEnvOverlay, withEnvOverlaySync } from "../../fixtures/env-overlay";
import { gitOnlyPath } from "../../fixtures/git-only-path";
import { git } from "../../fixtures/git-repository";
import { frozenDocument } from "../../fixtures/manifest-documents";
import { StateManager } from "../../../src/state-manager";
import { agentIdOf, IMPLEMENTER_TYPE, sessionIdOf } from "../../fixtures/machine-identities";

const armed: ArmedClaudeImplementation[] = [];
const previousState = process.env.LOOM_STATE_PATH;
afterEach(() => {
  for (const one of armed.splice(0).reverse()) {
    for (const suffix of [".active", ".unconfined-report"]) rmSync(join(SUBAGENT_DIR, `${one.sessionId}${suffix}`), { force: true });
    one.dispose();
  }
  if (previousState === undefined) delete process.env.LOOM_STATE_PATH;
  else process.env.LOOM_STATE_PATH = previousState;
});

/** T1's agent is running and bound; T2 still waits for its spawn. */
async function running(use: "on" | "off"): Promise<ArmedClaudeImplementation> {
  const one = await armedClaudeImplementation({
    label: "worktree-guards",
    verificationPolicy: REGRESSION_ONLY,
    publishSidecar: true,
    siblings: [armedTask(["src/two.ts"], REGRESSION_ONLY, "T2")],
    seed: (graph) => ({ ...graph, verification_manifest: frozenDocument({ attemptWorktrees: { use, ignoredFiles: [] } }) }),
  });
  armed.push(one);
  process.env.LOOM_STATE_PATH = one.statePath;
  writeFileSync(join(SUBAGENT_DIR, `${one.sessionId}.active`), `${one.agentId}\t${IMPLEMENTER_TYPE}\n`);
  // As its spawn does where no sandbox works, so these tests need none.
  recordUnconfinedReport(spawnedAttempt(one), "none is needed here");
  return one;
}

/** T1's attempt, as its spawn and its worktree's preparation both name it. */
const spawnedAttempt = (one: ArmedClaudeImplementation) => ({ sessionId: sessionIdOf(one.sessionId), attempt: one.authority.authorityDigest });
/** Forget every report of the session, as when no spawn of it told the operator anything. */
const forgetReports = (one: ArmedClaudeImplementation): void => rmSync(join(SUBAGENT_DIR, `${one.sessionId}.unconfined-report`), { force: true });
/** The attempt T2's spawn registered. */
const secondAttempt = (one: ArmedClaudeImplementation) => {
  const attempt = StateManager.fromPath(one.statePath)?.load().tasks.find(({ id }) => id === "T2")?.active_implementation_attempt?.authorityDigest;
  if (attempt === undefined) throw new Error("T2 has no attempt");
  return { sessionId: sessionIdOf(one.sessionId), attempt };
};

function worktree(root: string): string {
  const path = join(root, ".claude", "worktrees", "agent-a-1");
  git(root, ["worktree", "add", "--quiet", "--detach", path]);
  return path;
}

const call = ({ sessionId, agentId }: ArmedClaudeImplementation, cwd: string, tool_name: string, tool_input: object): string =>
  JSON.stringify({ session_id: sessionId, agent_id: agentId, agent_type: IMPLEMENTER_TYPE, cwd, tool_name, tool_input });
const edit = (one: ArmedClaudeImplementation, cwd: string, file_path: string) =>
  blockDirectEdits(call(one, cwd, "Write", { file_path, content: "x" }), []);

describe("the spawn of an implementation agent", () => {
  const spawn = (one: ArmedClaudeImplementation, subagent_type: string, prompt: string, fault: string | null = null) =>
    createValidateTaskExecutionHandler([], undefined, () => fault)(JSON.stringify({ session_id: one.sessionId, tool_name: "Agent", tool_input: { subagent_type, prompt, description: "two" } }), []);

  it("starts in a worktree of its own, its other input unchanged, when the project says so", async () => {
    expect(await spawn(await running("on"), "loom:code-implementer-agent", "**Task ID:** T2")).toEqual({
      kind: "pre-tool-use-rewrite",
      updatedInput: { subagent_type: "loom:code-implementer-agent", prompt: "**Task ID:** T2", description: "two", isolation: "worktree" },
    });
  });

  it("asks whether the session's shells load the script only where a sandbox works", () => {
    const sandbox = { kind: "bubblewrap", program: "/usr/bin/bwrap" } as const;
    const pluginRoot = resolve(import.meta.dirname, "../../../..");
    const [never, started] = [sessionIdOf("never-started"), sessionIdOf(`started-${process.pid}`)];
    const environment = join(SUBAGENT_DIR, `${started}.env.sh`);
    withEnvOverlaySync({ CLAUDE_PLUGIN_ROOT: pluginRoot }, () => {
      expect(claudeContainmentFault(never, { ok: false, error: "no sandbox is installed" })).toBe("no sandbox is installed");
      expect(claudeContainmentFault(never, { ok: true, value: sandbox })).toContain("no record of this session's start hook");
      try {
        mkdirSync(SUBAGENT_DIR, { recursive: true });
        expect(confineSessionShells({ sessionId: started, pluginRoot }, environment)).toBeNull();
        expect(claudeContainmentFault(started, { ok: true, value: sandbox })).toBeNull();
      } finally {
        for (const file of [environment, join(SUBAGENT_DIR, `${started}.bash-environment`)]) rmSync(file, { force: true });
      }
    });
  });

  it("tells the operator when the agent's Bash commands are not confined, keeps that it did for this attempt alone, and starts it all the same", async () => {
    const one = await running("on");
    forgetReports(one);
    expect(await spawn(one, "loom:code-implementer-agent", "**Task ID:** T2", "no sandbox")).toMatchObject({
      kind: "pre-tool-use-rewrite", updatedInput: { isolation: "worktree" }, systemMessage: expect.stringMatching(/containment is off.*no sandbox$/),
    });
    expect([unconfinedReported(secondAttempt(one)), unconfinedReported(spawnedAttempt(one))]).toEqual([true, false]);
  });

  it("keeps no report for an agent whose Bash commands are confined, and leaves a sibling's", async () => {
    const one = await running("on");
    await spawn(one, "loom:code-implementer-agent", "**Task ID:** T2");
    expect([unconfinedReported(secondAttempt(one)), unconfinedReported(spawnedAttempt(one))]).toEqual([false, true]);
  });

  it("reports containment as off for a session whose id names no file", async () => {
    await running("on");
    const input = { session_id: "../s", tool_name: "Agent", tool_input: { subagent_type: "loom:code-implementer-agent", prompt: "**Task ID:** T2", description: "two" } };
    expect(await createValidateTaskExecutionHandler([], undefined, () => null)(JSON.stringify(input), [])).toMatchObject({ systemMessage: expect.stringContaining("cannot name a file") });
  });

  it("asks this session's own shells unless told otherwise: one that never ran the session hook is not confined", async () => {
    const one = await running("on");
    const input = { session_id: one.sessionId, tool_name: "Agent", tool_input: { subagent_type: "loom:code-implementer-agent", prompt: "**Task ID:** T2", description: "two" } };
    expect(await createValidateTaskExecutionHandler([])(JSON.stringify(input), [])).toMatchObject({ kind: "pre-tool-use-rewrite", systemMessage: expect.stringContaining("containment is off") });
  });

  it("is refused while its Task already has an agent, and not rewritten", async () => {
    expect(await spawn(await running("on"), "loom:code-implementer-agent", "**Task ID:** T1")).toEqual({ kind: "block", message: expect.stringContaining("T1") });
  });

  it("is refused when LOOM_STATE_PATH is relative: it names another file in the agent's worktree", async () => {
    const one = await running("on");
    process.env.LOOM_STATE_PATH = relative(process.cwd(), one.statePath);
    expect(await spawn(one, "loom:code-implementer-agent", "**Task ID:** T2")).toEqual({ kind: "block", message: expect.stringContaining("look for the TaskGraph at") });
  });

  it("is left alone where no orchestration is running", async () => {
    const one = await running("on");
    rmSync(one.statePath);
    delete process.env.LOOM_STATE_PATH;
    const cwd = process.cwd();
    process.chdir(one.root);
    try {
      expect(await spawn(one, "loom:code-implementer-agent", "**Task ID:** T2")).toEqual({ kind: "allow" });
    } finally {
      process.chdir(cwd);
    }
  });

  it("is left alone when the project shares the main tree, and so is every other agent's", async () => {
    expect(await spawn(await running("off"), "loom:code-implementer-agent", "**Task ID:** T2")).toEqual({ kind: "allow" });
    expect(await spawn(await running("on"), "Explore", "look around")).toEqual({ kind: "allow" });
  });
});

describe("the first write of an agent in its own worktree", () => {
  /** T2's spawn, which tells the operator; T1's told nothing. */
  const spawnUnconfined = (one: ArmedClaudeImplementation) => createValidateTaskExecutionHandler([], undefined, () => "no sandbox")(JSON.stringify({
    session_id: one.sessionId, tool_name: "Agent", tool_input: { subagent_type: "loom:code-implementer-agent", prompt: "**Task ID:** T2", description: "two" },
  }), []);

  it("prepares the worktree, and is then admitted", async () => {
    const one = await running("on");
    writeFileSync(join(one.root, ARMED_ARTIFACT), "uncommitted\n");
    const path = worktree(one.root);
    expect(await edit(one, path, join(path, ARMED_ARTIFACT))).toMatchObject({ kind: "allow" });
    expect(readFileSync(join(path, ARMED_ARTIFACT), "utf8")).toBe("uncommitted\n");
  });

  it.runIf(process.platform === "linux")("waits while no sandbox works and the operator was not told so", async () => {
    const one = await running("on");
    const path = worktree(one.root);
    const gitOnly = gitOnlyPath(join(one.root, ".git", "git-only"));
    const write = () => withEnvOverlay({ PATH: gitOnly }, () => edit(one, path, join(path, ARMED_ARTIFACT)));
    forgetReports(one);
    await spawnUnconfined(one);
    expect(await write()).toEqual({ kind: "block", message: expect.stringMatching(/started as confined, and no sandbox works now/) });
    recordUnconfinedReport(spawnedAttempt(one), "no sandbox");
    expect(await write()).toMatchObject({ kind: "allow" });
  });

  it.each([["Bash", { command: "npm test" }], ["Write", { file_path: ARMED_ARTIFACT, content: "x" }]] as const)(
    "refuses %s with the reason while the agent runs in no worktree", async (tool, input) => {
      const one = await running("on");
      const guard = tool === "Bash" ? guardSubagentAuthority : blockDirectEdits;
      expect(await guard(call(one, one.root, tool, input), []))
        .toEqual({ kind: "block", message: expect.stringContaining("the worktree of its attempt is not ready") });
    });

  it("is prepared by whichever hook runs first, the order guard included", async () => {
    const one = await running("on");
    writeFileSync(join(one.root, ARMED_ARTIFACT), "uncommitted\n");
    const path = worktree(one.root);
    // The order guard judges only an agent the start hook has bound.
    await fsSessionRegistry.bind(one.sessionId, IMPLEMENTER_TYPE, one.agentId);
    expect(await guardRedThenGreen(call(one, path, "Write", { file_path: join(path, ARMED_ARTIFACT), content: "x" }), [])).toEqual({ kind: "passthrough" });
    expect(readFileSync(join(path, ARMED_ARTIFACT), "utf8")).toBe("uncommitted\n");
  });
});

describe("the order guard beside a worktree that is not ready", () => {
  it("stands down on the reason, and judges nothing", async () => {
    const one = await running("on");
    await fsSessionRegistry.bind(one.sessionId, IMPLEMENTER_TYPE, one.agentId);
    expect(await guardRedThenGreen(call(one, one.root, "Write", { file_path: join(one.root, ARMED_ARTIFACT), content: "x" }), []))
      .toMatchObject({ kind: "passthrough", systemMessage: expect.stringContaining("the worktree of its attempt is not ready") });
  });
});

describe("a read by an agent in its own worktree", () => {
  const read = (one: ArmedClaudeImplementation, cwd: string, agent_id: string | undefined = one.agentId) =>
    readyWorktree(JSON.stringify({ ...JSON.parse(call(one, cwd, "Read", { file_path: join(cwd, ARMED_ARTIFACT) })) as object, agent_id }), []);

  it("prepares the worktree first, so it finds the main tree's uncommitted work", async () => {
    const one = await running("on");
    writeFileSync(join(one.root, ARMED_ARTIFACT), "uncommitted\n");
    const path = worktree(one.root);
    expect(await read(one, path)).toEqual({ kind: "allow" });
    expect(readFileSync(join(path, ARMED_ARTIFACT), "utf8")).toBe("uncommitted\n");
  });

  it("is refused with the reason while the worktree cannot be made ready", async () => {
    const one = await running("on");
    expect(await read(one, one.root)).toEqual({ kind: "block", message: expect.stringMatching(/the worktree of its attempt is not ready.*This is retriable/s) });
  });

  it("says that reads stay blocked when the attempt is refused", async () => {
    const one = await running("on");
    rmSync(one.statePath);
    expect(await read(one, worktree(one.root))).toEqual({ kind: "block", message: expect.stringContaining("Reads stay blocked") });
  });

  it("is refused while the session's agents cannot be read, and the main session's is not", async () => {
    const one = await running("on");
    const roster = join(SUBAGENT_DIR, `${one.sessionId}.active`);
    rmSync(roster);
    mkdirSync(roster);
    writeFileSync(join(roster, "entry"), "");
    try {
      expect(await read(one, one.root)).toEqual({ kind: "block", message: expect.stringContaining(`cannot check ${roster}`) });
      expect(await readyWorktree(JSON.stringify({ session_id: one.sessionId, tool_name: "Read", tool_input: {}, cwd: one.root }), [])).toEqual({ kind: "allow" });
    } finally {
      rmSync(roster, { recursive: true });
    }
  });

  it("passes for every other caller, and prepares nothing", async () => {
    const one = await running("on");
    const path = worktree(one.root);
    writeFileSync(join(path, "left.txt"), "x\n");
    expect(await read(one, path, "someone-else")).toEqual({ kind: "allow" });
    writeFileSync(join(SUBAGENT_DIR, `${one.sessionId}.active`), `${one.agentId}\tcode-reviewer\n`);
    expect(await read(one, path)).toEqual({ kind: "allow" });
    expect(existsSync(join(path, "left.txt"))).toBe(true);
  });
});

describe("a write by an agent that has no attempt", () => {
  it("is confined to no worktree: a phase agent writes its artifact in the main tree", async () => {
    const one = await running("on");
    writeFileSync(join(SUBAGENT_DIR, `${one.sessionId}.active`), `${one.agentId}\tarchitecture-agent\n`);
    expect(await edit(one, one.root, join(one.root, ".claude", "plans", "next.md"))).toEqual({ kind: "allow" });
  });
});

describe("a later write", () => {
  it("to the main tree is refused, naming the file of the worktree to write", async () => {
    const one = await running("on");
    const path = worktree(one.root);
    expect(await edit(one, path, join(one.root, ARMED_ARTIFACT))).toEqual({
      kind: "block",
      message: `BLOCKED: this Task works in its own worktree ${path}, and ${join(one.root, ARMED_ARTIFACT)} is not a file of it.\nWrite ${join(path, ARMED_ARTIFACT)} instead.`,
    });
  });

  it("goes to the main tree when the project shares it, and nothing is prepared", async () => {
    const one = await running("off");
    const path = worktree(one.root);
    writeFileSync(join(path, "left.txt"), "x\n");
    expect(await edit(one, one.root, join(one.root, ARMED_ARTIFACT))).toMatchObject({ kind: "allow" });
    expect(existsSync(join(path, "left.txt"))).toBe(true);
  });
});

describe("shouldBlockDirectEdit with an attempt's worktree", () => {
  const TREE = { kind: "resolved", worktree: "/repo/.claude/worktrees/a", mainTree: "/repo" } as const satisfies AttemptWriteTree;
  const decide = (targets: EditTargets, tree: AttemptWriteTree = TREE) => shouldBlockDirectEdit(
    "Write", sessionIdOf("confined"), () => true, () => [{ agentId: agentIdOf("pi-grant-abcdef0123456789"), agentType: null }],
    { locateEdit: () => ({ repository: { kind: "resolved", roots: ["/repo"], protectedRoots: ["/loom"] }, targets }), attemptTree: () => tree },
  );
  const targets = (...paths: [string, ...string[]]): EditTargets => ({ kind: "resolved", paths });

  it.each([
    ["the worktree itself", TREE.worktree],
    ["its .git file", "/repo/.claude/worktrees/a/.git"],
    ["a sibling's worktree", "/repo/.claude/worktrees/ab/src/x.ts"],
    ["the Git directory that keeps its lock", "/repo/.git/worktrees/a/locked"],
    ["a protected directory outside the repository", "/loom/machines/x.json"],
  ])("refuses %s", (_what, path) => {
    expect(decide(targets("/repo/.claude/worktrees/a/src/x.ts", path))).toEqual({ kind: "block", message: expect.stringContaining(`and ${path} is not a file of it.`) });
  });

  it("points to a file of the worktree only for a file of the main tree", () => {
    expect(decide(targets("/repo/src/x.ts"))).toMatchObject({ message: expect.stringMatching(/\nWrite \/repo\/\.claude\/worktrees\/a\/src\/x\.ts instead\.$/) });
    for (const path of ["/loom/x.json", "/repo/.claude/worktrees/a/.git"]) {
      expect(decide(targets(path))).toMatchObject({ message: expect.stringMatching(/is not a file of it\.$/) });
    }
  });

  it("admits the worktree's own files, a .gitignore among them", () => {
    expect(decide(targets("/repo/.claude/worktrees/a/src/x.ts", "/repo/.claude/worktrees/a/.gitignore"))).toEqual({ kind: "allow" });
  });

  it("holds a scoped grant to its directories inside the worktree too", () => {
    const scoped = (path: string) => shouldBlockDirectEdit(
      "Write", sessionIdOf("confined"), () => true, () => [{ agentId: agentIdOf("pi-grant-abcdef0123456789"), agentType: null }],
      {
        locateEdit: () => ({ repository: { kind: "resolved", roots: ["/repo"], protectedRoots: ["/loom"] }, targets: targets(path) }),
        attemptTree: () => TREE, grantScope: () => ({ kind: "resolved", dirs: [`${TREE.worktree}/src`] }),
      },
    );
    expect([scoped(`${TREE.worktree}/src/x.ts`).kind, scoped(`${TREE.worktree}/docs/x.md`).kind, scoped("/repo/src/x.ts").kind]).toEqual(["allow", "block", "block"]);
  });

  it("refuses when the worktree or a target cannot be told", () => {
    expect(decide(targets("/repo/src/x.ts"), { kind: "unresolved", reason: "no git" })).toEqual({ kind: "block", message: expect.stringContaining("cannot tell which worktree this Task works in: no git") });
    expect(decide({ kind: "unresolved", reason: "no path" })).toEqual({ kind: "block", message: expect.stringContaining("cannot verify every write target of this Task: no path") });
  });
});
