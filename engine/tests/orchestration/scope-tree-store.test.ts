/**
 * The scope-tree store over a real repository: a capture names exactly the
 * files that are there, and a write of single leaves never takes a file away
 * that it was not asked about.
 */
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { captureScopeTree, readScopeTree, writeLeaves } from "../../src/orchestration/scope-tree-store";
import type { ResolvedBaseDirectory } from "../../src/utils/no-follow-fs";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";
import { committedRepository, git, write } from "../fixtures/git-repository";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function repository(): ResolvedBaseDirectory {
  const root = canonicalTempDir("loom-scope-tree-");
  roots.push(root);
  committedRepository(root, { ".gitignore": "secret\n", "pkg/a.ts": "a\n", "pkg/deep/b.ts": "b\n", "other/b.ts": "not in scope\n" });
  return root;
}

function captured(root: ResolvedBaseDirectory, scope: readonly string[]) {
  const tree = captureScopeTree(root, scope);
  if (!tree.ok) throw new Error(JSON.stringify(tree.error));
  const leaves = readScopeTree(root, tree.value);
  if (!leaves.ok || leaves.value === null) throw new Error("the captured tree cannot be read");
  return leaves.value;
}

describe("captureScopeTree", () => {
  it("records a link that took a directory's place, and nothing through it", () => {
    const root = repository();
    rmSync(join(root, "pkg/deep"), { recursive: true });
    symlinkSync("../other", join(root, "pkg/deep"));

    expect(captured(root, ["pkg"]).map(({ mode, path }) => `${mode} ${path}`)).toEqual(["100644 pkg/a.ts", "120000 pkg/deep"]);
  });

  it("refuses a scope path that is neither a file, a directory nor a link", () => {
    const root = repository();
    expect(spawnSync("mkfifo", [join(root, "pipe")]).status).toBe(0);
    expect(captureScopeTree(root, ["pipe"])).toMatchObject({ ok: false, error: { kind: "scope-path-failed", path: "pipe", detail: expect.stringContaining("neither a file") } });
  });

  it("refuses a scope that holds another repository, whose files it could not record", () => {
    const root = repository();
    write(root, "pkg/vendored/c.ts", "c\n");
    git(join(root, "pkg/vendored"), ["init", "-q"]);

    expect(captureScopeTree(root, ["pkg"])).toMatchObject({ ok: false, error: { kind: "scope-path-failed", path: "pkg", detail: expect.stringContaining("pkg/vendored") } });
  });
});

describe("writeLeaves", () => {
  it("fails on a directory that still holds a file it was not asked to remove, and keeps the file", () => {
    const root = repository();
    const file = captured(root, ["pkg/a.ts"]).map((leaf) => ({ ...leaf, path: "pkg/deep" }));
    write(root, "pkg/deep/secret", "only copy\n");

    expect(writeLeaves(root, { scope: ["pkg"], paths: ["pkg/deep", "pkg/deep/b.ts"], tree: file })).toMatchObject({ ok: false, error: { kind: "scope-path-failed", path: "pkg/deep" } });
    expect(readFileSync(join(root, "pkg/deep/secret"), "utf-8")).toBe("only copy\n");

    rmSync(join(root, "pkg/deep/secret"));
    expect(writeLeaves(root, { scope: ["pkg"], paths: ["pkg/deep", "pkg/deep/b.ts"], tree: file })).toEqual({ ok: true, value: null });
    expect(readFileSync(join(root, "pkg/deep"), "utf-8")).toBe("a\n");
  });

  it("refuses a path outside its scope, to remove or to write, before it changes anything", () => {
    const root = repository();
    for (const tree of [[], captured(root, ["other/b.ts"])]) {
      expect(writeLeaves(root, { scope: ["pkg"], paths: ["pkg/a.ts", "other/b.ts"], tree })).toMatchObject({ ok: false, error: { kind: "scope-path-failed", path: "other/b.ts" } });
      expect([existsSync(join(root, "pkg/a.ts")), existsSync(join(root, "other/b.ts"))]).toEqual([true, true]);
    }
  });

  it("removes a link, declared by name or below its scope, and never what it names", () => {
    for (const scope of ["pkg", "pkg/link"]) {
      const root = repository();
      symlinkSync("../other/b.ts", join(root, "pkg/link"));
      expect(writeLeaves(root, { scope: [scope], paths: ["pkg/link"], tree: [] })).toEqual({ ok: true, value: null });
      expect([lstatSync(join(root, "pkg/link"), { throwIfNoEntry: false }), existsSync(join(root, "other/b.ts"))]).toEqual([undefined, true]);
    }
  });

  it("refuses to remove through a link that took a directory's place, and then writes nothing either", () => {
    const root = repository();
    const tree = captured(root, ["pkg/a.ts"]);
    write(root, "pkg/a.ts", "a v2\n");
    rmSync(join(root, "pkg/deep"), { recursive: true });
    symlinkSync("../other", join(root, "pkg/deep"));

    expect(writeLeaves(root, { scope: ["pkg"], paths: ["pkg/deep/b.ts", "pkg/a.ts"], tree })).toMatchObject({ ok: false, error: { kind: "scope-path-failed", path: "pkg/deep/b.ts" } });
    expect([existsSync(join(root, "other/b.ts")), readFileSync(join(root, "pkg/a.ts"), "utf-8")]).toEqual([true, "a v2\n"]);
  });

  it("removes the scope's own directory once the tree holds nothing there", () => {
    const root = repository();
    expect(writeLeaves(root, { scope: ["pkg/deep"], paths: ["pkg/deep/b.ts"], tree: [] })).toEqual({ ok: true, value: null });
    expect([existsSync(join(root, "pkg/deep")), existsSync(join(root, "pkg/a.ts"))]).toEqual([false, true]);
  });

  it("reports a scope outside the repository, and a leaf whose bytes Git does not have", () => {
    const root = repository();
    expect(writeLeaves(root, { scope: ["../elsewhere"], paths: ["pkg/a.ts"], tree: [] })).toMatchObject({ ok: false, error: { kind: "scope-path-failed", path: "../elsewhere" } });
    const lost = captured(root, ["pkg/a.ts"]).map((leaf) => ({ ...leaf, sha: "1".repeat(40) }));
    expect(writeLeaves(root, { scope: ["pkg"], paths: ["pkg/a.ts"], tree: lost })).toMatchObject({ ok: false, error: { kind: "git-failed", command: "cat-file" } });
    expect(readFileSync(join(root, "pkg/a.ts"), "utf-8")).toBe("a\n");
  });

  it("removes only the leaves it is given, and the directories that empties", () => {
    const root = repository();
    expect(writeLeaves(root, { scope: ["pkg"], paths: ["pkg/deep/b.ts"], tree: captured(root, ["pkg/a.ts"]) })).toEqual({ ok: true, value: null });
    expect([existsSync(join(root, "pkg/deep")), existsSync(join(root, "pkg/a.ts")), existsSync(join(root, "other/b.ts"))]).toEqual([false, true, true]);
  });
});
