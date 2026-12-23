/**
 * Which TaskGraph governs a process in an attempt's worktree (ADR-0167), over
 * real repositories: the one its Git lock names. The engine and its launcher
 * must agree, because each picks the graph before the other has run.
 */
import { mkdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { attemptStateFile } from "../src/attempt-graph-location";
import { locateDeclaredTaskGraph } from "../src/config";
import { attemptLockReason } from "../src/core/attempt-name";
import { canonicalTaskGraphPath, type HarnessDirectoryName } from "../src/core/engine-owned-paths";
import { launchTaskGraphPath } from "../src/engine-launch";
import { attemptNamed } from "./fixtures/attempt-code-root";
import { canonicalTempDir } from "./fixtures/canonical-temp-dir";
import { committedRepository, git } from "./fixtures/git-repository";

const roots: string[] = [];
beforeEach(() => { vi.stubEnv("LOOM_STATE_PATH", undefined); });
afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function repository(): string {
  const root = canonicalTempDir("loom-attempt-graph-");
  roots.push(root);
  committedRepository(root, { ".gitignore": ".claude/\n.pi/\n", "src/a.ts": "a\n" });
  return root;
}

/** Write a State File in `root`, as `harness` keeps it. */
function graphIn(root: string, harness: HarnessDirectoryName = ".claude"): string {
  const path = join(root, canonicalTaskGraphPath(harness));
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "{}\n");
  return path;
}

function worktreeOf(root: string, name: string): string {
  const path = join(root, ".claude", "worktrees", name);
  git(root, ["worktree", "add", "--quiet", "--detach", path]);
  return path;
}

/** Lock `worktree` for an attempt of the graph at `stateFile`. */
const lockFor = (root: string, worktree: string, stateFile: string): void => {
  git(root, ["worktree", "lock", "--reason", attemptLockReason(attemptNamed("a", stateFile)), worktree]);
};

const located = (directory: string): string => {
  const graph = locateDeclaredTaskGraph(directory);
  if (!graph.ok) throw new Error(graph.error.reason);
  return graph.value.graphPath;
};

describe("the TaskGraph of an attempt's worktree", () => {
  it.each([".claude", ".pi"] as const)("is the one in the main tree's %s, from any directory of the worktree", (harness) => {
    const root = repository();
    const graph = graphIn(root, harness);
    const worktree = worktreeOf(root, "one");
    lockFor(root, worktree, graph);
    for (const directory of [worktree, join(worktree, "src")]) {
      expect(located(directory)).toBe(graph);
      expect(launchTaskGraphPath({}, directory)).toBe(graph);
    }
  });

  it("is never a State File written into the worktree", () => {
    const root = repository();
    const graph = graphIn(root);
    const worktree = worktreeOf(root, "one");
    lockFor(root, worktree, graph);
    graphIn(worktree);
    expect(located(worktree)).toBe(graph);
    expect(launchTaskGraphPath({}, worktree)).toBe(graph);
  });

  it("is found in another linked worktree, when that is where the run is orchestrated", () => {
    const root = repository();
    graphIn(root);
    const orchestrating = worktreeOf(root, "orchestrating");
    const graph = graphIn(orchestrating);
    const worktree = worktreeOf(root, "one");
    lockFor(root, worktree, graph);
    expect(located(worktree)).toBe(graph);
    expect(launchTaskGraphPath({}, worktree)).toBe(graph);
  });

  it("is a refusal when no tree of the repository holds it: the attempt's guards are never silently off", () => {
    const root = repository();
    const worktree = worktreeOf(root, "one");
    lockFor(root, worktree, "/elsewhere/.claude/state/active_task_graph.json");
    const refusal = locateDeclaredTaskGraph(worktree);
    expect(refusal.ok ? null : refusal.error.reason).toContain("no tree of its repository holds the TaskGraph it belongs to");
    expect(() => launchTaskGraphPath({}, worktree)).toThrow("no tree of its repository");
  });

  it("leaves the explicit LOOM_STATE_PATH in charge", () => {
    const root = repository();
    const worktree = worktreeOf(root, "one");
    lockFor(root, worktree, graphIn(root));
    const override = join(root, "other-graph.json");
    writeFileSync(override, "{}\n");
    expect(launchTaskGraphPath({ LOOM_STATE_PATH: override }, worktree)).toBe(override);
    vi.stubEnv("LOOM_STATE_PATH", override);
    expect(located(worktree)).toBe(override);
  });

  it("is not asked of a tree that is no attempt's: the main tree, an unlocked worktree, one locked for another reason, no repository", () => {
    const root = repository();
    const graph = graphIn(root);
    const worktree = worktreeOf(root, "one");
    const outside = canonicalTempDir("loom-attempt-graph-none-");
    roots.push(outside);
    const none = { ok: true, value: null };
    expect(attemptStateFile(root)).toEqual(none);
    expect(attemptStateFile(worktree)).toEqual(none);
    git(root, ["worktree", "lock", "--reason", "kept by hand", worktree]);
    expect(attemptStateFile(worktree)).toEqual(none);
    expect(attemptStateFile(outside)).toEqual(none);
    expect(located(root)).toBe(graph);
  });

  it("is the same name before and after the State File exists", () => {
    const root = repository();
    const graph = graphIn(root);
    const worktree = worktreeOf(root, "one");
    lockFor(root, worktree, graph);
    unlinkSync(graph);
    expect(located(worktree)).toBe(graph);
  });

  it("is a refusal when Git's own files cannot be read", () => {
    const root = repository();
    const worktree = worktreeOf(root, "one");
    lockFor(root, worktree, graphIn(root));
    const lock = join(root, ".git", "worktrees", "one", "locked");
    rmSync(lock);
    mkdirSync(lock);
    expect(attemptStateFile(worktree).ok).toBe(false);
  });

  it("passes over a worktree whose record is damaged", () => {
    const root = repository();
    const graph = graphIn(root);
    const worktree = worktreeOf(root, "one");
    worktreeOf(root, "other");
    lockFor(root, worktree, graph);
    rmSync(join(root, ".git", "worktrees", "other", "gitdir"));
    expect(located(worktree)).toBe(graph);
  });
});
