/**
 * Which tree an attempt's code is in (ADR-0167), over a registered attempt in
 * a real repository: the main tree while the project shares it, the prepared
 * worktree when it does not, and never the main tree for a live attempt whose
 * worktree is missing or unfinished.
 */
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { observeSharedRepositoryRoot } from "../../src/attempt-workspace";
import { attemptGraphAt, type AttemptName } from "../../src/core/attempt-name";
import { attemptBaseRef, attemptTreeOf } from "../../src/core/attempt-worktree";
import { CanonicalTaskGraphPath } from "../../src/core/implementation-sidecar-scope";
import { observeAttemptCodeRoot, observeAttemptRepositoryRoot, observeAttemptWriteTree, observeCallerRepositoryRoot } from "../../src/orchestration/attempt-code-root";
import { codeRootHolding, describePreparationFailure, firstPrepared, prepareAttempt, preparedCodeRoot } from "../../src/orchestration/attempt-worktree";
import { StateManager } from "../../src/state-manager";
import { ARMED_ARTIFACT, armedClaudeImplementation, REGRESSION_ONLY, type ArmedClaudeImplementation } from "../fixtures/claude-implementation-attempt";
import { attemptDigest, attemptNamed } from "../fixtures/attempt-code-root";
import { git, gitResult } from "../fixtures/git-repository";
import { frozenDocument } from "../fixtures/manifest-documents";

const armed: ArmedClaudeImplementation[] = [];
afterEach(() => { for (const one of armed.splice(0).reverse()) one.dispose(); });

async function arm(use: "on" | "off" | null): Promise<ArmedClaudeImplementation> {
  const one = await armedClaudeImplementation({
    label: "code-root",
    verificationPolicy: REGRESSION_ONLY,
    ...(use === null ? {} : {
      seed: (graph) => ({ ...graph, verification_manifest: frozenDocument({ attemptWorktrees: { use, ignoredFiles: [] } }) }),
    }),
  });
  armed.push(one);
  return one;
}

const nameOf = ({ statePath, authority }: ArmedClaudeImplementation): AttemptName =>
  ({ graph: attemptGraphAt(CanonicalTaskGraphPath(statePath)), authorityDigest: authority.authorityDigest });

function mainTreeOf({ statePath }: ArmedClaudeImplementation) {
  const main = observeSharedRepositoryRoot(statePath);
  if (!main.ok) throw new Error(main.reason);
  return main.root;
}

function worktree(one: ArmedClaudeImplementation, name = "agent-1"): string {
  const path = join(one.root, ".claude", "worktrees", name);
  git(one.root, ["worktree", "add", "--quiet", "--detach", path]);
  return path;
}

function prepare(one: ArmedClaudeImplementation): string {
  const path = worktree(one);
  const result = prepareAttempt({
    mainTree: mainTreeOf(one), stateFile: one.statePath, worktree: path, declared: [ARMED_ARTIFACT], ignoredFiles: [], unconfinedReported: () => true, attempt: nameOf(one), retries: null,
  });
  if (!result.ok) throw new Error(describePreparationFailure(result.error));
  return path;
}

const bothRoots = ({ statePath }: ArmedClaudeImplementation, taskId = "T1") =>
  [observeAttemptCodeRoot(statePath, taskId), observeAttemptRepositoryRoot(statePath, taskId)];

const at = (root: string) => ({ ok: true, root });
const NOT_PREPARED = { ok: false, reason: expect.stringMatching(/^no worktree is prepared for attempt [0-9a-f]{64}$/) };

