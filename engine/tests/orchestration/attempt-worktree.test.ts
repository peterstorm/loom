/**
 * An attempt's worktree over real repositories (ADR-0167): preparing it brings
 * in the main tree's uncommitted work, doing it again never touches the
 * attempt's work, and a sweep finds whatever a crash left.
 */
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { installAttempt } from "../../src/orchestration/attempt-installer";
import { prepareAttempt, sweepAttempts, type AttemptPreparation } from "../../src/orchestration/attempt-worktree";
import { resolveCanonicalGitRepositoryRoot, type CanonicalRepositoryRoot } from "../../src/utils/workspace-digest";
import { attemptDigest } from "../fixtures/attempt-code-root";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";
import { committedRepository, git, gitResult, write } from "../fixtures/git-repository";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const FIRST = attemptDigest("a");
const SECOND = attemptDigest("b");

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
    const noRepository = canonicalTempDir("loom-attempt-none-");
    roots.push(noRepository);
    const notLinked = "it is not a linked worktree of the main tree's repository";
    for (const [worktree, detail] of [[mainTree, notLinked], [join(mainTree, "src"), notLinked], [noRepository, expect.stringContaining("not a git repository")]] as const) {
      expect(prepareAttempt({ ...preparation, worktree })).toEqual({ ok: false, error: { kind: "not-a-worktree", path: worktree, detail } });
    }
  });

  it("reports a main tree whose worktrees Git cannot list", () => {
    const mainTree = repository();
    const preparation = preparing(mainTree);
    renameSync(join(mainTree, ".git"), join(mainTree, "aside.git"));

    expect(prepareAttempt(preparation)).toMatchObject({ ok: false, error: { kind: "copy-failed", detail: expect.stringContaining("git worktree") } });
  });

  it("gives an attempt one worktree: a second is refused while the first is there, and prepared from the start when it is gone", () => {
    const mainTree = repository();
    write(mainTree, "src/a.ts", "a, uncommitted\n");
    const first = prepared(preparing(mainTree));
    const again = preparing(mainTree, { worktree: harnessWorktree(mainTree, "two") });

    expect(prepareAttempt(again)).toMatchObject({ ok: false, error: { kind: "worktree-in-use", detail: `the attempt already works in ${first}` } });
    expect(read(again.worktree, "src/a.ts")).toBe("a v1\n");

    git(mainTree, ["worktree", "remove", "--force", "--force", first]);
    write(mainTree, "src/a.ts", "a, changed since\n");
    const codeRoot = prepared(again);
    expect(read(codeRoot, "src/a.ts")).toBe("a, changed since\n");
    expect(installAttempt({ mainTree, codeRoot, declared: again.declared, authorityDigest: FIRST }))
      .toEqual({ ok: true, value: { kind: "install", paths: [] } });
  });

  it("installs from a declared directory that holds dependencies of its own, which are no work of the attempt", () => {
    const mainTree = repository({ "pkg/a.ts": "a v1\n" });
    write(mainTree, "pkg/node_modules/ext/index.js", "ext\n");
    const preparation = preparing(mainTree, { declared: ["pkg"] });
    const codeRoot = prepared(preparation);
    expect(read(codeRoot, "pkg/node_modules/ext/index.js")).toBe("ext\n");
    expect(gitResult(codeRoot, ["status", "--porcelain", "--untracked-files=all"]).stdout).toBe("");
    write(codeRoot, "pkg/a.ts", "a v2\n");

    expect(installAttempt({ mainTree, codeRoot, declared: preparation.declared, authorityDigest: FIRST }))
      .toEqual({ ok: true, value: { kind: "install", paths: ["pkg/a.ts"] } });
    expect(read(mainTree, "pkg/a.ts")).toBe("a v2\n");
    expect(read(mainTree, "pkg/node_modules/ext/index.js")).toBe("ext\n");
  });

  it("reports a main tree Git cannot read, and dependencies it cannot share, and is prepared once they are repaired", () => {
    const mainTree = repository();
    const preparation = preparing(mainTree);
    const index = readFileSync(join(mainTree, ".git/index"));
    write(mainTree, ".git/index", "not an index");
    expect(prepareAttempt(preparation)).toMatchObject({ ok: false, error: { kind: "copy-failed", detail: expect.stringContaining("git status") } });
    writeFileSync(join(mainTree, ".git/index"), index);
    write(mainTree, "node_modules", "a file where the directory belongs\n");
    expect(prepareAttempt(preparation)).toMatchObject({ ok: false, error: { kind: "copy-failed", detail: expect.stringMatching(/^sharing node_modules failed: [^;]*$/) } });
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
    expect(readlinkSync(join(linked, "node_modules/ext"))).toBe(join(mainTree, "node_modules/ext"));

    symlinkSync("../packages/own", join(mainTree, "node_modules/own"));
    const own = prepared(preparing(mainTree, { worktree: harnessWorktree(mainTree, "two"), declared: ["package.json"], authorityDigest: SECOND }));
    write(own, "node_modules/ext/index.js", "installed by the attempt\n");
    write(own, "packages/own/index.js", "edited by the attempt\n");
    expect(read(own, "node_modules/own/index.js")).toBe("edited by the attempt\n");
    expect(read(mainTree, "node_modules/ext/index.js")).toBe("ext\n");
    expect(read(mainTree, "packages/own/index.js")).toBe("own\n");
  });

  it("copies the files a linked node_modules names, never the link", () => {
    const mainTree = repository({ "package.json": "{}\n", "packages/own/index.js": "own\n" });
    const store = canonicalTempDir("loom-attempt-store-");
    roots.push(store);
    write(store, "ext/index.js", "ext\n");
    symlinkSync(join(mainTree, "packages/own"), join(store, "own"));
    symlinkSync(store, join(mainTree, "node_modules"));
    git(mainTree, ["config", "core.excludesFile", join(mainTree, ".git/excludes")]);
    write(mainTree, ".git/excludes", "node_modules\n");

    const codeRoot = prepared(preparing(mainTree, { declared: ["package.json"] }));
    expect(lstatSync(join(codeRoot, "node_modules")).isDirectory()).toBe(true);
    write(codeRoot, "node_modules/ext/index.js", "installed by the attempt\n");
    expect(read(store, "ext/index.js")).toBe("ext\n");
    expect(readlinkSync(join(codeRoot, "node_modules/own"))).toBe(join(codeRoot, "packages/own"));
    expect(readlinkSync(join(store, "own"))).toBe(join(mainTree, "packages/own"));
  });

  it("refuses a retry of an attempt that has no base, and records none for the retry", () => {
    const mainTree = repository();
    const failed = prepared(preparing(mainTree));
    git(mainTree, ["update-ref", "-d", `refs/loom/attempt/${FIRST}`]);

    expect(prepareAttempt(preparing(mainTree, {
      worktree: harnessWorktree(mainTree, "two"), authorityDigest: SECOND, retries: { codeRoot: failed, authorityDigest: FIRST },
    }))).toEqual({ ok: false, error: { kind: "no-base", ref: `refs/loom/attempt/${FIRST}` } });
    expect(bases(mainTree)).toBe("");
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

  it("keeps the lock and base of a worktree it cannot remove, clears the others, and finds it the next time", () => {
    const mainTree = repository();
    const stuck = prepared(preparing(mainTree));
    const over = prepared(preparing(mainTree, { worktree: harnessWorktree(mainTree, "two"), authorityDigest: SECOND }));
    write(stuck, "pinned/file.txt", "cannot be unlinked from a read-only directory\n");
    chmodSync(join(stuck, "pinned"), 0o500);
    try {
      const problems = sweepAttempts(mainTree, new Set());
      expect(existsSync(over)).toBe(false);
      // Root ignores directory permissions.
      if (process.getuid?.() !== 0) {
        expect(problems).toEqual([expect.stringContaining(`removing ${stuck} failed`)]);
        expect(worktrees(mainTree)).toContain(`locked loom attempt ${FIRST}`);
        expect(bases(mainTree)).toBe(`refs/loom/attempt/${FIRST}\n`);
      }
    } finally {
      if (existsSync(stuck)) chmodSync(join(stuck, "pinned"), 0o700);
    }
    expect(sweepAttempts(mainTree, new Set())).toEqual([]);
    expect([existsSync(stuck), bases(mainTree)]).toEqual([false, ""]);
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
