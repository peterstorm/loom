/**
 * An attempt's worktree over real repositories (ADR-0167): preparing it brings
 * in the main tree's uncommitted work, doing it again never touches the
 * attempt's work, and a sweep finds whatever a crash left.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AttemptName } from "../../src/core/attempt-name";
import { makerLabel } from "../../src/core/attempt-worktree";
import { makeAgentWorktree } from "../../src/orchestration/agent-worktree";
import { installAttempt } from "../../src/orchestration/attempt-installer";
import { prepareAttempt, sweepAttempts, type AttemptPreparation } from "../../src/orchestration/attempt-worktree";
import { NO_HOOKS } from "../../src/utils/git-execution-policy";
import { resolveCanonicalGitRepositoryRoot, type CanonicalRepositoryRoot } from "../../src/utils/workspace-digest";
import { attemptNamed } from "../fixtures/attempt-code-root";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";
import { withEnvOverlaySync } from "../fixtures/env-overlay";
import { gitOnlyPath } from "../fixtures/git-only-path";
import { withGitShim } from "../fixtures/git-path-shim";
import { committedRepository, git, gitResult, write } from "../fixtures/git-repository";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const FIRST = attemptNamed("a");
const SECOND = attemptNamed("b");
const baseRef = ({ graph, authorityDigest }: AttemptName): string => `refs/loom/attempt/${graph}/${authorityDigest}`;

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
  mainTree, stateFile: join(mainTree, ".claude/state/active_task_graph.json"), worktree: over.worktree ?? harnessWorktree(mainTree, "one"), declared: ["src/a.ts"], ignoredFiles: [], attempt: FIRST, retries: null, unconfinedReported: () => true, ...over,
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

  it("leaves the State File out, wherever the graph's is kept", () => {
    const mainTree = repository();
    const theirs = ["custom/graph.json", "custom/.task_graph", ".claude/state/active_task_graph.json"];
    for (const path of [...theirs, "custom/other.json"]) write(mainTree, path, "{}\n");
    const root = prepared(preparing(mainTree, { stateFile: join(mainTree, "custom/graph.json") }));
    expect([...theirs, "custom/other.json"].filter((path) => existsSync(join(root, path)))).toEqual(["custom/other.json"]);
  });

  it("leaves a State File out that is named through a link", () => {
    const mainTree = repository();
    write(mainTree, "custom/graph.json", "{}\n");
    const link = join(canonicalTempDir("loom-attempt-link-"), "main");
    roots.push(dirname(link));
    symlinkSync(mainTree, link);
    const root = prepared(preparing(mainTree, { stateFile: join(link, "custom/graph.json") }));
    expect(existsSync(join(root, "custom/graph.json"))).toBe(false);
  });

  /** A bubblewrap that works when there are no limits, and runs `confining` when it is to confine a worktree. */
  function withSandbox(confining: string, operation: () => void): void {
    const bin = canonicalTempDir("loom-attempt-sandbox-");
    roots.push(bin);
    write(bin, "bwrap", `#!/bin/sh\ncase "$*" in *--ro-bind*) ${confining};; *) exit 0;; esac\n`);
    chmodSync(join(bin, "bwrap"), 0o755);
    withEnvOverlaySync({ PATH: `${bin}${delimiter}${process.env.PATH}` }, operation);
  }
  /** No bubblewrap that works, anywhere on the path. */
  const withoutSandbox = (operation: () => void): void => {
    const bin = canonicalTempDir("loom-attempt-no-sandbox-");
    roots.push(bin);
    withEnvOverlaySync({ PATH: gitOnlyPath(bin) }, operation);
  };
  const limitsOf = (mainTree: string): string => join(mainTree, ".git", "worktrees", "one", "loom-confinement");

  it.runIf(process.platform === "linux")("confines the Bash commands run in it", () => {
    const mainTree = repository();
    withSandbox("exit 0", () => prepared(preparing(mainTree)));
    expect(readFileSync(limitsOf(mainTree), "utf8")).toContain("exec '");
  });

  it.runIf(process.platform === "linux")("is not prepared when the sandbox refuses this one worktree", () => {
    const mainTree = repository();
    withSandbox("echo no such mount >&2; exit 1", () =>
      expect(prepareAttempt(preparing(mainTree))).toMatchObject({ ok: false, error: { kind: "copy-failed", detail: expect.stringMatching(/cannot confine .*no such mount/) } }));
    expect([bases(mainTree), existsSync(limitsOf(mainTree))]).toEqual(["", false]);
  });

  it.runIf(process.platform === "linux")("starts unconfined only when the operator was told, and is prepared by the next call once the sandbox works again", () => {
    const mainTree = repository();
    const untold = preparing(mainTree, { unconfinedReported: () => false });
    withoutSandbox(() =>
      expect(prepareAttempt(untold)).toMatchObject({ ok: false, error: { kind: "copy-failed", detail: expect.stringMatching(/started as confined, and no sandbox works now: no sandbox is installed/) } }));
    expect(bases(mainTree)).toBe("");
    withSandbox("exit 0", () => prepared(untold));
    expect(existsSync(limitsOf(mainTree))).toBe(true);

    const told = repository();
    withoutSandbox(() => prepared(preparing(told)));
    expect(existsSync(limitsOf(told))).toBe(false);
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
    git(mainTree, ["update-ref", "-d", baseRef(FIRST)]);
    write(root, "src/a.ts", "half copied");
    write(root, "src/stray.ts", "stray\n");

    prepared(preparation);
    expect(read(root, "src/a.ts")).toBe("a v1\n");
    expect(existsSync(join(root, "src/stray.ts"))).toBe(false);
  });

  it("refuses its own worktree when that was unlocked before a stopped copy could finish", () => {
    const mainTree = repository();
    const preparation = preparing(mainTree);
    const root = prepared(preparation);
    git(mainTree, ["update-ref", "-d", baseRef(FIRST)]);
    git(mainTree, ["worktree", "unlock", root]);
    write(root, "src/a.ts", "half copied, or the agent's\n");

    expect(prepareAttempt(preparation)).toMatchObject({ ok: false, error: { kind: "worktree-in-use", detail: "it holds uncommitted changes" } });
    expect(read(root, "src/a.ts")).toBe("half copied, or the agent's\n");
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

    expect(prepareAttempt({ ...preparation, attempt: SECOND })).toMatchObject({ ok: false, error: { kind: "worktree-in-use" } });
    const noRepository = canonicalTempDir("loom-attempt-none-");
    roots.push(noRepository);
    const notLinked = "it is not a linked worktree of the main tree's repository";
    for (const [worktree, detail] of [[mainTree, notLinked], [join(mainTree, "src"), notLinked], [repository(), notLinked], [noRepository, expect.stringContaining("not a git repository")]] as const) {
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
    expect(installAttempt({ mainTree, codeRoot, declared: again.declared, attempt: FIRST }))
      .toEqual({ ok: true, value: { kind: "install", paths: [] } });
  });

  it("prepares another worktree when the first one's directory was deleted by hand", () => {
    const mainTree = repository();
    const first = prepared(preparing(mainTree));
    rmSync(first, { recursive: true });

    const again = prepared(preparing(mainTree, { worktree: harnessWorktree(mainTree, "two") }));
    expect(read(again, "src/a.ts")).toBe("a v1\n");
    expect(worktrees(mainTree)).not.toContain(first);
  });

  it("counts a first worktree it cannot look at as there", () => {
    const mainTree = repository();
    const closed = canonicalTempDir("loom-attempt-closed-");
    roots.push(closed);
    const first = join(closed, "one");
    git(mainTree, ["worktree", "add", "--quiet", "--detach", first]);
    prepared(preparing(mainTree, { worktree: first }));
    const again = preparing(mainTree, { worktree: harnessWorktree(mainTree, "two") });
    chmodSync(closed, 0o000);
    try {
      const refused = prepareAttempt(again);
      // Root ignores directory permissions.
      if (process.getuid?.() !== 0) expect(refused).toMatchObject({ ok: false, error: { kind: "worktree-in-use", detail: `the attempt already works in ${first}` } });
    } finally {
      chmodSync(closed, 0o700);
    }
  });

  it("stops when Git keeps the record of the first worktree, whose directory is gone", () => {
    const mainTree = repository();
    rmSync(prepared(preparing(mainTree)), { recursive: true });
    const record = join(mainTree, ".git", "worktrees", "one");
    const again = preparing(mainTree, { worktree: harnessWorktree(mainTree, "two") });
    chmodSync(record, 0o500);
    try {
      const stopped = prepareAttempt(again);
      // Root ignores directory permissions.
      if (process.getuid?.() !== 0) expect(stopped).toMatchObject({ ok: false, error: { kind: "copy-failed", detail: expect.stringContaining("git worktree") } });
    } finally {
      chmodSync(record, 0o700);
    }
  });

  it("reports an ignored declared file it cannot copy", () => {
    const mainTree = repository({ ".gitignore": "*.env\n" });
    write(mainTree, "local.env", "A=1\n");
    chmodSync(join(mainTree, "local.env"), 0o000);
    const result = prepareAttempt(preparing(mainTree, { declared: ["local.env"] }));
    // Root ignores file permissions.
    if (process.getuid?.() !== 0) expect(result).toMatchObject({ ok: false, error: { kind: "copy-failed", detail: expect.stringContaining("copying the declared and ignored files failed") } });
  });

  it("brings a declared file along that Git ignores, permissions included, and installs what became of it", () => {
    const mainTree = repository({ ".gitignore": "node_modules/\n*.env\n" });
    write(mainTree, "local.env", "A=1\n");
    chmodSync(join(mainTree, "local.env"), 0o600);
    write(mainTree, "undeclared.env", "B=1\n");
    const preparation = preparing(mainTree, { declared: ["local.env", "new.env"] });
    const codeRoot = prepared(preparation);
    expect(read(codeRoot, "local.env")).toBe("A=1\n");
    expect(statSync(join(codeRoot, "local.env")).mode & 0o777).toBe(0o600);
    expect(existsSync(join(codeRoot, "undeclared.env"))).toBe(false);
    write(codeRoot, "local.env", "A=2\n");
    write(codeRoot, "new.env", "C=1\n");

    expect(installAttempt({ mainTree, codeRoot, declared: preparation.declared, attempt: FIRST }))
      .toEqual({ ok: true, value: { kind: "install", paths: ["local.env", "new.env"] } });
    expect([read(mainTree, "local.env"), read(mainTree, "new.env")]).toEqual(["A=2\n", "C=1\n"]);
    expect(statSync(join(mainTree, "local.env")).mode & 0o777).toBe(0o600);
  });

  it("brings the ignored files the manifest names, directories whole, as they are in the main tree now, and never installs them", () => {
    const mainTree = repository({ ".gitignore": "node_modules/\ngen/\n*.env\n" });
    write(mainTree, "gen/api/client.ts", "generated\n");
    write(mainTree, "local.env", "A=1\n");
    write(mainTree, "other.env", "not named\n");
    const preparation = preparing(mainTree, { ignoredFiles: ["gen", "local.env", "gone.env"] });
    const codeRoot = prepared(preparation);
    expect([read(codeRoot, "gen/api/client.ts"), read(codeRoot, "local.env")]).toEqual(["generated\n", "A=1\n"]);
    expect([existsSync(join(codeRoot, "other.env")), existsSync(join(codeRoot, "gone.env"))]).toEqual([false, false]);
    write(codeRoot, "gen/api/client.ts", "regenerated by the attempt\n");

    expect(installAttempt({ mainTree, codeRoot, declared: preparation.declared, attempt: FIRST })).toEqual({ ok: true, value: { kind: "install", paths: [] } });
    expect(read(mainTree, "gen/api/client.ts")).toBe("generated\n");
  });

  it("refuses a named ignored file reached through a link", () => {
    const mainTree = repository();
    const outside = canonicalTempDir("loom-attempt-outside-");
    roots.push(outside);
    write(outside, "x.env", "outside\n");
    symlinkSync(outside, join(mainTree, "linked"), "dir");
    expect(prepareAttempt(preparing(mainTree, { ignoredFiles: ["linked/x.env"] })))
      .toMatchObject({ ok: false, error: { kind: "copy-failed", detail: expect.stringContaining("ignored file") } });
    expect(read(outside, "x.env")).toBe("outside\n");
  });

  it("drops an ignored declared file an interrupted preparation left, once the main tree has none", () => {
    const mainTree = repository({ ".gitignore": "*.env\n" });
    write(mainTree, "local.env", "A=1\n");
    const preparation = preparing(mainTree, { declared: ["local.env"] });
    const codeRoot = prepared(preparation);
    git(mainTree, ["update-ref", "-d", baseRef(FIRST)]);
    rmSync(join(mainTree, "local.env"));

    prepared(preparation);
    expect(existsSync(join(codeRoot, "local.env"))).toBe(false);
  });

  it("refuses a declared file reached through a link, so nothing outside the copy is written", () => {
    const mainTree = repository();
    const outside = canonicalTempDir("loom-attempt-outside-");
    roots.push(outside);
    write(outside, "x.ts", "outside\n");
    symlinkSync(outside, join(mainTree, "linked"), "dir");

    expect(prepareAttempt(preparing(mainTree, { declared: ["linked/x.ts"] })))
      .toMatchObject({ ok: false, error: { kind: "scope-path-failed", path: "linked/x.ts" } });
    expect(read(outside, "x.ts")).toBe("outside\n");
  });

  it("refuses a declared directory Git ignores before anything is claimed", () => {
    const mainTree = repository({ ".gitignore": "out/\n" });
    write(mainTree, "out/existing.js", "built\n");

    expect(prepareAttempt(preparing(mainTree, { declared: ["out"] }))).toEqual({ ok: false, error: { kind: "ignored-directory", path: "out" } });
    expect(worktrees(mainTree)).not.toContain("locked");
  });

  it("brings a declared link along as a link", () => {
    const mainTree = repository();
    symlinkSync("a.ts", join(mainTree, "src/link.ts"));
    git(mainTree, ["add", "src/link.ts"]);
    git(mainTree, ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "link"]);

    const codeRoot = prepared(preparing(mainTree, { declared: ["src/link.ts"] }));
    expect(readlinkSync(join(codeRoot, "src/link.ts"))).toBe("a.ts");
  });

  it("reports a recorded base that cannot be read, to a second preparation and to an installation", () => {
    const mainTree = repository();
    const preparation = preparing(mainTree);
    const codeRoot = prepared(preparation);
    const listing = `160000 commit ${gitResult(mainTree, ["rev-parse", "HEAD"]).stdout.trim()}\tsub\n`;
    const tree = spawnSync("git", ["mktree", "--missing"], { cwd: mainTree, input: listing, encoding: "utf-8" }).stdout.trim();
    git(mainTree, ["update-ref", baseRef(FIRST), tree]);

    const unreadable = { ok: false, error: { kind: "git-failed", command: "ls-tree" } };
    expect(prepareAttempt(preparation)).toMatchObject(unreadable);
    expect(installAttempt({ mainTree, codeRoot, declared: preparation.declared, attempt: FIRST })).toMatchObject(unreadable);
  });

  it("installs from a declared directory that holds dependencies of its own, which are no work of the attempt", () => {
    const mainTree = repository({ "pkg/a.ts": "a v1\n" });
    write(mainTree, "pkg/node_modules/ext/index.js", "ext\n");
    write(mainTree, ".git/info/exclude", "*.log\n");
    write(mainTree, "pkg/run.log", "ignored, and not declared by name\n");
    const preparation = preparing(mainTree, { declared: ["pkg"] });
    const codeRoot = prepared(preparation);
    expect(existsSync(join(codeRoot, "pkg/run.log"))).toBe(false);
    expect(read(codeRoot, "pkg/node_modules/ext/index.js")).toBe("ext\n");
    expect(gitResult(codeRoot, ["status", "--porcelain", "--untracked-files=all"]).stdout).toBe("");
    write(codeRoot, "pkg/a.ts", "a v2\n");

    expect(installAttempt({ mainTree, codeRoot, declared: preparation.declared, attempt: FIRST }))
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
    expect(worktrees(mainTree)).toContain(`locked loom attempt ${FIRST.graph}/${FIRST.authorityDigest}`);
  });

  it("reports a harness's lock Git will not release", async () => {
    const mainTree = repository();
    const worktree = harnessWorktree(mainTree, "one");
    git(mainTree, ["worktree", "lock", "--reason", "claude agent one", worktree]);
    const bin = canonicalTempDir("loom-attempt-git-");
    roots.push(bin);
    await withGitShim(bin, { command: ["-C", mainTree, ...NO_HOOKS, "worktree", "unlock"], script: "echo cannot release >&2; exit 1" }, () =>
      expect(prepareAttempt(preparing(mainTree, { worktree }))).toEqual({ ok: false, error: { kind: "copy-failed", detail: expect.stringContaining("cannot release") } }));
  });

  it("has Git ignore the harness's worktrees in a project that does not", () => {
    const mainTree = repository();
    const listed = (): string => gitResult(mainTree, ["status", "--porcelain", "--untracked-files=all"]).stdout;
    const worktree = harnessWorktree(mainTree, "agent-one");
    expect(listed()).toContain(".claude/worktrees/agent-one/");
    prepared(preparing(mainTree, { worktree }));
    expect(listed()).toBe("");
  });

  it("links the dependencies, and copies them for a Task that may install packages", () => {
    const mainTree = repository({ "package.json": "{}\n", "packages/own/index.js": "own\n" });
    write(mainTree, "node_modules/ext/index.js", "ext\n");
    write(mainTree, "node_modules/@scope/pkg/index.js", "scoped\n");
    write(mainTree, "node_modules/.vite-temp/config.mjs", "cache\n");
    write(mainTree, "node_modules/.bin/ext", "ext\n");
    write(mainTree, "node_modules/.modules.yaml", "installed: all\n");
    const linked = prepared(preparing(mainTree));
    // One link per package, so a scope is a directory of the attempt's own.
    for (const name of ["ext", "@scope/pkg"]) expect(readlinkSync(join(linked, "node_modules", name))).toBe(join(mainTree, "node_modules", name));
    // A tool's cache is each tree's own; what a package manager installed is not.
    expect(existsSync(join(linked, "node_modules/.vite-temp"))).toBe(false);
    for (const installed of [".bin", ".modules.yaml"]) expect(readlinkSync(join(linked, "node_modules", installed))).toBe(join(mainTree, "node_modules", installed));

    symlinkSync("../packages/own", join(mainTree, "node_modules/own"));
    const own = prepared(preparing(mainTree, { worktree: harnessWorktree(mainTree, "two"), declared: ["package.json"], attempt: SECOND }));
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
    prepared(preparing(mainTree));
    git(mainTree, ["update-ref", "-d", baseRef(FIRST)]);

    expect(prepareAttempt(preparing(mainTree, {
      worktree: harnessWorktree(mainTree, "two"), attempt: SECOND, retries: FIRST.authorityDigest,
    }))).toEqual({ ok: false, error: { kind: "no-base", ref: baseRef(FIRST) } });
    expect(bases(mainTree)).toBe("");
  });

  it("gives a retry the failed attempt's declared files, over today's main tree, and keeps the first base", () => {
    const mainTree = repository();
    const failed = prepared(preparing(mainTree));
    write(failed, "src/a.ts", "first try\n");
    write(failed, "src/b.ts", "undeclared\n");
    write(mainTree, "src/dependency.ts", "installed since\n");

    const retry = preparing(mainTree, {
      worktree: harnessWorktree(mainTree, "two"), attempt: SECOND, retries: FIRST.authorityDigest,
    });
    const codeRoot = prepared(retry);
    expect([read(codeRoot, "src/a.ts"), read(codeRoot, "src/b.ts"), read(codeRoot, "src/dependency.ts")])
      .toEqual(["first try\n", "b v1\n", "installed since\n"]);
    expect(installAttempt({ mainTree, codeRoot, declared: retry.declared, attempt: SECOND }))
      .toEqual({ ok: true, value: { kind: "install", paths: ["src/a.ts"] } });
    expect(read(mainTree, "src/a.ts")).toBe("first try\n");
  });

  it("keeps the first attempt's base for a retry, so a change someone else made in between conflicts", () => {
    const mainTree = repository();
    write(prepared(preparing(mainTree)), "src/a.ts", "first try\n");
    write(mainTree, "src/a.ts", "someone else's\n");

    const codeRoot = prepared(preparing(mainTree, { worktree: harnessWorktree(mainTree, "two"), attempt: SECOND, retries: FIRST.authorityDigest }));
    expect(read(codeRoot, "src/a.ts")).toBe("first try\n");
    expect(installAttempt({ mainTree, codeRoot, declared: ["src/a.ts"], attempt: SECOND }))
      .toEqual({ ok: true, value: { kind: "conflict", paths: ["src/a.ts"] } });
  });

  it.each<[string, (admin: string) => void, RegExp]>([
    ["cannot be read", (admin) => { mkdirSync(join(admin, "loom-attempt")); }, /reading which attempt has which worktree failed: .*EISDIR/],
    ["cannot be written", (admin) => { symlinkSync("nowhere/at-all", join(admin, "loom-attempt")); }, /recording whose worktree .*two is failed: .*ENOENT/],
    ["has no room beside it", (admin) => { chmodSync(admin, 0o500); }, /recording whose worktree .*two is failed: .*EACCES/],
  ])("does not prepare a worktree whose record %s, and says so", (_label, damage, detail) => {
    const mainTree = repository();
    const worktree = harnessWorktree(mainTree, "two");
    const admin = join(mainTree, ".git", "worktrees", "two");
    damage(admin);
    try {
      expect(prepareAttempt(preparing(mainTree, { worktree }))).toEqual({ ok: false, error: { kind: "copy-failed", detail: expect.stringMatching(detail) } });
      expect(bases(mainTree)).toBe("");
    } finally {
      chmodSync(admin, 0o700);
    }
  });

  it("refuses a retry whose failed worktree is gone, and changes nothing", () => {
    const mainTree = repository();
    rmSync(prepared(preparing(mainTree)), { recursive: true });
    const worktree = harnessWorktree(mainTree, "two");
    const [listed, recorded] = [worktrees(mainTree), bases(mainTree)];

    expect(prepareAttempt(preparing(mainTree, { worktree, attempt: SECOND, retries: FIRST.authorityDigest })))
      .toEqual({ ok: false, error: { kind: "failed-attempt-gone", authorityDigest: FIRST.authorityDigest } });
    expect([worktrees(mainTree), bases(mainTree)]).toEqual([listed, recorded]);
  });

  it("refuses a retry whose failed worktree lost its Git file, and never takes the repository around it for the attempt", () => {
    const mainTree = repository();
    const failed = prepared(preparing(mainTree));
    rmSync(join(failed, ".git"));

    expect(prepareAttempt(preparing(mainTree, { worktree: harnessWorktree(mainTree, "two"), attempt: SECOND, retries: FIRST.authorityDigest })))
      .toMatchObject({ ok: false, error: { kind: "not-a-worktree", path: failed } });
  });

  it("refuses a retry whose failed worktree lost its Git file inside another worktree, and never reads that one", () => {
    const mainTree = repository();
    const around = harnessWorktree(mainTree, "users");
    const failed = join(around, "nested");
    git(mainTree, ["worktree", "add", "--quiet", "--detach", failed]);
    prepared(preparing(mainTree, { worktree: failed }));
    rmSync(join(failed, ".git"));

    expect(prepareAttempt(preparing(mainTree, { worktree: harnessWorktree(mainTree, "two"), attempt: SECOND, retries: FIRST.authorityDigest })))
      .toEqual({ ok: false, error: { kind: "not-a-worktree", path: failed, detail: `Git takes it for ${around}` } });
  });

  it("carries over a file the failed attempt's own ignore rules hide", () => {
    const mainTree = repository({ "pkg/a.ts": "a v1\n" });
    write(mainTree, "pkg/notes", "untracked\n");
    write(prepared(preparing(mainTree, { declared: ["pkg"] })), "pkg/.gitignore", "notes\n");

    const codeRoot = prepared(preparing(mainTree, {
      worktree: harnessWorktree(mainTree, "two"), declared: ["pkg"], attempt: SECOND, retries: FIRST.authorityDigest,
    }));
    expect(read(codeRoot, "pkg/notes")).toBe("untracked\n");
    expect(installAttempt({ mainTree, codeRoot, declared: ["pkg"], attempt: SECOND })).toEqual({ ok: true, value: { kind: "install", paths: ["pkg/.gitignore"] } });
    expect(read(mainTree, "pkg/notes")).toBe("untracked\n");
  });

  it("starts a retry from the main tree when the failed attempt changed none of its files", () => {
    const mainTree = repository();
    write(prepared(preparing(mainTree)), "src/b.ts", "not one of its files\n");
    write(mainTree, "src/a.ts", "a person's edit since\n");
    const retry = prepared(preparing(mainTree, { worktree: harnessWorktree(mainTree, "two"), attempt: SECOND, retries: FIRST.authorityDigest }));
    expect(read(retry, "src/a.ts")).toBe("a person's edit since\n");
    write(retry, "src/a.ts", "on top of it\n");
    expect(installAttempt({ mainTree, codeRoot: retry, declared: ["src/a.ts"], attempt: SECOND })).toMatchObject({ ok: true, value: { kind: "install" } });
    expect(read(mainTree, "src/a.ts")).toBe("on top of it\n");
  });

  it("answers for a prepared retry without its failed attempt, which may be swept by then", () => {
    const mainTree = repository();
    prepared(preparing(mainTree));
    const retry = preparing(mainTree, { worktree: harnessWorktree(mainTree, "two"), attempt: SECOND, retries: FIRST.authorityDigest });
    const codeRoot = prepared(retry);
    expect(sweepAttempts(mainTree, FIRST.graph, new Set([SECOND.authorityDigest]))).toEqual([]);

    expect(prepared(retry)).toBe(codeRoot);
  });
});

