/**
 * Settling an attempt that worked in a worktree of its own (ADR-0167), over
 * real registered attempts: its declared files reach the main tree with the
 * settlement or not at all, and finished worktrees are cleared away.
 */
import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseIsoInstant, type ImplementationAttemptAuthority } from "../../src/core/implementation-completion";
import { environmentBlockDetail } from "../../src/core/implementation-application";
import { armImplementationAttestation } from "../../src/core/implementation-lifecycle";
import { TRUSTED_LEDGER_ONLY_POLICY, type ProofTestResult } from "../../src/core/proof-obligations";
import { completeOrchestration } from "../../src/handlers/helpers/complete-orchestration";
import { productionExactSettlementPorts, settleAndPersistExactImplementation } from "../../src/handlers/helpers/exact-implementation-settlement";
import { registerTaskExecutionBatch } from "../../src/handlers/task-execution";
import { attemptGraphAt } from "../../src/core/attempt-name";
import { attemptBaseRef } from "../../src/core/attempt-worktree";
import { CanonicalTaskGraphPath } from "../../src/core/implementation-sidecar-scope";
import { DISTILL_AGENT } from "../../src/core/model-profiles";
import { RESERVATION_START_WINDOW_MS } from "../../src/core/reservation-liveness";
import { changedDeclaredArtifactsSince } from "../../src/utils/declared-artifact-snapshot";
import { resolveCanonicalGitRepositoryRoot } from "../../src/utils/workspace-digest";
import type { Task } from "../../src/types";
import { deriveTaskImplementationDispatch } from "../../src/core/task-implementation-dispatch";
import { attemptGraphOf, observeAttemptCodeRoot } from "../../src/orchestration/attempt-code-root";
import { installAttemptOf, sweepFinishedAttempts } from "../../src/orchestration/attempt-settlement";
import { readyAttemptWorktree } from "../../src/orchestration/attempt-worktree-readiness";
import { StateManager } from "../../src/state-manager";
import { ARMED_ARTIFACT, armedClaudeImplementation, armedTask, rearmClaudeImplementation, REGRESSION_ONLY, type ArmedClaudeImplementation } from "../fixtures/claude-implementation-attempt";
import { graphObservedAt, noAgentsNow } from "../fixtures/graph-agents";
import { git, gitResult, write } from "../fixtures/git-repository";
import { frozenDocument } from "../fixtures/manifest-documents";
import { value } from "../fixtures/parse-result";
import { RUN_RETRO_SKIPPED } from "../fixtures/retro-record";
import { graphFixture, taskFixture } from "../fixtures/task-lifecycle";

const armed: ArmedClaudeImplementation[] = [];
afterEach(() => { for (const one of armed.splice(0).reverse()) one.dispose(); });

const managerOf = ({ statePath }: ArmedClaudeImplementation): StateManager => {
  const manager = StateManager.fromPath(statePath);
  if (manager === null) throw new Error("no graph");
  return manager;
};

/** Make the worktree the harness makes for `authority`'s agent, and prepare it. */
function start(one: ArmedClaudeImplementation, name: string, authority: ImplementationAttemptAuthority = one.authority): string {
  const path = join(one.root, ".claude", "worktrees", name);
  git(one.root, ["worktree", "add", "--quiet", "-b", `worktree-${name}`, path]);
  expect(readyAttemptWorktree({ graph: managerOf(one), authority, directory: path, unconfinedReported: () => true })).toEqual({ ok: true, value: null });
  return path;
}

async function working(use: "on" | "off" = "on", options: Readonly<{ gitignore?: string }> = {}): Promise<ArmedClaudeImplementation> {
  const one = await armedClaudeImplementation({
    label: "settlement",
    ...options,
    verificationPolicy: REGRESSION_ONLY,
    siblings: [armedTask(["src/two.ts"], REGRESSION_ONLY, "T2")],
    seed: (graph) => ({ ...graph, verification_manifest: frozenDocument({ attemptWorktrees: { use, ignoredFiles: [] } }) }),
  });
  armed.push(one);
  return one;
}

