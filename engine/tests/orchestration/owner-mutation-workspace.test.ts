/**
 * The owner-mutation workspace (AD-8; FR-015, FR-016, AS-016, AS-017) over a
 * real Git fixture repository: a detached worktree outside the repository,
 * overlaid with every path the reviewed workspace changed, deleted or added,
 * sharing `node_modules` package by package, and removed in `finally` whatever the
 * run did. The real workspace's bytes never change.
 */

import { execFileSync } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CALL_END } from "../../src/orchestration/call-end";
import { obeyed } from "../fixtures/ended-call";
import { parseReviewPath, type ReviewPath } from "../../src/core/review-packet";
import { withMutationWorkspace, type MutationWorkspaceSpec } from "../../src/orchestration/owner-mutation-workspace";
import {
  buildOwnerVerificationRepo as build,
  canonicalRoot,
  cleanupOwnerVerificationRepos,
  OWNER_FIXTURE,
  type OwnerVerificationRepo,
} from "../fixtures/owner-verification-repo";

afterEach(cleanupOwnerVerificationRepos);

const TIMEOUT_MS = 30_000;

/** A repository-relative fixture path, parsed as the spec requires. */
function pathOf(raw: string): ReviewPath {
  const parsed = parseReviewPath(raw);
  if (!parsed.ok) throw new Error(`not a repository-relative path: ${raw}`);
  return parsed.value;
}

function specOf(repo: OwnerVerificationRepo): MutationWorkspaceSpec {
  return {
    repositoryRoot: canonicalRoot(repo.root),
    ownerPath: pathOf(OWNER_FIXTURE.owner),
    reportPaths: [pathOf(OWNER_FIXTURE.report)],
    runnerCwd: ".",
  };
}

const read = (root: string, path: string): string => readFileSync(join(root, ...path.split("/")), "utf8");