describe("sweepAttempts", () => {
  it("clears every attempt that is not live, and touches neither the live one, other worktrees nor the dependencies", () => {
    const mainTree = repository();
    write(mainTree, "node_modules/ext/index.js", "ext\n");
    const live = prepared(preparing(mainTree));
    const over = prepared(preparing(mainTree, { worktree: harnessWorktree(mainTree, "two"), attempt: SECOND }));
    const users = harnessWorktree(mainTree, "users");

    expect(sweepAttempts(mainTree, FIRST.graph, new Set([FIRST.authorityDigest]))).toEqual([]);
    expect([existsSync(live), existsSync(over), existsSync(users)]).toEqual([true, false, true]);
    expect(bases(mainTree)).toBe(`${baseRef(FIRST)}\n`);
    expect(read(mainTree, "node_modules/ext/index.js")).toBe("ext\n");
  });

  it("keeps the lock and base of a worktree it cannot remove, clears the others, and finds it the next time", () => {
    const mainTree = repository();
    const stuck = prepared(preparing(mainTree));
    const over = prepared(preparing(mainTree, { worktree: harnessWorktree(mainTree, "two"), attempt: SECOND }));
    write(stuck, "pinned/file.txt", "cannot be unlinked from a read-only directory\n");
    chmodSync(join(stuck, "pinned"), 0o500);
    try {
      const problems = sweepAttempts(mainTree, FIRST.graph, new Set());
      expect(existsSync(over)).toBe(false);
      // Root ignores directory permissions.
      if (process.getuid?.() !== 0) {
        expect(problems).toEqual([expect.stringContaining(`removing ${stuck} failed`)]);
        expect(worktrees(mainTree)).toContain(`locked loom attempt ${FIRST.graph}/${FIRST.authorityDigest}`);
        expect(bases(mainTree)).toBe(`${baseRef(FIRST)}\n`);
      }
    } finally {
      if (existsSync(stuck)) chmodSync(join(stuck, "pinned"), 0o700);
    }
    expect(sweepAttempts(mainTree, FIRST.graph, new Set())).toEqual([]);
    expect([existsSync(stuck), bases(mainTree)]).toEqual([false, ""]);
  });

  it("clears a worktree Loom made for an agent whose maker has exited, and keeps one still being made", () => {
    const mainTree = repository();
    const being = makeAgentWorktree(mainTree, ".pi", "being-made");
    const left = makeAgentWorktree(mainTree, ".pi", "left");
    if (!being.ok || !left.ok) throw new Error("no worktree");
    const exited = spawnSync("true").pid;
    git(mainTree, ["worktree", "unlock", left.value]);
    git(mainTree, ["worktree", "lock", "--reason", makerLabel({ pid: exited, start: { kind: "unrecorded", why: "platform" } }), left.value]);
    expect(sweepAttempts(mainTree, FIRST.graph, new Set())).toEqual([]);
    expect([existsSync(being.value), existsSync(left.value)]).toEqual([true, false]);
  });

  it.each([[true, "locks"], [false, "clears"]])("finds a worktree whose claim was cut short once its maker's lock was gone (retried: %s), and %s it", async (retried) => {
    const mainTree = repository();
    const made = makeAgentWorktree(mainTree, ".pi", "one");
    if (!made.ok) throw new Error(made.error);
    const bin = canonicalTempDir("loom-attempt-git-");
    roots.push(bin);
    await withGitShim(bin, { command: ["-C", mainTree, ...NO_HOOKS, "worktree", "lock"], script: "exit 1" }, () =>
      expect(prepareAttempt(preparing(mainTree, { worktree: made.value }))).toMatchObject({ ok: false, error: { kind: "copy-failed" } }));
    expect(worktrees(mainTree)).not.toContain("locked");
    expect(bases(mainTree)).toBe("");
    // The attempt's next hook finishes the claim; without one, the sweep clears it.
    const again = preparing(mainTree, { worktree: made.value });
    if (retried) {
      // What was written there since is somebody's, and is not discarded.
      write(made.value, "src/mine.ts", "someone's\n");
      expect(prepareAttempt(again)).toMatchObject({ ok: false, error: { kind: "worktree-in-use" } });
      rmSync(join(made.value, "src/mine.ts"));
      const ignore = join(mainTree, ".pi/worktrees/.gitignore");
      rmSync(ignore);
      prepared(again);
      expect(existsSync(ignore)).toBe(true);
      expect(worktrees(mainTree)).toContain(`locked loom attempt ${FIRST.graph}/${FIRST.authorityDigest}`);
    }
    expect(sweepAttempts(mainTree, FIRST.graph, new Set())).toEqual([]);
    expect(existsSync(made.value)).toBe(false);
  });

  it("keeps a branch Claude Code made that holds a commit the main tree lacks, and says so once", () => {
    const mainTree = repository();
    const path = join(mainTree, ".claude", "worktrees", "agent-one");
    git(mainTree, ["worktree", "add", "--quiet", "-b", "worktree-agent-one", path]);
    write(path, "src/a.ts", "committed there\n");
    git(path, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--quiet", "--all", "-m", "work"]);
    prepared(preparing(mainTree, { worktree: path }));
    expect(sweepAttempts(mainTree, FIRST.graph, new Set())).toEqual([expect.stringContaining("branch worktree-agent-one was kept")]);
    expect(gitResult(mainTree, ["branch", "--list", "worktree-*"]).stdout).toContain("worktree-agent-one");
    expect(sweepAttempts(mainTree, FIRST.graph, new Set())).toEqual([]);
  });

  it("keeps a branch of that name beside a worktree that is not the harness's", () => {
    const mainTree = repository();
    const outside = canonicalTempDir("loom-attempt-outside-");
    roots.push(outside);
    const path = join(outside, "agent-one");
    git(mainTree, ["worktree", "add", "--quiet", "-b", "worktree-agent-one", path]);
    prepared(preparing(mainTree, { worktree: path }));
    expect(sweepAttempts(mainTree, FIRST.graph, new Set())).toEqual([]);
    expect([existsSync(path), gitResult(mainTree, ["branch", "--list", "worktree-*"]).stdout.trim()]).toEqual([false, "worktree-agent-one"]);
  });

  it("leaves another graph's attempts in the same repository alone", () => {
    const mainTree = repository();
    const theirs = attemptNamed("a", "/another/active_task_graph.json");
    const kept = prepared(preparing(mainTree, { attempt: theirs }));

    expect(sweepAttempts(mainTree, FIRST.graph, new Set())).toEqual([]);
    expect([existsSync(kept), bases(mainTree)]).toEqual([true, `${baseRef(theirs)}\n`]);
    expect(sweepAttempts(mainTree, theirs.graph, new Set())).toEqual([]);
    expect([existsSync(kept), bases(mainTree)]).toEqual([false, ""]);
  });

  it("reports a worktree Git still lists after its directory was removed, and keeps its base", () => {
    const mainTree = repository();
    prepared(preparing(mainTree));
    const record = join(mainTree, ".git", "worktrees", "one");
    chmodSync(record, 0o500);
    try {
      const problems = sweepAttempts(mainTree, FIRST.graph, new Set());
      // Root ignores directory permissions.
      if (process.getuid?.() !== 0) {
        expect(problems).toEqual([expect.stringContaining("git worktree")]);
        expect(bases(mainTree)).toBe(`${baseRef(FIRST)}\n`);
      }
    } finally {
      chmodSync(record, 0o700);
    }
    expect(sweepAttempts(mainTree, FIRST.graph, new Set())).toEqual([]);
    expect(bases(mainTree)).toBe("");
  });

  it("reports bases Git cannot list, and clears nothing", () => {
    const mainTree = repository();
    const kept = prepared(preparing(mainTree));
    write(mainTree, ".git/packed-refs", "not a list of refs\n");

    expect(sweepAttempts(mainTree, FIRST.graph, new Set())).toEqual([expect.stringContaining("for-each-ref")]);
    expect(existsSync(kept)).toBe(true);
  });

  it("clears a worktree whose directory is gone, and a base without a worktree", () => {
    const mainTree = repository();
    const root = prepared(preparing(mainTree));
    mkdirSync(join(mainTree, "aside"));
    renameSync(root, join(mainTree, "aside", "moved"));
    git(mainTree, ["update-ref", baseRef(SECOND), "HEAD^{tree}"]);

    expect(sweepAttempts(mainTree, FIRST.graph, new Set())).toEqual([]);
    expect(worktrees(mainTree)).not.toContain("locked");
    expect(bases(mainTree)).toBe("");
  });
});
