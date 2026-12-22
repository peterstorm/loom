/**
 * An attempt's worktree over real repositories (ADR-0167): preparing it brings
 * in the main tree's uncommitted work, doing it again never touches the
 * attempt's work, and a sweep finds whatever a crash left.
 */
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { installAttempt } from "../../src/orchestration/attempt-installer";
import { prepareAttempt, sweepAttempts, type AttemptPreparation } from "../../src/orchestration/attempt-worktree";
import { resolveCanonicalGitRepositoryRoot, type CanonicalRepositoryRoot } from "../../src/utils/workspace-digest";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";
import { committedRepository, git, gitResult, write } from "../fixtures/git-repository";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const FIRST = "a".repeat(64);
const SECOND = "b".repeat(64);

function repository(files: Readonly<Record<string, string>> = {}): CanonicalRepositoryRoot {
  const directory = canonicalTempDir("loom-attempt-main-");
  roots.push(directory);
  committedRepository(directory, { ".gitignore": "node_modules/\n", "src/a.ts": "a v1\n", "src/b.ts": "b v1\n", ...files });
  const root = resolveCanonicalGitRepositoryRoot(directory);
  if (!root.ok) throw new Error("not a repository");
  return root.value;
}

/** A worktree as the harness makes one: inside the repository, on a branch of its own. */
function harnessWorktree(mainTree: string, name: string): string {
  const path = join(mainTree, ".claude", "worktrees", name);
  git(mainTree, ["worktree", "add", "--quiet", "-b", `agent-${name}`, path]);
  return path;
}

const preparing = (mainTree: CanonicalRepositoryRoot, over: Partial<AttemptPreparation> = {}): AttemptPreparation => ({
  mainTree, worktree: over.worktree ?? harnessWorktree(mainTree, "one"), declared: ["src/a.ts"], authorityDigest: FIRST, retries: null, ...over,
});

function prepared(preparation: AttemptPreparation) {
  const result = prepareAttempt(preparation);
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  return result.value;
}

const read = (root: string, path: string): string => readFileSync(join(root, path), "utf-8");
const worktrees = (root: string): string => gitResult(root, ["worktree", "list", "--porcelain"]).stdout;
const bases = (root: string): string => gitResult(root, ["for-each-ref", "--format=%(refname)", "refs/loom/attempt/"]).stdout;