/** Settle T1's live attempt as its stop does, on the files its code root holds and the given test result. */
async function settle(one: ArmedClaudeImplementation, authority = one.authority, result: ProofTestResult = { verdict: "trusted-pass" }) {
  const root = observeAttemptCodeRoot(one.statePath, "T1");
  if (!root.ok) throw new Error(root.reason);
  const { application } = await settleAndPersistExactImplementation(managerOf(one), {
    transport: "Claude", authority,
    observedAt: value(parseIsoInstant(new Date().toISOString(), "now")),
    parserModifiedPaths: [], parserPathLabel: "test", taskCompleted: true,
    test: { result, evidence: "test" },
    proofEvaluationPolicy: TRUSTED_LEDGER_ONLY_POLICY,
    ledger: { kind: "read", events: [] },
  }, productionExactSettlementPorts(root.root, one.statePath));
  if (application.kind !== "applied") throw new Error(JSON.stringify(application));
  // As Claude Code does once the agent has ended.
  if (root.root !== one.root) git(one.root, ["worktree", "unlock", root.root]);
  return { kind: application.transition.kind, blocked: environmentBlockDetail(application) };
}

const inMain = (one: ArmedClaudeImplementation, path: string): string => readFileSync(join(one.root, path), "utf8");
const statusOf = (one: ArmedClaudeImplementation) => managerOf(one).load().tasks[0]?.status;
const harnessBranches = (one: ArmedClaudeImplementation): string => gitResult(one.root, ["branch", "--list", "worktree-*"]).stdout;
const bases = (one: ArmedClaudeImplementation): string => gitResult(one.root, ["for-each-ref", "refs/loom/attempt/"]).stdout;

describe("settling an attempt that worked in its own worktree", () => {
  it("installs the declared files of an implemented one, and nothing before that", async () => {
    const one = await working();
    write(start(one, "agent-1"), ARMED_ARTIFACT, "done\n");
    expect(inMain(one, ARMED_ARTIFACT)).toBe("export const value = 1;\n");
    expect(await settle(one)).toMatchObject({ kind: "implemented" });
    expect(inMain(one, ARMED_ARTIFACT)).toBe("done\n");
    expect(statusOf(one)).toBe("implemented");
  });

  it("never charges the attempt for the State File in a project that does not ignore it", async () => {
    const one = await working("on", { gitignore: "" });
    const state = ".claude/state/active_task_graph.json";
    expect(gitResult(one.root, ["status", "--porcelain", "--untracked-files=all"]).stdout).toContain(state);
    const path = start(one, "agent-1");
    expect(existsSync(join(path, state))).toBe(false);
    write(path, ARMED_ARTIFACT, "done\n");
    expect(await settle(one)).toMatchObject({ kind: "implemented" });
  });

  it("installs again what a crash after the installation left unsettled, and changes nothing", async () => {
    const one = await working();
    write(start(one, "agent-1"), ARMED_ARTIFACT, "done\n");
    expect(installAttemptOf(one.statePath, managerOf(one).load(), "T1")).toEqual({ ok: true, value: null });
    expect(await settle(one)).toMatchObject({ kind: "implemented" });
    expect(inMain(one, ARMED_ARTIFACT)).toBe("done\n");
  });

  it("installs nothing of one that failed", async () => {
    const one = await working();
    write(start(one, "agent-1"), ARMED_ARTIFACT, "wrong\n");
    expect(await settle(one, one.authority, { verdict: "trusted-fail" })).toMatchObject({ kind: "retry-required" });
    expect(inMain(one, ARMED_ARTIFACT)).toBe("export const value = 1;\n");
  });

  it("blocks on a file the main tree changed meanwhile, spending no attempt and keeping both versions", async () => {
    const one = await working();
    const path = start(one, "agent-1");
    write(path, ARMED_ARTIFACT, "done\n");
    write(one.root, ARMED_ARTIFACT, "someone else\n");
    expect(await settle(one)).toMatchObject({
      kind: "infrastructure-blocked",
      blocked: expect.stringContaining(`the main tree's ${ARMED_ARTIFACT} changed after the attempt started, so nothing was installed; its version is in ${path}`),
    });
    expect([inMain(one, ARMED_ARTIFACT), readFileSync(join(path, ARMED_ARTIFACT), "utf8")]).toEqual(["someone else\n", "done\n"]);
    expect(statusOf(one)).toBe("pending");
  });

  it("changes nothing for a project that shares the main tree", async () => {
    const one = await working("off");
    write(one.root, ARMED_ARTIFACT, "done\n");
    expect(await settle(one)).toMatchObject({ kind: "implemented" });
    expect([inMain(one, ARMED_ARTIFACT), bases(one)]).toEqual(["done\n", ""]);
  });
});

