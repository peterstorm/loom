import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withEnvOverlaySync } from "../../../fixtures/env-overlay";
import { git, headOf, write } from "../../../fixtures/git-repository";
import { baselineBlob, isFileDeletedSince, isSubmodule } from "../../../../src/handlers/helpers/programs/changed-paths";

describe("baselineBlob reads absence from plumbing, not localized stderr", () => {
  const originalCwd = process.cwd();
  let root: string | null = null;

  afterEach(() => {
    process.chdir(originalCwd);
    if (root !== null) rmSync(root, { recursive: true, force: true });
    root = null;
  });

  const repository = (): string => {
    const dir = mkdtempSync(join(tmpdir(), "loom-changed-paths-baseline-"));
    root = dir;
    git(dir, ["init", "-q"]);
    git(dir, ["config", "user.email", "fixture@example.invalid"]);
    git(dir, ["config", "user.name", "Fixture"]);
    write(dir, "a.txt", "hello\n");
    write(dir, "empty.txt", "");
    write(dir, "dir/b.txt", "nested\n");
    git(dir, ["add", "."]);
    git(dir, ["commit", "-q", "-m", "seed"]);
    process.chdir(dir);
    return dir;
  };

  it("returns the exact bytes of a committed file, including an empty one", () => {
    repository();
    expect(Buffer.from(baselineBlob("HEAD", "a.txt") ?? []).toString("utf8")).toBe("hello\n");
    expect(Buffer.from(baselineBlob("HEAD", "dir/b.txt") ?? []).toString("utf8")).toBe("nested\n");
    expect(baselineBlob("HEAD", "empty.txt")).toEqual(new Uint8Array());
  });

  it("returns null for a path the revision does not have, under any Git locale", () => {
    repository();
    withEnvOverlaySync({ LC_ALL: "de_DE.UTF-8" }, () => {
      expect(baselineBlob("HEAD", "missing.txt")).toBeNull();
      expect(baselineBlob("HEAD", "dir/missing.txt")).toBeNull();
    });
  });

  it("returns null for a path that named a directory, which held no file of that name", () => {
    repository();
    expect(baselineBlob("HEAD", "dir")).toBeNull();
  });

  it("tells a file deleted since a revision, committed or not, from a directory and from a change of type", () => {
    const dir = repository();
    const base = headOf(dir);
    write(dir, "added.txt", "added\n");
    git(dir, ["add", "."]);
    git(dir, ["commit", "-q", "-m", "add"]);
    const added = headOf(dir);
    for (const path of ["added.txt", "a.txt"]) {
      git(dir, ["rm", "-q", path]);
      write(dir, `${path}/index.txt`, "added\n");
    }
    git(dir, ["add", "."]);
    git(dir, ["commit", "-q", "-m", "files become directories"]);
    rmSync(join(dir, "empty.txt"));
    git(dir, ["update-index", "--cacheinfo", `160000,${"a".repeat(40)},dir/b.txt`]);
    const deleted = (since: string) => ["a.txt", "added.txt", "empty.txt", "dir", "dir/b.txt", "added.txt/index.txt"].filter((path) => isFileDeletedSince(since, path));
    expect(deleted(base)).toEqual(["a.txt", "added.txt", "empty.txt"]);
    expect(deleted(added)).toEqual(["a.txt", "added.txt", "empty.txt"]);
    expect(deleted("HEAD")).toEqual(["empty.txt"]);
  });

  it("throws for a submodule and for an unknown revision instead of reporting an added file", () => {
    const dir = repository();
    git(dir, ["update-index", "--add", "--cacheinfo", `160000,${"a".repeat(40)},linked`]);
    git(dir, ["update-index", "--add", "--cacheinfo", `160000,${"a".repeat(40)},dir/nested`]);
    git(dir, ["commit", "-q", "-m", "two submodules"]);
    expect(["linked", "dir/nested", "dir", "a.txt", "missing"].map((path) => isSubmodule(path))).toEqual([true, true, false, false, false]);
    expect(() => baselineBlob("HEAD", "linked")).toThrow("HEAD:linked is a commit, not a file");
    expect(() => baselineBlob("0".repeat(40), "a.txt")).toThrow();
  });
});