describe("prepareAttempt", () => {
  it("brings the worktree to the main tree's HEAD and uncommitted work, without the sibling worktrees", () => {
    const mainTree = repository();
    const worktree = harnessWorktree(mainTree, "one");
    harnessWorktree(mainTree, "two");
    write(mainTree, "src/later.ts", "committed after the worktree was made\n");
    git(mainTree, ["add", "src/later.ts"]);
    git(mainTree, ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "later"]);
    write(mainTree, "src/a.ts", "a, uncommitted\n");
    write(mainTree, "src/new.ts", "untracked\n");
    rmSync(join(mainTree, "src/b.ts"));

    const root = prepared(preparing(mainTree, { worktree }));

    expect(root).toBe(worktree);
    expect([read(root, "src/later.ts"), read(root, "src/a.ts"), read(root, "src/new.ts")])
      .toEqual(["committed after the worktree was made\n", "a, uncommitted\n", "untracked\n"]);
    expect(existsSync(join(root, "src/b.ts"))).toBe(false);
    expect(existsSync(join(root, ".claude/worktrees"))).toBe(false);
  });

  it("leaves a prepared worktree alone, even when the main tree has moved on", () => {
    const mainTree = repository();
    const preparation = preparing(mainTree);
    const root = prepared(preparation);
    write(root, "src/a.ts", "the attempt's\n");
    write(mainTree, "src/b.ts", "b v2\n");

    expect(prepared(preparation)).toBe(root);
    expect(read(root, "src/a.ts")).toBe("the attempt's\n");
    expect(read(root, "src/b.ts")).toBe("b v1\n");
  });

  it("starts over when an earlier preparation stopped before it recorded the base", () => {
    const mainTree = repository();
    const preparation = preparing(mainTree);
    const root = prepared(preparation);
    git(mainTree, ["update-ref", "-d", `refs/loom/attempt/${FIRST}`]);
    write(root, "src/a.ts", "half copied");
    write(root, "src/stray.ts", "stray\n");

    prepared(preparation);
    expect(read(root, "src/a.ts")).toBe("a v1\n");
    expect(existsSync(join(root, "src/stray.ts"))).toBe(false);
  });

  it("refuses a worktree that holds uncommitted work, and leaves the work there", () => {
    const mainTree = repository();
    const worktree = harnessWorktree(mainTree, "one");
    write(worktree, "src/mine.ts", "someone's\n");

    expect(prepareAttempt(preparing(mainTree, { worktree }))).toMatchObject({ ok: false, error: { kind: "worktree-in-use" } });
    expect(read(worktree, "src/mine.ts")).toBe("someone's\n");
    expect(worktrees(mainTree)).not.toContain("locked");
  });

  it("refuses another attempt's worktree, the main tree and a directory that is no worktree root", () => {
    const mainTree = repository();
    const preparation = preparing(mainTree);
    prepared(preparation);

    expect(prepareAttempt({ ...preparation, authorityDigest: SECOND })).toMatchObject({ ok: false, error: { kind: "worktree-in-use" } });
    for (const worktree of [mainTree, join(mainTree, "src"), canonicalTempDir("loom-attempt-none-")]) {
      if (!worktree.startsWith(mainTree)) roots.push(worktree);
      expect(prepareAttempt({ ...preparation, worktree })).toMatchObject({ ok: false, error: { kind: "not-a-worktree" } });
    }
  });

  it("reports a main tree Git cannot read, and dependencies it cannot share, and is prepared once they are repaired", () => {
    const mainTree = repository();
    const preparation = preparing(mainTree);
    const index = readFileSync(join(mainTree, ".git/index"));
    write(mainTree, ".git/index", "not an index");
    expect(prepareAttempt(preparation)).toMatchObject({ ok: false, error: { kind: "copy-failed", detail: expect.stringContaining("git status") } });
    writeFileSync(join(mainTree, ".git/index"), index);
    write(mainTree, "node_modules", "a file where the directory belongs\n");
    expect(prepareAttempt(preparation)).toMatchObject({ ok: false, error: { kind: "copy-failed", detail: expect.stringContaining("sharing node_modules failed") } });
    rmSync(join(mainTree, "node_modules"));
    expect(prepareAttempt(preparation).ok).toBe(true);
  });

  it("takes over the harness's own lock", () => {
    const mainTree = repository();
    const worktree = harnessWorktree(mainTree, "one");
    git(mainTree, ["worktree", "lock", "--reason", "claude agent one", worktree]);

    prepared(preparing(mainTree, { worktree }));
    expect(worktrees(mainTree)).toContain(`locked loom attempt ${FIRST}`);
  });

  it("links the dependencies, and copies them for a Task that may install packages", () => {
    const mainTree = repository({ "package.json": "{}\n", "packages/own/index.js": "own\n" });
    write(mainTree, "node_modules/ext/index.js", "ext\n");
    const linked = prepared(preparing(mainTree));
    expect(lstatSync(join(linked, "node_modules")).isSymbolicLink()).toBe(true);

    symlinkSync("../packages/own", join(mainTree, "node_modules/own"));
    const own = prepared(preparing(mainTree, { worktree: harnessWorktree(mainTree, "two"), declared: ["package.json"], authorityDigest: SECOND }));
    write(own, "node_modules/ext/index.js", "installed by the attempt\n");
    write(own, "packages/own/index.js", "edited by the attempt\n");
    expect(read(own, "node_modules/own/index.js")).toBe("edited by the attempt\n");
    expect(read(mainTree, "node_modules/ext/index.js")).toBe("ext\n");
    expect(read(mainTree, "packages/own/index.js")).toBe("own\n");
  });

  it("gives a retry the failed attempt's declared files, over today's main tree, and keeps the first base", () => {
    const mainTree = repository();
    const failed = prepared(preparing(mainTree));
    write(failed, "src/a.ts", "first try\n");
    write(failed, "src/b.ts", "undeclared\n");
    write(mainTree, "src/dependency.ts", "installed since\n");

    const retry = preparing(mainTree, {
      worktree: harnessWorktree(mainTree, "two"), authorityDigest: SECOND, retries: { codeRoot: failed, authorityDigest: FIRST },
    });
    const codeRoot = prepared(retry);
    expect([read(codeRoot, "src/a.ts"), read(codeRoot, "src/b.ts"), read(codeRoot, "src/dependency.ts")])
      .toEqual(["first try\n", "b v1\n", "installed since\n"]);
    expect(installAttempt({ mainTree, codeRoot, declared: retry.declared, authorityDigest: SECOND }))
      .toEqual({ ok: true, value: { kind: "install", paths: ["src/a.ts"] } });
    expect(read(mainTree, "src/a.ts")).toBe("first try\n");
  });
});

describe("sweepAttempts", () => {
  it("clears every attempt that is not live, and touches neither the live one, other worktrees nor the dependencies", () => {
    const mainTree = repository();
    write(mainTree, "node_modules/ext/index.js", "ext\n");
    const live = prepared(preparing(mainTree));
    const over = prepared(preparing(mainTree, { worktree: harnessWorktree(mainTree, "two"), authorityDigest: SECOND }));
    const users = harnessWorktree(mainTree, "users");

    expect(sweepAttempts(mainTree, new Set([FIRST]))).toEqual([]);
    expect([existsSync(live), existsSync(over), existsSync(users)]).toEqual([true, false, true]);
    expect(bases(mainTree)).toBe(`refs/loom/attempt/${FIRST}\n`);
    expect(read(mainTree, "node_modules/ext/index.js")).toBe("ext\n");
  });

  it("clears a worktree whose directory is gone, and a base without a worktree", () => {
    const mainTree = repository();
    const root = prepared(preparing(mainTree));
    mkdirSync(join(mainTree, "aside"));
    renameSync(root, join(mainTree, "aside", "moved"));
    git(mainTree, ["update-ref", `refs/loom/attempt/${SECOND}`, "HEAD^{tree}"]);

    expect(sweepAttempts(mainTree, new Set())).toEqual([]);
    expect(worktrees(mainTree)).not.toContain("locked");
    expect(bases(mainTree)).toBe("");
  });
});