/** Leave T1's first attempt blocked with `text` in its worktree, by a conflict the main tree has since taken back. */
async function blockedWith(one: ArmedClaudeImplementation, text: string): Promise<string> {
  const path = start(one, "agent-1");
  write(path, ARMED_ARTIFACT, text);
  write(one.root, ARMED_ARTIFACT, "someone else\n");
  expect(await settle(one)).toMatchObject({ kind: "infrastructure-blocked" });
  git(one.root, ["checkout", "--quiet", "--", ARMED_ARTIFACT]);
  return path;
}

/** Register T1's next attempt with the appendix its dispatch carries. */
async function registerWith(one: ArmedClaudeImplementation, appendix: string): Promise<ImplementationAttemptAuthority> {
  const registered = await registerTaskExecutionBatch([{ kind: "implementation", prompt: `Task ID: T1\n${appendix}`, description: "again" }], "parallel", noAgentsNow(), one.root);
  if (registered.kind !== "registered") throw new Error(registered.message);
  return registered.authorities[0]!;
}

/** The appendix the engine's dispatch of `task` carries now. */
function dispatchAppendix(task: Task): string {
  const derived = deriveTaskImplementationDispatch(task, undefined);
  if (derived.kind !== "dispatch") throw new Error(derived.kind);
  return derived.dispatch.promptAppendix ?? "";
}

/** Put T1 in attestation mode and register the attempt that verifies it. */
async function attesting(one: ArmedClaudeImplementation): Promise<ImplementationAttemptAuthority> {
  const promptAppendix = await managerOf(one).updateAndReturn((state) => {
    const command = armImplementationAttestation(state.tasks[0]!, { executing: false });
    if (!command.ok) throw new Error(JSON.stringify(command.error));
    const { task, plan } = command.value;
    return { state: { ...state, tasks: state.tasks.map((each) => each.id === task.id ? task : each) }, value: plan.promptAppendix };
  });
  return registerWith(one, promptAppendix);
}

describe("attesting the work an unfinished attempt left in its worktree", () => {
  it("settles over those bytes unchanged, and installs them", async () => {
    const one = await working();
    await blockedWith(one, "done\n");
    const authority = await attesting(one);
    start(one, "agent-2", authority);
    expect(await settle(one, authority)).toMatchObject({ kind: "implemented" });
    expect(inMain(one, ARMED_ARTIFACT)).toBe("done\n");
  });

  it("fails one that changes them, and installs nothing", async () => {
    const one = await working();
    await blockedWith(one, "done\n");
    const authority = await attesting(one);
    write(start(one, "agent-2", authority), ARMED_ARTIFACT, "export const value = 1;\n");
    expect(await settle(one, authority)).toMatchObject({ kind: "retry-required" });
    expect(inMain(one, ARMED_ARTIFACT)).toBe("export const value = 1;\n");
  });
});

/** T1's declared files that differ in `tree` from its live attempt's baseline. */
function changedSinceStart(one: ArmedClaudeImplementation, tree: string): readonly string[] {
  const root = resolveCanonicalGitRepositoryRoot(tree);
  if (!root.ok) throw new Error(JSON.stringify(root.error));
  return changedDeclaredArtifactsSince(root.value, managerOf(one).load().tasks[0]?.attempt_artifact_baseline);
}

