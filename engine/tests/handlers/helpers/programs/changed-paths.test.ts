import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withEnvOverlaySync } from "../../../fixtures/env-overlay";
import { git, headOf, write } from "../../../fixtures/git-repository";
import { baselineBlob, filesAt, isFileDeletedSince, isSubmodule } from "../../../../src/handlers/helpers/programs/changed-paths";
import { readRepositoryText, repositoryHoldsFile } from "../../../../src/orchestration/mutation-run-steps";
import { spawnGit } from "../../../../src/utils/git-execution-policy";
import { parseCanonicalRepositoryRoot } from "../../../../src/utils/workspace-digest";
import { value } from "../../../fixtures/parse-result";

const ABSENT = { kind: "absent" };
const bytes = (text: string) => ({ kind: "bytes", bytes: new Uint8Array(Buffer.from(text)) });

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

  it("reads any file of a revision after one listing, whatever the worktree holds since", () => {
    const dir = repository();
    git(dir, ["update-index", "--add", "--cacheinfo", `160000,${"a".repeat(40)},linked`]);
    git(dir, ["commit", "-q", "-m", "a submodule"]);
    const asked: string[] = [];
    const at = filesAt("HEAD", (args, options) => { asked.push(args[0]); return spawnGit(args, options); });
    write(dir, "a.txt", "edited\n");
    process.chdir(join(dir, "dir"));
    expect(["a.txt", "dir/b.txt", "empty.txt", "missing.txt", "dir", "linked"].map(at.holds)).toEqual([true, true, true, false, false, false]);
    expect(asked).toEqual(["ls-tree"]);
    expect(["a.txt", "dir/b.txt"].map(at.read)).toEqual([bytes("hello\n"), bytes("nested\n")]);
    expect(["missing.txt", "dir", "linked"].map(at.read)).toEqual([ABSENT, ABSENT, ABSENT]);
    expect(asked).toEqual(["ls-tree", "cat-file", "cat-file"]);
    expect(at.read("empty.txt")).toEqual(bytes(""));
    expect(() => filesAt("0".repeat(40))).toThrow();
  });

  it("follows a committed symlink within the revision, as the worktree's reader follows it on disk", () => {
    const dir = repository();
    for (const [link, target] of [["to-file", "a.txt"], ["to-dir", "dir"], ["dangling", "gone"], ["outward", "../x"], ["round", "round"]]) symlinkSync(target, join(dir, link));
    git(dir, ["add", "."]);
    git(dir, ["commit", "-q", "-m", "links"]);
    const at = filesAt("HEAD");
    const root = value(parseCanonicalRepositoryRoot(realpathSync(dir)));
    const paths = ["to-file", "to-dir/b.txt", "to-dir", "dangling", "outward", "round"];
    expect(paths.map(at.holds)).toEqual([true, true, false, false, false, true]);
    expect(paths.map((path) => repositoryHoldsFile(root, path))).toEqual(paths.map(at.holds));
    expect(paths.slice(0, 5).map(at.read)).toEqual([bytes("hello\n"), bytes("nested\n"), ABSENT, ABSENT, ABSENT]);
    expect(at.read("round")).toEqual({ kind: "refused", cause: "it leads through more symlinks than can be followed" });
    expect(paths.map((path) => readRepositoryText(root, path).kind)).toEqual(["text", "text", "absent", "absent", "absent", "unreadable"]);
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
