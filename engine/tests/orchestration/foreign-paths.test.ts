import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { foreignPaths } from "../../src/orchestration/foreign-paths";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";
import { committedRepository, git, write } from "../fixtures/git-repository";

let home: string;
let root: string;
beforeEach(() => {
  home = canonicalTempDir("loom-foreign-paths-");
  root = join(home, "project");
  mkdirSync(root);
});
afterEach(() => { rmSync(home, { recursive: true, force: true }); });

/** The foreign paths other than the checkout itself, which is one of the repository's. */
function foreign(project: string): readonly string[] {
  const paths = foreignPaths(project);
  if (!paths.ok) throw new Error(paths.error);
  return paths.value.filter((path) => path !== root).sort();
}

describe("foreignPaths", () => {
  it("names what git ignores, a folder as a whole, and the other checkouts, but no tracked or new file", () => {
    committedRepository(root, { ".gitignore": "out/\n*.log\n", "src/a.ts": "a\n" });
    for (const path of ["out/deep/a.ts", "src/b.log", "src/new.ts", "kept.log"]) write(root, path, "x\n");
    git(root, ["add", "-f", "kept.log"]);
    git(root, ["worktree", "add", "-q", "--detach", ".pi/worktrees/agent-1"]);
    const expected = [".pi/worktrees/agent-1", "out", "src/b.log"].map((path) => join(root, path));
    expect(foreign(root)).toEqual(expected);

    // A search compares real paths, whatever way the project was named.
    symlinkSync(root, join(home, "link"));
    expect(foreign(join(home, "link"))).toEqual(expected);
  });

  it("names what a submodule ignores by its own rules, and passes over one that is not checked out", () => {
    const library = join(home, "library");
    mkdirSync(library);
    committedRepository(library, { ".gitignore": "built/\n", "lib.ts": "l\n" });
    committedRepository(root, { "a.ts": "a\n" });
    for (const path of ["used", "absent"]) git(root, ["-c", "protocol.file.allow=always", "submodule", "add", "-q", library, path]);
    git(root, ["submodule", "deinit", "-q", "-f", "absent"]);
    write(root, "used/built/out.js", "x\n");
    expect(foreign(root)).toEqual([join(root, "used/built")]);
  });

  it("names nothing where there is no repository, and says so when git cannot tell", () => {
    expect(foreignPaths(root)).toEqual({ ok: true, value: [] });
    expect(foreignPaths(join(root, "gone"))).toMatchObject({ ok: false, error: expect.stringContaining("ENOENT") });
    committedRepository(root, { "a.ts": "a\n" });
    writeFileSync(join(root, ".git/index"), "broken");
    expect(foreignPaths(root)).toMatchObject({ ok: false, error: expect.stringContaining("git ls-files") });
    writeFileSync(join(root, ".git/config"), "[broken");
    expect(foreignPaths(root)).toMatchObject({ ok: false, error: expect.stringContaining("git worktree") });
  });
});