describe("the worktree the edit guard confines an attempt to", () => {
  const confined = (one: ArmedClaudeImplementation, load = () => StateManager.fromPath(one.statePath)!.load()) =>
    observeAttemptWriteTree({ load, getPath: () => one.statePath }, "T1");

  it("is the prepared one, beside the main tree", async () => {
    const one = await arm("on");
    const path = prepare(one);
    expect(confined(one)).toEqual({ kind: "resolved", worktree: path, mainTree: one.root });
  });

  it("is none in a project that shares the main tree, which is not even looked at", async () => {
    const one = await arm("off");
    rmSync(join(one.root, ".git"), { recursive: true });
    expect(confined(one)).toBeUndefined();
  });

  it("is unresolved, with the reason, when it is missing or the graph or repository cannot be read", async () => {
    const one = await arm("on");
    expect(confined(one)).toEqual({ kind: "unresolved", reason: NOT_PREPARED.reason });
    expect(confined(one, () => { throw new Error("corrupt"); })).toEqual({ kind: "unresolved", reason: "corrupt" });
    rmSync(join(one.root, ".git"), { recursive: true });
    expect(confined(one)).toEqual({ kind: "unresolved", reason: expect.stringContaining("the protected TaskGraph's repository root is unavailable") });
  });
});

describe("the code root of a Task's attempt", () => {
  it.each([null, "off"] as const)("is the main tree when the project's setting is %s, even beside a prepared worktree", async (use) => {
    const one = await arm(use);
    prepare(one);
    expect(bothRoots(one)).toEqual([at(one.root), at(one.root)]);
  });

  it("is the worktree prepared for the attempt when the setting is on", async () => {
    const one = await arm("on");
    const path = prepare(one);
    expect(bothRoots(one)).toEqual([at(path), at(path)]);
  });

  it("is refused, never the main tree, while the live attempt's worktree is missing, unprepared, another's or deleted", async () => {
    const one = await arm("on");
    expect(bothRoots(one)).toEqual([NOT_PREPARED, NOT_PREPARED]);
    worktree(one, "unclaimed");
    expect(bothRoots(one)).toEqual([NOT_PREPARED, NOT_PREPARED]);

    const path = prepare(one);
    git(one.root, ["update-ref", "-d", attemptBaseRef(nameOf(one))]);
    expect(bothRoots(one)).toEqual([NOT_PREPARED, NOT_PREPARED]);
    rmSync(path, { recursive: true });
    expect(bothRoots(one)).toEqual([NOT_PREPARED, NOT_PREPARED]);
  });

  it("is refused when the worktree lost its Git file and its directory now reads as the main tree", async () => {
    const one = await arm("on");
    const path = prepare(one);
    rmSync(join(path, ".git"));
    expect(bothRoots(one)[0]).toEqual({ ok: false, reason: expect.stringContaining(`${path} is not a worktree an attempt can use`) });
  });

  it("is the main tree for a Task with no live attempt, and for a State File that is gone", async () => {
    const one = await arm("on");
    expect(bothRoots(one, "T9")).toEqual([at(one.root), at(one.root)]);
    rmSync(one.statePath);
    expect(bothRoots(one)).toEqual([at(one.root), at(one.root)]);
  });

  it("is a reason when a live attempt's TaskGraph is no longer in a repository", async () => {
    const one = await arm("on");
    rmSync(join(one.root, ".git"), { recursive: true });
    const outside = { ok: false, reason: expect.stringContaining("the protected TaskGraph's repository root is unavailable") };
    expect(bothRoots(one)).toEqual([outside, outside]);
  });

  it("is a reason, never a throw, when the TaskGraph cannot be read", async () => {
    const one = await arm("on");
    rmSync(one.statePath);
    writeFileSync(one.statePath, "{");
    expect(bothRoots(one)).toEqual([{ ok: false, reason: expect.stringMatching(/./) }, { ok: false, reason: expect.stringMatching(/./) }]);
  });
});