describe("withMutationWorkspace", () => {
  it("AS-016: opens a detached worktree outside the repository carrying the uncommitted Wave bytes, and removes it afterwards", async () => {
    const repo = build();
    writeFileSync(join(repo.root, "notes.txt"), "untracked and not ignored\n");
    const before = repo.workspaceBytes();
    const seen = await withMutationWorkspace(specOf(repo), async (workspace) => {
      expect(workspace.root.startsWith(`${repo.root}/`)).toBe(false);
      expect(workspace.root).not.toBe(repo.root);
      expect(read(workspace.root, OWNER_FIXTURE.owner)).toBe(read(repo.root, OWNER_FIXTURE.owner));
      expect(read(workspace.root, "notes.txt")).toBe("untracked and not ignored\n");
      expect(execFileSync("git", ["-C", workspace.root, "rev-parse", "--abbrev-ref", "HEAD"], { encoding: "utf8" }).trim()).toBe("HEAD");
      expect(repo.worktrees()).toContain(workspace.root);
      return workspace.root;
    });
    expect(seen.ok).toBe(true);
    if (!seen.ok) return;
    expect(existsSync(seen.value)).toBe(false);
    expect(repo.worktrees()).toEqual([repo.root]);
    expect(repo.workspaceBytes()).toEqual(before);
  }, TIMEOUT_MS);

  it("AS-016: a path the reviewed workspace deleted is deleted in the worktree too", async () => {
    const repo = build();
    rmSync(join(repo.root, OWNER_FIXTURE.unrelated));
    const result = await withMutationWorkspace(specOf(repo), async (workspace) =>
      existsSync(join(workspace.root, OWNER_FIXTURE.unrelated)));
    expect(result).toEqual({ ok: true, value: false });
  }, TIMEOUT_MS);

  it("AS-016: an untracked symlink is overlaid as the same link, an untracked nested directory with all its files, and a directory entry (an embedded repository) whole", async () => {
    const repo = build();
    // Git names an embedded repository by one trailing-slash directory entry, even under --untracked-files=all.
    const embedded = join(repo.root, "vendor", "embedded");
    mkdirSync(embedded, { recursive: true });
    execFileSync("git", ["-C", embedded, "init", "-q"]);
    writeFileSync(join(embedded, "lib.ts"), "export const lib = 3;\n");
    symlinkSync("lib.ts", join(embedded, "lib-link.ts"));
    expect(execFileSync("git", ["-C", repo.root, "status", "--porcelain", "--untracked-files=all"], { encoding: "utf8" })).toContain("?? vendor/embedded/\n");
    symlinkSync("rules/owner.ts", join(repo.root, "src", "owner-link.ts"));
    mkdirSync(join(repo.root, "src", "generated", "deep"), { recursive: true });
    writeFileSync(join(repo.root, "src", "generated", "top.ts"), "export const top = 1;\n");
    writeFileSync(join(repo.root, "src", "generated", "deep", "leaf.ts"), "export const leaf = 2;\n");
    const before = repo.workspaceBytes();
    const result = await withMutationWorkspace(specOf(repo), async (workspace) => {
      const link = join(workspace.root, "src", "owner-link.ts");
      return {
        linkIsLink: lstatSync(link).isSymbolicLink(),
        linkTarget: readlinkSync(link),
        top: read(workspace.root, "src/generated/top.ts"),
        leaf: read(workspace.root, "src/generated/deep/leaf.ts"),
        deepIsDirectory: lstatSync(join(workspace.root, "src", "generated", "deep")).isDirectory(),
        embeddedLib: read(workspace.root, "vendor/embedded/lib.ts"),
        embeddedLinkTarget: readlinkSync(join(workspace.root, "vendor", "embedded", "lib-link.ts")),
      };
    });
    expect(result).toEqual({
      ok: true,
      value: {
        linkIsLink: true,
        linkTarget: "rules/owner.ts",
        top: "export const top = 1;\n",
        leaf: "export const leaf = 2;\n",
        deepIsDirectory: true,
        embeddedLib: "export const lib = 3;\n",
        embeddedLinkTarget: "lib.ts",
      },
    });
    expect(repo.worktrees()).toEqual([repo.root]);
    expect(repo.workspaceBytes()).toEqual(before);
  }, TIMEOUT_MS);

  it("shares the repository root's and the runner cwd's node_modules by symlink, package by package and never by copy", async () => {
    const repo = build();
    appendFileSync(join(repo.root, ".git", "info", "exclude"), "node_modules/\n");
    mkdirSync(join(repo.root, "node_modules", "pkg"), { recursive: true });
    writeFileSync(join(repo.root, "node_modules", "pkg", "index.js"), "export {};\n");
    mkdirSync(join(repo.root, "tests", "node_modules", "tool"), { recursive: true });
    const result = await withMutationWorkspace({ ...specOf(repo), runnerCwd: pathOf("tests") }, async (workspace) => {
      return {
        rootTarget: readlinkSync(join(workspace.root, "node_modules", "pkg")),
        cwdTarget: readlinkSync(join(workspace.root, "tests", "node_modules", "tool")),
        // An ignore rule for the directory does not match a link, which Git would list.
        status: execFileSync("git", ["-C", workspace.root, "status", "--porcelain"], { encoding: "utf8" }).includes("node_modules"),
      };
    });
    expect(result).toEqual({
      ok: true,
      value: {
        rootTarget: join(repo.root, "node_modules", "pkg"),
        cwdTarget: join(repo.root, "tests", "node_modules", "tool"),
        status: false,
      },
    });
    expect(existsSync(join(repo.root, "node_modules", "pkg", "index.js"))).toBe(true);
  }, TIMEOUT_MS);

  it("leaves out the repository's other worktrees that lie inside it, which Git lists as untracked directories", async () => {
    const repo = build();
    const sibling = join(repo.root, ".agents", "sibling");
    execFileSync("git", ["-C", repo.root, "worktree", "add", "-q", "--detach", sibling]);
    writeFileSync(join(repo.root, ".agents", "note.txt"), "the main tree's own\n");
    const result = await withMutationWorkspace(specOf(repo), async (workspace) => ({
      sibling: existsSync(join(workspace.root, ".agents", "sibling")),
      note: read(workspace.root, ".agents/note.txt"),
    }));
    expect(result).toEqual({ ok: true, value: { sibling: false, note: "the main tree's own\n" } });
    expect(repo.worktrees()).toEqual([repo.root, sibling]);
  }, TIMEOUT_MS);

  it("carries the uncommitted work of a repository root that is itself a worktree inside another one", async () => {
    const repo = build();
    const nested = join(repo.root, ".claude", "worktrees", "nested");
    execFileSync("git", ["-C", repo.root, "worktree", "add", "-q", "--detach", nested]);
    writeFileSync(join(nested, OWNER_FIXTURE.owner), "uncommitted in the nested worktree\n");
    writeFileSync(join(nested, "notes.txt"), "untracked\n");
    const result = await withMutationWorkspace({ ...specOf(repo), repositoryRoot: canonicalRoot(nested) }, async (workspace) =>
      [read(workspace.root, OWNER_FIXTURE.owner), read(workspace.root, "notes.txt")]);
    expect(result).toEqual({ ok: true, value: ["uncommitted in the nested worktree\n", "untracked\n"] });
  }, TIMEOUT_MS);

  it("links a package of the repository itself to the copy's own source, and every other package to the real one", async () => {
    const repo = build();
    appendFileSync(join(repo.root, ".git", "info", "exclude"), "node_modules/\n");
    for (const pkg of ["plain", "scoped"]) {
      mkdirSync(join(repo.root, "packages", pkg), { recursive: true });
      writeFileSync(join(repo.root, "packages", pkg, "index.js"), `${pkg}\n`);
    }
    const modules = join(repo.root, "node_modules");
    mkdirSync(join(modules, "@own"), { recursive: true });
    mkdirSync(join(modules, "external"));
    mkdirSync(join(modules, ".store", "stored"), { recursive: true });
    symlinkSync("../packages/plain", join(modules, "plain"));
    symlinkSync("../../packages/scoped", join(modules, "@own", "scoped"));
    symlinkSync(".store/stored", join(modules, "stored"));
    symlinkSync("missing", join(modules, "dangling"));
    symlinkSync("..", join(modules, "self"));
    const result = await withMutationWorkspace(specOf(repo), async ({ root }) => {
      writeFileSync(join(root, "packages", "plain", "index.js"), "changed in the copy\n");
      return {
        plain: read(root, "node_modules/plain/index.js"),
        targets: ["@own/scoped", "self", "external", "stored", "dangling"].map((name) => readlinkSync(join(root, "node_modules", name)).replace(root, "COPY")),
      };
    });
    expect(result).toEqual({
      ok: true,
      value: {
        plain: "changed in the copy\n",
        targets: ["COPY/packages/scoped", "COPY", join(modules, "external"), join(modules, "stored"), join(modules, "dangling")],
      },
    });
    expect(read(repo.root, "packages/plain/index.js")).toBe("plain\n");
    expect(readlinkSync(join(modules, "plain"))).toBe("../packages/plain");
    expect(existsSync(join(modules, "external"))).toBe(true);
    expect(repo.worktrees()).toEqual([repo.root]);
  }, TIMEOUT_MS);

  it("shares each workspace package's own ignored node_modules too, so a test under the package resolves its dependencies (issue #265)", async () => {
    const repo = build();
    appendFileSync(join(repo.root, ".git", "info", "exclude"), "node_modules/\ndist/\n");
    mkdirSync(join(repo.root, "node_modules", "shared"), { recursive: true });
    for (const pkg of ["host", "framework"]) {
      mkdirSync(join(repo.root, "packages", pkg, "node_modules", `${pkg}-dep`), { recursive: true });
      writeFileSync(join(repo.root, "packages", pkg, "node_modules", `${pkg}-dep`, "index.js"), "export {};\n");
    }
    mkdirSync(join(repo.root, "packages", "host", "node_modules", "nested", "node_modules"), { recursive: true });
    mkdirSync(join(repo.root, "dist", "node_modules"), { recursive: true });
    const linked = ["node_modules/shared", "packages/host/node_modules/host-dep", "packages/framework/node_modules/framework-dep"] as const;
    let opened = "";
    const result = await withMutationWorkspace(specOf(repo), async (workspace) => {
      opened = workspace.root;
      const at = (path: string): string => join(workspace.root, ...path.split("/"));
      return {
        targets: linked.map((path) => readlinkSync(at(path))),
        hostDependencyVisible: existsSync(at("packages/host/node_modules/host-dep/index.js")),
        ignoredParentLeftOut: existsSync(at("dist")),
      };
    });
    expect(result).toEqual({
      ok: true,
      value: {
        targets: linked.map((path) => join(repo.root, ...path.split("/"))),
        hostDependencyVisible: true,
        ignoredParentLeftOut: false,
      },
    });
    expect(existsSync(opened)).toBe(false);
    for (const pkg of ["host", "framework"]) {
      expect(read(repo.root, `packages/${pkg}/node_modules/${pkg}-dep/index.js`)).toBe("export {};\n");
    }
    expect(lstatSync(join(repo.root, "packages", "host", "node_modules", "nested", "node_modules")).isDirectory()).toBe(true);
    expect(repo.worktrees()).toEqual([repo.root]);
  }, TIMEOUT_MS);

  it("replaces a workspace package's node_modules the checkout carries (committed to Git) with links to the real one's packages, which Git lists only entry by entry", async () => {
    const repo = build();
    const real = join(repo.root, "packages", "host", "node_modules");
    mkdirSync(join(real, "stale"), { recursive: true });
    writeFileSync(join(real, "stale", "index.js"), "export const stale = true;\n");
    execFileSync("git", ["-C", repo.root, "add", "-f", "packages/host/node_modules"]);
    execFileSync("git", ["-C", repo.root, "commit", "-q", "-m", "vendor a partial package node_modules"]);
    appendFileSync(join(repo.root, ".git", "info", "exclude"), "node_modules/\n");
    mkdirSync(join(real, "installed"), { recursive: true });
    writeFileSync(join(real, "installed", "index.js"), "export {};\n");
    const result = await withMutationWorkspace(specOf(repo), async (workspace) => {
      const modules = join(workspace.root, "packages", "host", "node_modules");
      return ["stale", "installed"].map((name) => readlinkSync(join(modules, name)));
    });
    expect(result).toEqual({ ok: true, value: [join(real, "stale"), join(real, "installed")] });
    expect(read(repo.root, "packages/host/node_modules/stale/index.js")).toBe("export const stale = true;\n");
    expect(read(repo.root, "packages/host/node_modules/installed/index.js")).toBe("export {};\n");
    expect(repo.worktrees()).toEqual([repo.root]);
  }, TIMEOUT_MS);

  it("refuses, as worktree-failed, a listed node_modules holder whose path is unusable, runs nothing and leaves no worktree", async () => {
    const repo = build();
    appendFileSync(join(repo.root, ".git", "info", "exclude"), "node_modules/\n");
    mkdirSync(join(repo.root, " odd", "node_modules", "pkg"), { recursive: true });
    let used = false;
    const result = await withMutationWorkspace(specOf(repo), async () => { used = true; });
    expect(used).toBe(false);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.kind).toBe("worktree-failed");
    expect(result.error.detail).toMatch(/unusable node_modules directory " odd"/);
    expect(lstatSync(join(repo.root, " odd", "node_modules", "pkg")).isDirectory()).toBe(true);
    expect(repo.worktrees()).toEqual([repo.root]);
  }, TIMEOUT_MS);

  it("replaces a node_modules the checkout carries (committed to Git) with links to the real workspace's packages", async () => {
    const repo = build();
    mkdirSync(join(repo.root, "node_modules", "stale"), { recursive: true });
    writeFileSync(join(repo.root, "node_modules", "stale", "index.js"), "export const stale = true;\n");
    execFileSync("git", ["-C", repo.root, "add", "-f", "node_modules"]);
    execFileSync("git", ["-C", repo.root, "commit", "-q", "-m", "vendor a partial node_modules"]);
    appendFileSync(join(repo.root, ".git", "info", "exclude"), "node_modules/\n");
    mkdirSync(join(repo.root, "node_modules", "installed"), { recursive: true });
    writeFileSync(join(repo.root, "node_modules", "installed", "index.js"), "export {};\n");
    const result = await withMutationWorkspace(specOf(repo), async (workspace) => {
      const modules = join(workspace.root, "node_modules");
      return ["stale", "installed"].map((name) => readlinkSync(join(modules, name)));
    });
    expect(result).toEqual({
      ok: true,
      value: ["stale", "installed"].map((name) => join(repo.root, "node_modules", name)),
    });
    expect(read(repo.root, "node_modules/stale/index.js")).toBe("export const stale = true;\n");
    expect(read(repo.root, "node_modules/installed/index.js")).toBe("export {};\n");
    expect(repo.worktrees()).toEqual([repo.root]);
  }, TIMEOUT_MS);

  it("refuses, as worktree-failed, a runner cwd whose checkout resolves outside the isolated copy, and never touches the real node_modules", async () => {
    const repo = build();
    const outside = join(repo.root, "real-tools");
    mkdirSync(join(outside, "node_modules", "pkg"), { recursive: true });
    writeFileSync(join(outside, "node_modules", "pkg", "index.js"), "export {};\n");
    symlinkSync(outside, join(repo.root, "tools"));
    appendFileSync(join(repo.root, ".git", "info", "exclude"), "node_modules/\nreal-tools/\n");
    execFileSync("git", ["-C", repo.root, "add", "tools"]);
    execFileSync("git", ["-C", repo.root, "commit", "-q", "-m", "track an absolute symlink as the runner cwd"]);
    let used = false;
    const result = await withMutationWorkspace({ ...specOf(repo), runnerCwd: pathOf("tools") }, async () => { used = true; });
    expect(used).toBe(false);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.kind).toBe("worktree-failed");
    expect(result.error.detail).toMatch(/outside the isolated copy$/);
    expect(lstatSync(join(outside, "node_modules")).isDirectory()).toBe(true);
    expect(read(outside, "node_modules/pkg/index.js")).toBe("export {};\n");
    expect(repo.worktrees()).toEqual([repo.root]);
  }, TIMEOUT_MS);

  it("AS-016: a run rewrites only the owner, deletes the stale report first, and restores the original owner bytes after", async () => {
    const repo = build();
    const original = read(repo.root, OWNER_FIXTURE.owner);
    const result = await withMutationWorkspace(specOf(repo), async (workspace) => {
      const report = join(workspace.root, ...OWNER_FIXTURE.report.split("/"));
      mkdirSync(join(report, ".."), { recursive: true });
      writeFileSync(report, "stale report from an earlier run");
      const during = await workspace.runWithOwner({ kind: "mutant", text: "export const mutated = true;\n" }, async (root) => ({
        owner: read(root, OWNER_FIXTURE.owner),
        reportPresent: existsSync(join(root, ...OWNER_FIXTURE.report.split("/"))),
        sibling: read(root, OWNER_FIXTURE.siblings[0]),
      }));
      const baseline = await workspace.runWithOwner({ kind: "baseline" }, async (root) => read(root, OWNER_FIXTURE.owner));
      return { during, baseline, after: read(workspace.root, OWNER_FIXTURE.owner) };
    });
    expect(result).toEqual({
      ok: true,
      value: {
        during: { owner: "export const mutated = true;\n", reportPresent: false, sibling: read(repo.root, OWNER_FIXTURE.siblings[0]) },
        baseline: original,
        after: original,
      },
    });
    expect(read(repo.root, OWNER_FIXTURE.owner)).toBe(original);
  }, TIMEOUT_MS);

  it("AS-016: a run finds the report's parent directory even when it is ignored and absent from the worktree (a runner like Bun's JUnit reporter does not create it)", async () => {
    const repo = build();
    const reportDir = (root: string): string => join(root, ...OWNER_FIXTURE.report.split("/"), "..");
    const result = await withMutationWorkspace(specOf(repo), async (workspace) => {
      const before = existsSync(reportDir(workspace.root));
      const during = await workspace.runWithOwner({ kind: "baseline" }, async (root) => existsSync(reportDir(root)));
      return { before, during };
    });
    expect(result).toEqual({ ok: true, value: { before: false, during: true } });
  }, TIMEOUT_MS);

  it("makes no report directory through a link that leads out of the copy, and does not run", async () => {
    const repo = build();
    const spec: MutationWorkspaceSpec = { ...specOf(repo), reportPaths: [pathOf("linked/reports/run.xml")] };
    let ran = false;
    await expect(withMutationWorkspace(spec, async ({ root, runWithOwner }) => {
      symlinkSync(repo.root, join(root, "linked"));
      return runWithOwner({ kind: "baseline" }, async () => { ran = true; });
    })).rejects.toThrow(/ELOOP|ENOTDIR/u);
    expect(ran).toBe(false);
    expect(existsSync(join(repo.root, "reports"))).toBe(false);
  }, TIMEOUT_MS);

  it("deletes every runner's stale report before each run, not only the first one's", async () => {
    const repo = build();
    const reports = [OWNER_FIXTURE.report, "reports/other/quick.xml"] as const;
    const present = (root: string): readonly boolean[] => reports.map((path) => existsSync(join(root, path)));
    const spec: MutationWorkspaceSpec = { ...specOf(repo), reportPaths: [pathOf(reports[0]), pathOf(reports[1])] };
    const result = await withMutationWorkspace(spec, async ({ runWithOwner }) => {
      const leaving = async (root: string): Promise<readonly boolean[]> => {
        const found = present(root);
        for (const path of reports) writeFileSync(join(root, path), "left by this run");
        return [...found, ...present(root)];
      };
      return [await runWithOwner({ kind: "baseline" }, leaving), await runWithOwner({ kind: "baseline" }, leaving)];
    });
    expect(result).toEqual({ ok: true, value: [[false, false, true, true], [false, false, true, true]] });
  }, TIMEOUT_MS);

  it("restores the owner even when the run throws", async () => {
    const repo = build();
    const original = read(repo.root, OWNER_FIXTURE.owner);
    const result = await withMutationWorkspace(specOf(repo), async (workspace) => {
      await expect(workspace.runWithOwner({ kind: "mutant", text: "broken();\n" }, async () => { throw new Error("run exploded"); })).rejects.toThrow("run exploded");
      return read(workspace.root, OWNER_FIXTURE.owner);
    });
    expect(result).toEqual({ ok: true, value: original });
  }, TIMEOUT_MS);

  it("a run that throws over an owner that cannot be restored rethrows naming both, with the run's throw as the cause", async () => {
    const repo = build();
    const exploded = new Error("run exploded");
    const result = await withMutationWorkspace(specOf(repo), async (workspace) => {
      const thrown = await workspace.runWithOwner({ kind: "mutant", text: "broken();\n" }, async (root) => {
        const owner = join(root, ...OWNER_FIXTURE.owner.split("/"));
        rmSync(owner);
        mkdirSync(owner);
        throw exploded;
      }).then(() => null, (error: unknown) => error);
      return thrown;
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value).toBeInstanceOf(Error);
    const error = result.value as Error;
    expect(error).not.toBe(exploded);
    expect(error.message).toContain("run exploded");
    expect(error.message).toMatch(/could not be restored/);
    expect(error.cause).toBe(exploded);
    expect(repo.worktrees()).toEqual([repo.root]);
  }, TIMEOUT_MS);

  it("removes the worktree even when the use of it throws, and rethrows", async () => {
    const repo = build();
    const before = repo.workspaceBytes();
    let opened = "";
    const exploded = new Error("use exploded");
    await expect(withMutationWorkspace(specOf(repo), async (workspace) => {
      opened = workspace.root;
      throw exploded;
    })).rejects.toBe(exploded);
    expect(opened).not.toBe("");
    expect(existsSync(opened)).toBe(false);
    expect(repo.worktrees()).toEqual([repo.root]);
    expect(repo.workspaceBytes()).toEqual(before);
  }, TIMEOUT_MS);

  it("a use that throws over a worktree that cannot be removed rethrows with the cleanup failure attached", async () => {
    const repo = build();
    let opened = "";
    const exploded = new Error("use exploded");
    const thrown = await withMutationWorkspace(specOf(repo), async (workspace) => {
      opened = workspace.root;
      const stuck = join(workspace.root, "stuck");
      mkdirSync(stuck);
      writeFileSync(join(stuck, "pinned.txt"), "cannot be unlinked from a read-only directory\n");
      chmodSync(stuck, 0o500);
      throw exploded;
    }).then(() => null, (error: unknown) => error);
    try {
      expect(thrown).toBeInstanceOf(Error);
      const error = thrown as Error;
      expect(error.message).toMatch(/^use exploded; the isolated copy could not be removed: .*stuck/su);
      expect(error.cause).toBe(exploded);
      expect(existsSync(opened)).toBe(true);
    } finally {
      chmodSync(join(opened, "stuck"), 0o700);
      rmSync(opened, { recursive: true, force: true });
      execFileSync("git", ["-C", repo.root, "worktree", "prune"]);
    }
    expect(repo.worktrees()).toEqual([repo.root]);
  }, TIMEOUT_MS);

  it("AS-017: an isolated copy that cannot be made is the named worktree-failed infrastructure failure, and nothing runs", async () => {
    const repo = build({ worktree: "blocked" });
    let used = false;
    const result = await withMutationWorkspace(specOf(repo), async () => { used = true; });
    expect(used).toBe(false);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.kind).toBe("worktree-failed");
    expect(result.error.detail).toMatch(/^the isolated copy could not be made: /);
    expect(result.error.detail).not.toContain("could not be removed");
  }, TIMEOUT_MS);

  it.each([
    ["cannot be filled", "overlaying the main tree failed", (repo: OwnerVerificationRepo) => {
      writeFileSync(join(repo.root, "zz-unreadable"), "", { mode: 0o000 });
      return specOf(repo);
    }],
    ["has no owner that can be read", "the isolated copy's owner could not be read", (repo: OwnerVerificationRepo) => ({ ...specOf(repo), ownerPath: pathOf("src") })],
  ])("an isolated copy that %s, and cannot be removed either, says both", async (_what, first, specFor) => {
    const repo = build();
    // Git runs this filter in the copy while it checks the files out.
    execFileSync("git", ["-C", repo.root, "config", "filter.stuck.smudge", "mkdir -p stuck && touch stuck/pinned.txt && chmod 500 stuck && cat"]);
    mkdirSync(join(repo.root, ".git", "info"), { recursive: true });
    writeFileSync(join(repo.root, ".git", "info", "attributes"), "* filter=stuck\n");
    const result = await withMutationWorkspace(specFor(repo), async () => {});
    const detail = result.ok ? "" : result.error.detail;
    expect(detail).toMatch(new RegExp(`^${first}: .*; the isolated copy could not be removed: removing /`, "su"));
    const [, left = ""] = /removing (\S+) failed/u.exec(detail) ?? [];
    chmodSync(join(left, "stuck"), 0o700);
    rmSync(left, { recursive: true });
  }, TIMEOUT_MS);

  // Last, because the call of this file's modules stays ended.
  it("is removed when a signal ends the call that uses it, and what cannot be removed is said", async () => {
    const [repo, stuckRepo] = [build(), build()];
    const { signal, status, said } = obeyed(CALL_END);
    const stuck = new Promise<string>((resolve) => {
      void withMutationWorkspace(specOf(stuckRepo), async ({ root }) => {
        mkdirSync(join(root, "stuck"));
        writeFileSync(join(root, "stuck", "file"), "");
        chmodSync(join(root, "stuck"), 0o500);
        resolve(root);
        await new Promise(() => {});
      });
    });
    const stuckRoot = await stuck;
    void withMutationWorkspace(specOf(repo), async () => { signal(); await new Promise(() => {}); });
    try {
      expect(await status).toBe(143);
      expect(repo.worktrees()).toEqual([repo.root]);
      expect(said()).toEqual([
        { kind: "call-end-incomplete", reason: expect.stringMatching(/^the isolated copy could not be removed: .*stuck/su) },
        expect.objectContaining({ kind: "call-ended-by-signal", signal: "SIGTERM" }),
      ]);
    } finally {
      vi.restoreAllMocks();
      chmodSync(join(stuckRoot, "stuck"), 0o700);
      rmSync(stuckRoot, { recursive: true, force: true });
    }
  }, TIMEOUT_MS);
});
