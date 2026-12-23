/** Where attempts work in a project that says nothing about it, over real repositories. */
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ignoredPaths, observeWorktreesDefault } from "../../src/orchestration/attempt-worktrees-default";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";
import { withEnvOverlaySync } from "../fixtures/env-overlay";
import { git, MAIN_TREE_LAYOUTS, repositoryLaidOut, write } from "../fixtures/git-repository";

const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function temporary(): string {
  const home = canonicalTempDir("loom-worktrees-default-");
  homes.push(home);
  return home;
}

const FILES = { "a.ts": "v1\n", ".gitignore": ".claude/\n.pi/\ndist/\n.env\n" };
const defaultAt = (root: string, state = ".claude/state/active_task_graph.json", override?: string) =>
  withEnvOverlaySync({ LOOM_STATE_PATH: override }, () => {
    const path = join(root, state);
    mkdirSync(join(path, ".."), { recursive: true });
    return observeWorktreesDefault(path);
  });

describe("observeWorktreesDefault", () => {
  it.each(MAIN_TREE_LAYOUTS)("a repository with its Git directory as %s", (layout) => {
    const root = repositoryLaidOut(layout, temporary(), FILES);
    expect(defaultAt(root)).toEqual(layout === "a separate Git directory"
      ? { use: "off", reason: "the repository's Git directory lies elsewhere and does not name this tree" }
      : { use: "on" });
  });

  it("a linked worktree with a graph of its own, and a graph of Pi's", () => {
    const home = temporary();
    const root = repositoryLaidOut("in the tree", home, FILES);
    const linked = join(home, "linked");
    git(root, ["worktree", "add", "--quiet", "--detach", linked]);
    expect(defaultAt(linked)).toEqual({ use: "on" });
    expect(defaultAt(root, ".pi/state/active_task_graph.json")).toEqual({ use: "on" });
  });

  it("is off where there is no repository, or no commit to start from", () => {
    const home = temporary();
    expect(defaultAt(home)).toMatchObject({ use: "off", reason: expect.stringContaining("repository root is unavailable") });
    git(home, ["init", "-q"]);
    expect(defaultAt(home)).toEqual({ use: "off", reason: "the repository has no commit to start a worktree from" });
  });

  it("is off where a worktree would hold an empty directory in place of a submodule", () => {
    const home = temporary();
    repositoryLaidOut("a submodule", home, FILES);
    expect(defaultAt(join(home, "outer"))).toEqual({ use: "off", reason: "a new worktree does not hold the files of the repository's submodules" });
  });

  it("is off where an agent's hooks would not find the graph", () => {
    const root = repositoryLaidOut("in the tree", temporary(), FILES);
    const lost = { use: "off", reason: "an agent in a worktree would not find this TaskGraph" };
    expect(defaultAt(root, "custom/graph.json")).toEqual(lost);
    expect(defaultAt(root, "custom/graph.json", "custom/graph.json")).toEqual(lost);
    expect(defaultAt(root, "custom/graph.json", join(root, "custom/graph.json"))).toEqual({ use: "on" });
  });
});

describe("ignoredPaths", () => {
  it("names a wholly ignored directory once, and does not know outside a repository", () => {
    const home = temporary();
    const root = repositoryLaidOut("in the tree", home, FILES);
    write(root, "dist/a/b.js", "");
    write(root, "dist/c.js", "");
    write(root, ".env", "");
    write(root, "new.ts", "");
    expect(ignoredPaths(root)).toEqual([".env", "dist"]);
    expect(ignoredPaths(home)).toBeNull();
  });
});