describe("the baseline of an attempt with a worktree of its own", () => {
  it("is the main tree's when there is nothing to continue", async () => {
    const one = await working();
    expect([changedSinceStart(one, start(one, "agent-1")), changedSinceStart(one, one.root)]).toEqual([[], []]);
  });

  it("is what a retry finds: the declared files of the attempt it continues", async () => {
    const one = await working();
    await blockedWith(one, "half\n");
    const { authority } = await rearmClaudeImplementation(one);
    const second = start(one, "agent-2", authority);
    expect([changedSinceStart(one, second), changedSinceStart(one, one.root)]).toEqual([[], [ARMED_ARTIFACT]]);
  });

  it("is the main tree's for a retry of an attempt that changed nothing, whatever the main tree holds by then", async () => {
    const one = await working();
    start(one, "agent-1");
    expect(await settle(one)).toMatchObject({ kind: "retry-required" });
    write(one.root, ARMED_ARTIFACT, "a person's edit since\n");
    const task = managerOf(one).load().tasks[0]!;
    const authority = await registerWith(one, dispatchAppendix(task));
    expect(changedSinceStart(one, start(one, "agent-2", authority))).toEqual([]);
  });

  it("reads a file outside the declared ones, which is not carried over, from the main tree", async () => {
    const one = await working();
    const first = await blockedWith(one, "half\n");
    write(first, "docs/extra.md", "the attempt's\n");
    write(one.root, "docs/extra.md", "the main tree's\n");
    await managerOf(one).update((state) => ({ ...state, tasks: state.tasks.map((task) => task.id === "T1" ? { ...task, files_modified: ["docs/extra.md"] } : task) }));
    const { authority } = await rearmClaudeImplementation(one);
    expect(changedSinceStart(one, start(one, "agent-2", authority))).toEqual([]);
    expect(changedSinceStart(one, first)).toEqual(["docs/extra.md"]);
  });

  it("is what the agent whose reservation is reclaimed left", async () => {
    const one = await working();
    write(start(one, "agent-1"), ARMED_ARTIFACT, "half\n");
    const reclaimed = await registerTaskExecutionBatch(
      [{ kind: "implementation", prompt: "Task ID: T1", description: "again" }], "parallel",
      graphObservedAt(Date.now() + RESERVATION_START_WINDOW_MS + 1), one.root,
    );
    if (reclaimed.kind !== "registered") throw new Error(reclaimed.message);
    expect(changedSinceStart(one, start(one, "agent-2", reclaimed.authorities[0]))).toEqual([]);
  });

  it("refuses the retry while the attempt it continues cannot be read", async () => {
    const one = await working();
    await blockedWith(one, "half\n");
    const name = { graph: attemptGraphAt(CanonicalTaskGraphPath(one.statePath)), authorityDigest: one.authority.authorityDigest };
    git(one.root, ["update-ref", attemptBaseRef(name), "HEAD:.gitignore"]);
    await expect(rearmClaudeImplementation(one)).rejects.toThrow(/^BLOCKED: Cannot snapshot declared artifacts for T1: the unfinished attempt it continues cannot be read: git /);
  });

  it("stays the main tree's for a Distill Task, so an unproven pass is taken back whole", async () => {
    const one = await working();
    await blockedWith(one, "unproven\n");
    // The same Task as its Wave's distill pass, with the blocked attempt behind it.
    const { tasks: [blocked], ...graph } = managerOf(one).load();
    const distill = graphFixture([taskFixture({ id: "T1", description: "distill", agent: DISTILL_AGENT, wave: 1, depends_on: [], file_list: [ARMED_ARTIFACT] })]).tasks[0]!;
    const lineage = Object.fromEntries(Object.entries(blocked ?? {}).filter(([field]) => /^implementation_(attempt|retry)_/.test(field)));
    const task = { ...distill, ...lineage };
    rmSync(one.statePath);
    writeFileSync(one.statePath, JSON.stringify({ ...graph, tasks: [task] }));
    const authority = await registerWith(one, dispatchAppendix(task));
    const second = start(one, "agent-2", authority);
    expect(readFileSync(join(second, ARMED_ARTIFACT), "utf8")).toBe("unproven\n");
    await settle(one, authority, { verdict: "trusted-fail" });
    expect([readFileSync(join(second, ARMED_ARTIFACT), "utf8"), inMain(one, ARMED_ARTIFACT)]).toEqual(Array(2).fill("export const value = 1;\n"));
  });
});

describe("installAttemptOf", () => {
  it("says why nothing was installed: no prepared worktree, no repository, no State File", async () => {
    const one = await working();
    const graph = managerOf(one).load();
    const install = () => installAttemptOf(one.statePath, graph, "T1");
    expect(install()).toEqual({ ok: false, error: `no worktree is prepared for attempt ${one.authority.authorityDigest}` });
    rmSync(one.statePath);
    expect(install()).toEqual({ ok: false, error: expect.stringContaining("ENOENT") });
    rmSync(join(one.root, ".git"), { recursive: true });
    expect(install()).toEqual({ ok: false, error: expect.stringContaining("repository root is unavailable") });
  });

  it("says so when a declared path cannot be read, and writes nothing", async () => {
    const one = await working();
    const path = start(one, "agent-1");
    rmSync(join(path, "src"), { recursive: true });
    writeFileSync(join(path, "src"), "a file where the declared one's directory was\n");
    expect(installAttemptOf(one.statePath, managerOf(one).load(), "T1")).toEqual({ ok: false, error: expect.stringContaining(ARMED_ARTIFACT) });
    expect(inMain(one, ARMED_ARTIFACT)).toBe("export const value = 1;\n");
  });
});

