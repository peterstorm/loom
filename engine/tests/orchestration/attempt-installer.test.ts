/**
 * Installing an attempt from a real linked worktree (ADR-0167): the main tree
 * gets the declared files and nothing else, a conflict writes nothing, and a
 * second call finishes what a crash left.
 */
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { forgetAttemptBase, recordAttemptBase, type AttemptInTrees } from "../../src/orchestration/attempt-base";
import { installAttempt } from "../../src/orchestration/attempt-installer";
import { attemptNamed, isolatedRootAt } from "../fixtures/attempt-code-root";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";
import { git, gitResult, write } from "../fixtures/git-repository";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const DECLARED = ["src/edited.ts", "src/gone.ts", "src/new.ts", "run.sh", "pkg"];

const recordBase = ({ codeRoot, declared, attempt: name }: AttemptInTrees) => recordAttemptBase(codeRoot, declared, name);

/** A repository, and a linked worktree of it whose declared files are recorded as the attempt's base. */
function attempt(): AttemptInTrees {
  const mainTree = canonicalTempDir("loom-install-main-");
  const parent = canonicalTempDir("loom-install-attempt-");
  roots.push(mainTree, parent);
  git(mainTree, ["init", "--quiet"]);
  git(mainTree, ["config", "user.email", "loom@example.test"]);
  git(mainTree, ["config", "user.name", "Loom Test"]);
  for (const path of ["src/edited.ts", "src/gone.ts", "src/other.ts", "run.sh", "pkg/a.ts"]) write(mainTree, path, `${path} v1\n`);
  git(mainTree, ["add", "--all"]);
  git(mainTree, ["commit", "--quiet", "-m", "seed"]);
  git(mainTree, ["worktree", "add", "--quiet", "--detach", join(parent, "tree")]);
  const installation = { mainTree, codeRoot: isolatedRootAt(join(parent, "tree")), declared: DECLARED, attempt: attemptNamed("a") };
  expect(recordBase(installation)).toEqual({ ok: true, value: null });
  return installation;
}

/** The attempt's work: an edit, a deletion, a new file, the executable bit, a directory's leaf, and an undeclared edit. */
function work({ codeRoot }: AttemptInTrees): void {
  write(codeRoot, "src/edited.ts", "edited v2\n");
  rmSync(join(codeRoot, "src/gone.ts"));
  write(codeRoot, "src/new.ts", "new\n");
  chmodSync(join(codeRoot, "run.sh"), 0o755);
  write(codeRoot, "pkg/deep/b.ts", "b\n");
  write(codeRoot, "src/other.ts", "undeclared\n");
}

const CHANGED = ["pkg/deep/b.ts", "run.sh", "src/edited.ts", "src/gone.ts", "src/new.ts"];
const read = (root: string, path: string): string => readFileSync(join(root, path), "utf-8");
const status = (root: string): string => gitResult(root, ["status", "--porcelain", "--untracked-files=all"]).stdout;

function expectInstalled({ mainTree }: AttemptInTrees): void {
  expect(read(mainTree, "src/edited.ts")).toBe("edited v2\n");
  expect(existsSync(join(mainTree, "src/gone.ts"))).toBe(false);
  expect(read(mainTree, "src/new.ts")).toBe("new\n");
  expect(statSync(join(mainTree, "run.sh")).mode & 0o111).not.toBe(0);
  expect(read(mainTree, "pkg/deep/b.ts")).toBe("b\n");
  expect(read(mainTree, "pkg/a.ts")).toBe("pkg/a.ts v1\n");
}

