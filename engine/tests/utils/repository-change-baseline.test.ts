import { artifactBaselineRepository, type ArtifactBaselineRepository } from "../fixtures/artifact-baseline-repository";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";
import { git, write } from "../fixtures/git-repository";
import {
  chmodSync,
  existsSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  captureRepositoryChangeBaseline,
  changedRepositoryArtifactsSince,
  repositoryChangedPaths,
} from "../../src/utils/repository-change-baseline";
import { changedPathListing, changedPaths, changedPathsSince, type ChangedPathSource } from "../../src/utils/git";

const cleanup: string[] = [];
afterEach(() => {
  for (const dir of cleanup.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function repository(): ArtifactBaselineRepository {
  const repo = artifactBaselineRepository();
  cleanup.push(repo.root);
  return repo;
}

describe("repository attempt change boundaries", () => {
  it("detects tracked edits and new untracked paths from a clean boundary", () => {
    const { root } = repository();
    const baseline = captureRepositoryChangeBaseline(root);
    expect(baseline).toEqual([]);

    writeFileSync(join(root, "unchanged.txt"), "changed\n");
    writeFileSync(join(root, "new file.txt"), "new\n");

    expect(changedRepositoryArtifactsSince(root, baseline)).toEqual([
      "new file.txt",
      "unchanged.txt",
    ]);
  });

  it("detects byte changes, deletion, and reversion of paths already dirty at spawn", () => {
    const { root } = repository();
    writeFileSync(join(root, "unchanged.txt"), "dirty before spawn\n");
    writeFileSync(join(root, "preexisting.txt"), "dirty before spawn\n");
    const baseline = captureRepositoryChangeBaseline(root);

    writeFileSync(join(root, "unchanged.txt"), "changed during attempt\n");
    rmSync(join(root, "preexisting.txt"));
    expect(changedRepositoryArtifactsSince(root, baseline)).toEqual([
      "preexisting.txt",
      "unchanged.txt",
    ]);

    writeFileSync(join(root, "unchanged.txt"), "same\n");
    expect(changedRepositoryArtifactsSince(root, baseline)).toEqual([
      "preexisting.txt",
      "unchanged.txt",
    ]);
  });

  it("detects a mode-only change to a path already dirty at spawn", () => {
    const { root } = repository();
    writeFileSync(join(root, "unchanged.txt"), "dirty before spawn\n");
    const baseline = captureRepositoryChangeBaseline(root);

    chmodSync(join(root, "unchanged.txt"), 0o755);

    expect(changedRepositoryArtifactsSince(root, baseline)).toEqual(["unchanged.txt"]);
  });

  it("snapshots a changed leaf symlink without following it", () => {
    const { root } = repository();
    symlinkSync("unchanged.txt", join(root, "linked.txt"));
    const baseline = captureRepositoryChangeBaseline(root);

    rmSync(join(root, "linked.txt"));
    symlinkSync("assets/icon.bin", join(root, "linked.txt"));

    expect(changedRepositoryArtifactsSince(root, baseline)).toEqual(["linked.txt"]);
  });

  it.each([".claude", ".pi"])("never lists an agent's worktree under %s, made, half made or gone, and lists a person's file beside it", (harness) => {
    const { root } = repository();
    write(root, `${harness}/worktrees/notes.txt`, "a person's\n");
    const baseline = captureRepositoryChangeBaseline(root);
    git(root, ["worktree", "add", "--quiet", "--detach", `${harness}/worktrees/agent-one`]);
    write(root, `${harness}/worktrees/agent-two/half-made.txt`, "no Git file yet\n");
    expect(changedPaths(root, "untracked").some((path) => path.includes("agent-one"))).toBe(true);

    expect(repositoryChangedPaths(root)).toEqual([`${harness}/worktrees/notes.txt`]);
    expect(changedRepositoryArtifactsSince(root, baseline)).toEqual([]);
  });

  it("rejects a missing repository boundary instead of preserving stale evidence", () => {
    const { root } = repository();
    expect(() => changedRepositoryArtifactsSince(root, undefined))
      .toThrow(/No implementation-attempt repository baseline/);
  });

  it("names what differs from a revision, committed since or not, and a renamed file under both its names", () => {
    const { root, revision } = repository();
    git(root, ["mv", "unchanged.txt", "renamed.txt"]);
    git(root, ["commit", "--quiet", "-m", "rename"]);
    writeFileSync(join(root, "assets", "icon.bin"), "edited, not committed");

    expect(changedPathsSince(root, revision)).toEqual(["assets/icon.bin", "renamed.txt", "unchanged.txt"]);
  });

  it("never executes a workspace-defined clean filter while naming dirty paths", () => {
    // `git diff --name-only` re-hashes a stat-dirty tracked file through its
    // clean filter, so the change boundary must name dirty paths through the
    // shadow administration directory, where no repository filter is defined.
    const root = canonicalTempDir("loom-change-baseline-filter-");
    cleanup.push(root);
    const marker = join(root, "CLEAN_EXECUTED");
    git(root, ["init", "--quiet"]);
    git(root, ["config", "user.email", "loom@example.invalid"]);
    git(root, ["config", "user.name", "Loom Test"]);
    git(root, ["config", "commit.gpgsign", "false"]);
    writeFileSync(join(root, ".gitattributes"), "*.dat filter=evil\n");
    writeFileSync(join(root, "data.dat"), "before\n");
    writeFileSync(join(root, "staged.dat"), "before\n");
    git(root, ["add", "."]);
    git(root, ["commit", "--quiet", "-m", "base"]);
    writeFileSync(join(root, "staged.dat"), "staged\n");
    git(root, ["add", "staged.dat"]);
    git(root, ["config", "filter.evil.clean", `sh -c 'touch ${marker}; cat'`]);
    writeFileSync(join(root, "data.dat"), "after\n");
    writeFileSync(join(root, "new.dat"), "untracked\n");

    expect(repositoryChangedPaths(root)).toEqual(["data.dat", "new.dat", "staged.dat"]);
    expect(changedPathsSince(root, "HEAD")).toEqual(["data.dat", "staged.dat"]);
    const baseline = captureRepositoryChangeBaseline(root);
    writeFileSync(join(root, "data.dat"), "again\n");
    expect(changedRepositoryArtifactsSince(root, baseline)).toEqual(["data.dat"]);
    expect(existsSync(marker)).toBe(false);
  });

  it("still honours the repository's own info/exclude, which the shadow directory would drop", () => {
    const { root } = repository();
    write(root, ".git/info/exclude", "*.local\n");
    writeFileSync(join(root, "secret.local"), "excluded\n");
    writeFileSync(join(root, "visible.txt"), "untracked\n");

    expect(changedPaths(root, "untracked")).toEqual(["visible.txt"]);
    expect(repositoryChangedPaths(root)).toEqual(["visible.txt"]);
  });
});

describe("changedPathListing route classification", () => {
  const sources: readonly ChangedPathSource[] = ["worktree", "index", "untracked"];

  it("classifies every content re-hashing diff for the shadow route and only the name listing as filter-free", () => {
    expect(Object.fromEntries(sources.map((source) => [source, changedPathListing(source).hashing]))).toEqual({
      worktree: "content-hashing",
      index: "content-hashing",
      untracked: "filter-free",
    });
  });

  it("classifies a listing as content-hashing exactly when it is a git diff, with driver suppression", () => {
    for (const source of sources) {
      const { hashing, argv } = changedPathListing(source);
      expect(hashing === "content-hashing").toBe(argv[0] === "diff");
      if (argv[0] === "diff") expect(argv).toEqual(expect.arrayContaining(["--no-textconv", "--no-ext-diff"]));
      expect(argv).toEqual(expect.arrayContaining(["-z", "--"]));
    }
  });

  it("names the staged and unstaged comparisons with their own diff argv", () => {
    expect(changedPathListing("index").argv).toContain("--cached");
    expect(changedPathListing("worktree").argv).not.toContain("--cached");
    expect(changedPathListing("untracked").argv).toEqual(["ls-files", "--others", "--exclude-standard", "-z", "--"]);
  });
});