/** The graph becomes one whose every Task is done. */
function completed({ statePath }: ArmedClaudeImplementation): void {
  rmSync(statePath);
  writeFileSync(statePath, JSON.stringify({
    ...graphFixture([taskFixture({ id: "T1", description: "one", agent: "code-implementer-agent", wave: 1, status: "completed", depends_on: [] })]),
    retro_records: RUN_RETRO_SKIPPED,
  }));
}

describe("clearing away worktrees", () => {
  it("keeps a conflicting attempt's until the next one has finished its work, and drops both at the next dispatch", async () => {
    const one = await working();
    const first = start(one, "agent-1");
    write(first, ARMED_ARTIFACT, "done\n");
    write(one.root, ARMED_ARTIFACT, "someone else\n");
    expect(await settle(one)).toMatchObject({ kind: "infrastructure-blocked" });
    git(one.root, ["checkout", "--quiet", "--", ARMED_ARTIFACT]);

    const retry = await rearmClaudeImplementation(one);
    const second = start(one, "agent-2", retry.authority);
    expect(readFileSync(join(second, ARMED_ARTIFACT), "utf8")).toBe("done\n");
    expect(await settle(one, retry.authority)).toMatchObject({ kind: "implemented" });
    expect(inMain(one, ARMED_ARTIFACT)).toBe("done\n");
    expect([existsSync(first), existsSync(second)]).toEqual([true, true]);

    const dispatched = await registerTaskExecutionBatch([{ kind: "implementation", prompt: "Task ID: T2", description: "two" }], "parallel", noAgentsNow(), one.root);
    expect(dispatched).toMatchObject({ kind: "registered", runsIn: "worktree" });
    expect([existsSync(first), existsSync(second), bases(one), harnessBranches(one)]).toEqual([false, false, "", ""]);
  });

  it("has nothing to clear outside a Git repository, and says so when the repository cannot be told", async () => {
    const one = await working();
    const graph = attemptGraphOf(one.statePath);
    const { tasks } = managerOf(one).load();
    write(one.root, ".git/config", "not a config\n");
    expect(sweepFinishedAttempts(one.statePath, graph, tasks)).toEqual([expect.stringContaining("repository root is unavailable")]);
    rmSync(join(one.root, ".git"), { recursive: true });
    expect(sweepFinishedAttempts(one.statePath, graph, tasks)).toEqual([]);
  });

  it("registers a sibling while a worktree is there in a project that does not ignore them", async () => {
    const one = await working();
    start(one, "agent-1");
    expect(gitResult(one.root, ["status", "--porcelain", "--untracked-files=all"]).stdout).not.toContain("worktrees");
    expect(await registerTaskExecutionBatch([{ kind: "implementation", prompt: "Task ID: T2", description: "two" }], "parallel", noAgentsNow(), one.root))
      .toMatchObject({ kind: "registered" });
  });

  it("does not hold up a dispatch when one cannot be cleared, and says so", async () => {
    const one = await working();
    write(start(one, "agent-1"), ARMED_ARTIFACT, "done\n");
    await settle(one);
    const worktrees = join(one.root, ".claude", "worktrees");
    const said = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    chmodSync(worktrees, 0o500);
    try {
      expect(await registerTaskExecutionBatch([{ kind: "implementation", prompt: "Task ID: T2", description: "two" }], "parallel", noAgentsNow(), one.root))
        .toMatchObject({ kind: "registered" });
      expect(said.mock.calls.flat().join("")).toMatch(/\[loom\] attempt worktree note: .*agent-1/);
    } finally {
      chmodSync(worktrees, 0o700);
      said.mockRestore();
    }
  });

  it("completes the orchestration when one cannot be cleared, and says so", async () => {
    const one = await working();
    start(one, "agent-1");
    completed(one);
    const worktrees = join(one.root, ".claude", "worktrees");
    const said = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    chmodSync(worktrees, 0o500);
    try {
      expect(await completeOrchestration(one.statePath, Date.now())).toEqual({ kind: "allow" });
      expect(said.mock.calls.flat().join("")).toMatch(/Attempt worktree left in place: .*agent-1/);
    } finally {
      chmodSync(worktrees, 0o700);
      said.mockRestore();
    }
  });

  it("drops what is left once the orchestration is complete, and only then", async () => {
    const one = await working();
    const path = start(one, "agent-1");
    expect((await completeOrchestration(one.statePath, Date.now())).kind).toBe("error");
    expect(existsSync(path)).toBe(true);

    completed(one);
    expect(await completeOrchestration(one.statePath, Date.now())).toEqual({ kind: "allow" });
    expect([existsSync(path), bases(one)]).toEqual([false, ""]);
  });
});