describe("installAttempt", () => {
  it("installs the declared files, leaves an undeclared edit in the worktree, and has nothing to do the second time", () => {
    const installation = attempt();
    work(installation);

    expect(installAttempt(installation)).toEqual({ ok: true, value: { kind: "install", paths: CHANGED } });
    expectInstalled(installation);
    expect(read(installation.mainTree, "src/other.ts")).toBe("src/other.ts v1\n");
    expect(installAttempt(installation)).toEqual({ ok: true, value: { kind: "install", paths: [] } });
    expect(readdirSync(join(installation.mainTree, ".git")).filter((name) => name.startsWith("loom-staged-"))).toEqual([]);
  });

  it("writes nothing when someone else changed one declared path, and names it", () => {
    const installation = attempt();
    work(installation);
    write(installation.mainTree, "src/edited.ts", "someone else\n");
    const before = status(installation.mainTree);

    expect(installAttempt(installation)).toEqual({ ok: true, value: { kind: "conflict", paths: ["src/edited.ts"] } });
    expect(status(installation.mainTree)).toBe(before);
    expect(read(installation.mainTree, "src/edited.ts")).toBe("someone else\n");
  });

  it("finishes an installation that stopped part-way", () => {
    const installation = attempt();
    work(installation);
    write(installation.mainTree, "src/edited.ts", "edited v2\n");
    rmSync(join(installation.mainTree, "src/gone.ts"));

    expect(installAttempt(installation)).toEqual({ ok: true, value: { kind: "install", paths: ["pkg/deep/b.ts", "run.sh", "src/new.ts"] } });
    expectInstalled(installation);
  });

  it("installs beside the main tree's uncommitted work when the base holds it", () => {
    const installation = attempt();
    for (const root of [installation.mainTree, installation.codeRoot]) write(root, "src/edited.ts", "an earlier Wave's\n");
    expect(recordBase(installation).ok).toBe(true);
    write(installation.codeRoot, "src/edited.ts", "on top of it\n");

    expect(installAttempt(installation)).toEqual({ ok: true, value: { kind: "install", paths: ["src/edited.ts"] } });
    expect(read(installation.mainTree, "src/edited.ts")).toBe("on top of it\n");
  });

  it("installs a declared directory written with a trailing slash", () => {
    const installation = { ...attempt(), declared: ["pkg/"] };
    write(installation.codeRoot, "pkg/a.ts", "a v2\n");

    expect(installAttempt(installation)).toEqual({ ok: true, value: { kind: "install", paths: ["pkg/a.ts"] } });
    expect(read(installation.mainTree, "pkg/a.ts")).toBe("a v2\n");
  });

  it("replaces a file by a link without writing through it", () => {
    const installation = attempt();
    rmSync(join(installation.codeRoot, "src/edited.ts"));
    symlinkSync("other.ts", join(installation.codeRoot, "src/edited.ts"));

    expect(installAttempt(installation).ok).toBe(true);
    expect(lstatSync(join(installation.mainTree, "src/edited.ts")).isSymbolicLink()).toBe(true);
    expect(read(installation.mainTree, "src/other.ts")).toBe("src/other.ts v1\n");
  });

  it("replaces a link by a file, leaving what the link names alone", () => {
    const installation = attempt();
    for (const root of [installation.mainTree, installation.codeRoot]) symlinkSync("other.ts", join(root, "src/new.ts"));
    expect(recordBase(installation).ok).toBe(true);
    rmSync(join(installation.codeRoot, "src/new.ts"));
    write(installation.codeRoot, "src/new.ts", "a file now\n");

    expect(installAttempt(installation)).toEqual({ ok: true, value: { kind: "install", paths: ["src/new.ts"] } });
    expect(lstatSync(join(installation.mainTree, "src/new.ts")).isFile()).toBe(true);
    expect(read(installation.mainTree, "src/other.ts")).toBe("src/other.ts v1\n");
  });

  it("refuses a main tree whose declared path leaves the repository, and writes nothing there", () => {
    const installation = attempt();
    work(installation);
    const outside = canonicalTempDir("loom-install-outside-");
    roots.push(outside);
    rmSync(join(installation.mainTree, "src"), { recursive: true });
    symlinkSync(outside, join(installation.mainTree, "src"), "dir");

    expect(installAttempt(installation)).toMatchObject({ ok: false, error: { kind: "scope-path-failed", path: "src/edited.ts" } });
    expect(readdirSync(outside)).toEqual([]);
  });

  it("refuses an attempt whose base is not recorded, and writes nothing", () => {
    const installation = attempt();
    work(installation);
    expect(forgetAttemptBase(installation.mainTree, installation.attempt)).toEqual({ ok: true, value: null });

    expect(installAttempt(installation)).toMatchObject({ ok: false, error: { kind: "no-base" } });
    expect(status(installation.mainTree)).toBe("");
  });

  it("replaces a directory by a file, and the emptied directories below it", () => {
    const installation = attempt();
    write(installation.mainTree, "pkg/deep/b.ts", "b\n");
    write(installation.codeRoot, "pkg/deep/b.ts", "b\n");
    expect(recordBase(installation).ok).toBe(true);
    mkdirSync(join(installation.mainTree, "pkg/deep/empty/er"), { recursive: true });
    rmSync(join(installation.codeRoot, "pkg/deep"), { recursive: true });
    write(installation.codeRoot, "pkg/deep", "a file now\n");

    expect(installAttempt(installation)).toEqual({ ok: true, value: { kind: "install", paths: ["pkg/deep", "pkg/deep/b.ts"] } });
    expect(read(installation.mainTree, "pkg/deep")).toBe("a file now\n");
  });

  it("replaces a file by a directory of the same name", () => {
    const installation = attempt();
    rmSync(join(installation.codeRoot, "src/gone.ts"));
    const declared = ["src"];
    git(installation.mainTree, ["rm", "--quiet", "--cached", "src/gone.ts"]);
    git(installation.codeRoot, ["rm", "--quiet", "--cached", "src/gone.ts"]);
    write(installation.codeRoot, "src/gone.ts", "src/gone.ts v1\n");
    expect(recordBase({ ...installation, declared }).ok).toBe(true);
    rmSync(join(installation.codeRoot, "src/gone.ts"));
    write(installation.codeRoot, "src/gone.ts/x.ts", "x\n");

    expect(installAttempt({ ...installation, declared })).toEqual({ ok: true, value: { kind: "install", paths: ["src/gone.ts", "src/gone.ts/x.ts"] } });
    expect(read(installation.mainTree, "src/gone.ts/x.ts")).toBe("x\n");
  });

  it("names an ignored file that writing would have deleted, and leaves everything as it was", () => {
    const below = attempt();
    write(below.mainTree, ".git/info/exclude", "secret*\n");
    write(below.mainTree, "pkg/deep/b.ts", "b\n");
    write(below.codeRoot, "pkg/deep/b.ts", "b\n");
    expect(recordBase(below).ok).toBe(true);
    write(below.mainTree, "pkg/deep/sub/secret.txt", "only copy\n");
    rmSync(join(below.codeRoot, "pkg/deep"), { recursive: true });
    write(below.codeRoot, "pkg/deep", "a file now\n");
    expect(installAttempt(below)).toEqual({ ok: true, value: { kind: "conflict", paths: ["pkg/deep/sub/secret.txt"] } });
    expect([read(below.mainTree, "pkg/deep/sub/secret.txt"), read(below.mainTree, "pkg/deep/b.ts")]).toEqual(["only copy\n", "b\n"]);

    const above = attempt();
    write(above.mainTree, "pkg/secret", "only copy\n");
    write(above.mainTree, ".git/info/exclude", "/pkg/secret\n!/pkg/secret/\n");
    write(above.codeRoot, "pkg/secret/c.ts", "c\n");
    expect(installAttempt(above)).toEqual({ ok: true, value: { kind: "conflict", paths: ["pkg/secret"] } });
    expect(read(above.mainTree, "pkg/secret")).toBe("only copy\n");
  });

  it("sees a file that only the other tree's ignore rules hide", () => {
    const hiddenInMain = attempt();
    write(hiddenInMain.mainTree, "pkg/.gitignore", "notes\n");
    write(hiddenInMain.codeRoot, "pkg/.gitignore", "notes\n");
    expect(recordBase(hiddenInMain).ok).toBe(true);
    write(hiddenInMain.mainTree, "pkg/notes", "someone's\n");
    write(hiddenInMain.codeRoot, "pkg/.gitignore", "\n");
    write(hiddenInMain.codeRoot, "pkg/notes", "the attempt's\n");
    expect(installAttempt(hiddenInMain)).toEqual({ ok: true, value: { kind: "conflict", paths: ["pkg/notes"] } });
    expect(read(hiddenInMain.mainTree, "pkg/notes")).toBe("someone's\n");

    const hiddenInAttempt = attempt();
    for (const root of [hiddenInAttempt.mainTree, hiddenInAttempt.codeRoot]) write(root, "pkg/notes", "untracked\n");
    expect(recordBase(hiddenInAttempt).ok).toBe(true);
    write(hiddenInAttempt.codeRoot, "pkg/.gitignore", "notes\n");
    expect(installAttempt(hiddenInAttempt)).toEqual({ ok: true, value: { kind: "install", paths: ["pkg/.gitignore"] } });
    expect(read(hiddenInAttempt.mainTree, "pkg/notes")).toBe("untracked\n");
  });

  it("refuses a repository the attempt made in a declared directory, and a declared directory Git ignores", () => {
    const nested = attempt();
    write(nested.codeRoot, "pkg/vendored/c.ts", "c\n");
    git(join(nested.codeRoot, "pkg/vendored"), ["init", "--quiet"]);
    expect(installAttempt(nested)).toMatchObject({ ok: false, error: { kind: "scope-path-failed", path: "pkg", detail: expect.stringContaining("pkg/vendored") } });

    const ignored = { ...attempt(), declared: ["out/"] };
    write(ignored.mainTree, ".git/info/exclude", "out/\n");
    expect(recordBase(ignored).ok).toBe(true);
    write(ignored.codeRoot, "out/built.js", "built\n");
    expect(installAttempt(ignored)).toEqual({ ok: false, error: { kind: "ignored-directory", path: "out" } });
  });

  it("keeps the main tree's own permissions on a file it replaces", () => {
    const installation = attempt();
    chmodSync(join(installation.mainTree, "src/edited.ts"), 0o600);
    write(installation.codeRoot, "src/edited.ts", "edited v2\n");

    expect(installAttempt(installation).ok).toBe(true);
    expect(read(installation.mainTree, "src/edited.ts")).toBe("edited v2\n");
    expect(statSync(join(installation.mainTree, "src/edited.ts")).mode & 0o777).toBe(0o600);
  });

  it("reports a directory in the way that it cannot look into", () => {
    const installation = attempt();
    const closed = join(installation.mainTree, "pkg/deep");
    mkdirSync(closed);
    write(installation.codeRoot, "pkg/deep", "a file now\n");
    chmodSync(closed, 0o000);
    try {
      const installed = installAttempt(installation);
      // Root ignores directory permissions.
      if (process.getuid?.() !== 0) expect(installed).toMatchObject({ ok: false, error: { kind: "scope-path-failed", path: "pkg/deep" } });
    } finally {
      chmodSync(closed, 0o755);
    }
  });

  it("reports a declared file it cannot read, when it records the base and when it installs", () => {
    const installation = attempt();
    const unreadable = join(installation.codeRoot, "src/edited.ts");
    chmodSync(unreadable, 0o000);
    // Root ignores file permissions.
    if (process.getuid?.() === 0) return;
    const failure = { ok: false, error: { kind: "scope-path-failed", path: "src/edited.ts" } };
    expect(recordBase(installation)).toMatchObject(failure);
    expect(installAttempt(installation)).toMatchObject(failure);
  });

  it("records no base when Git cannot say what it ignores, or for a path outside the worktree", () => {
    const outside = { ...attempt(), declared: ["../elsewhere"] };
    expect(recordBase(outside)).toMatchObject({ ok: false, error: { kind: "scope-path-failed", path: "../elsewhere", detail: expect.stringContaining("declared path") } });
    const broken = { ...attempt(), declared: ["pkg"] };
    write(broken.codeRoot, ".git", "gitdir: /nowhere\n");
    expect(recordBase(broken)).toMatchObject({ ok: false, error: { kind: "git-failed", command: "check-ignore" } });
  });

  it("reports an unwritable path as that path's failure", () => {
    const installation = attempt();
    write(installation.codeRoot, "src/new.ts", "new\n");
    chmodSync(join(installation.mainTree, "src"), 0o555);
    try {
      const installed = installAttempt(installation);
      // Root ignores directory permissions.
      if (process.getuid?.() !== 0) expect(installed).toMatchObject({ ok: false, error: { kind: "scope-path-failed", path: "src/new.ts" } });
    } finally {
      chmodSync(join(installation.mainTree, "src"), 0o755);
    }
    expect(installAttempt(installation).ok).toBe(true);
    expect(read(installation.mainTree, "src/new.ts")).toBe("new\n");
  });
});