describe("the code root of a command's caller", () => {
  it("is the attempt's worktree from any directory in it, and the main tree everywhere else", async () => {
    const one = await arm("on");
    const path = prepare(one);
    const rootFrom = (directory: string) => observeCallerRepositoryRoot(one.statePath, directory);
    expect([rootFrom(path), rootFrom(join(path, "src")), rootFrom(one.root), rootFrom("/"), rootFrom(worktree(one, "the-users-own"))])
      .toEqual([at(path), at(path), at(one.root), at(one.root), at(one.root)]);
  });

  it("is refused in a worktree whose preparation was not finished", async () => {
    const one = await arm("on");
    const path = prepare(one);
    git(one.root, ["update-ref", "-d", attemptBaseRef(nameOf(one))]);
    expect(observeCallerRepositoryRoot(one.statePath, path)).toEqual(NOT_PREPARED);
  });

  it("is a reason, never the main tree, when the directory cannot be looked at", async () => {
    const one = await arm("on");
    const gone = join(one.root, "gone");
    expect(observeCallerRepositoryRoot(one.statePath, gone)).toEqual({ ok: false, reason: expect.stringContaining(`telling which worktree holds ${gone} failed: `) });
  });

  it("is a reason outside Git", () => {
    expect(observeCallerRepositoryRoot("/nowhere/.claude/state/active_task_graph.json", "/"))
      .toEqual({ ok: false, reason: expect.stringContaining("the protected TaskGraph's repository root is unavailable") });
  });
});

describe("attemptTreeOf", () => {
  it("names the live attempt's worktree only when the setting is on", async () => {
    const trees = [];
    for (const use of [null, "off", "on"] as const) {
      const one = await arm(use);
      const graph = StateManager.fromPath(one.statePath)!.load();
      trees.push(attemptTreeOf(graph, "T1"), attemptTreeOf(graph, "T9"));
      if (use === "on") expect(trees[4]).toEqual({ kind: "worktree", authorityDigest: one.authority.authorityDigest });
    }
    expect(trees.map(({ kind }) => kind)).toEqual(["main", "main", "main", "main", "worktree", "main"]);
  });
});

describe("looking up a prepared worktree", () => {
  it("reports a repository whose worktrees Git cannot list", async () => {
    const one = await arm("on");
    const mainTree = mainTreeOf(one);
    rmSync(join(one.root, ".git"), { recursive: true });
    const unlisted = { ok: false, error: { kind: "copy-failed", detail: expect.stringMatching(/^git worktree .*not a git repository/s) } };
    expect(preparedCodeRoot(mainTree, nameOf(one))).toEqual(unlisted);
    expect(codeRootHolding(mainTree, one.root)).toEqual(unlisted);
    expect(firstPrepared(mainTree, [nameOf(one)])).toEqual(unlisted);
    // A first attempt has no earlier one to look for, so nothing is listed.
    expect(firstPrepared(mainTree, [])).toEqual({ ok: true, value: null });
  });

  it("reports a recorded base that cannot be read, rather than calling the attempt unprepared", async () => {
    const one = await arm("on");
    prepare(one);
    const blob = gitResult(one.root, ["rev-parse", "HEAD:.gitignore"]).stdout.trim();
    git(one.root, ["update-ref", attemptBaseRef(nameOf(one)), blob]);
    expect(preparedCodeRoot(mainTreeOf(one), nameOf(one))).toMatchObject({ ok: false, error: { kind: "git-failed" } });
  });
});

describe("a preparation failure as text", () => {
  it("names what it is about", async () => {
    const one = await arm("on");
    const missing = preparedCodeRoot(mainTreeOf(one), attemptNamed("a"));
    expect(missing).toEqual({ ok: false, error: { kind: "not-prepared", authorityDigest: attemptDigest("a") } });
    const texts = [
      { kind: "worktree-in-use", path: "/w", detail: "it holds uncommitted changes" },
      { kind: "failed-attempt-gone", authorityDigest: attemptDigest("b") },
      { kind: "copy-failed", detail: "no space left" },
      { kind: "no-base", ref: "refs/loom/x" },
      { kind: "ignored-directory", path: "out" },
      { kind: "scope-path-failed", path: "src/x", detail: "is a link" },
    ] as const;
    expect(texts.map(describePreparationFailure)).toEqual([
      "the worktree /w cannot be claimed: it holds uncommitted changes",
      `the worktree of the failed attempt ${"b".repeat(64)} is gone, and its files with it`,
      "no space left",
      "the attempt's base refs/loom/x is not recorded",
      "Git ignores the declared directory out, so it would not list the files made there",
      "src/x: is a link",
    ]);
  });
});
