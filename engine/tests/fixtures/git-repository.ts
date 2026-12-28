/**
 * Shared Git fixture primitives for suites that build fixture repositories.
 *
 * Run fixture Git through `gitResult` (stdout via `.stdout`) or `git` rather
 * than a private spawn, so the fixture never inherits the developer's global
 * config (`HOME` is the fixture root) or locale. Suites set any identity they
 * rely on in repository config or `-c`, never through the ambient environment.
 *
 * `remediation-index.test.ts` and `remediation-faults.test.ts` each declared
 * their own `git`/`write`/`pathspecContract` — `pathspecContract` byte-for-byte
 * identical, the other two differing only in whether the git result is returned.
 * These decide what the tests believe about determinism (fixed identity, `LC_ALL=C`)
 * and about the literal-NUL pathspec contract; two copies is two chances for one
 * suite to test a subtly different Git than its sibling.
 *
 * Each suite keeps its OWN `fixtureRepository`: they seed genuinely different
 * trees, and that difference is part of what each is testing.
 */

import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { FixedGitPathspecContract } from "../../src/core/remediation-machine";

/**
 * Fixed author and committer dates, for suites whose assertions compare commit
 * SHAs (or packets embedding them) across separate fixture projects: identical
 * trees then always yield identical SHAs, never split by a second boundary.
 */
export const PINNED_COMMIT_DATES: Readonly<Record<string, string>> = Object.freeze({
  GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
  GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
});

/** Real Git, fixed identity and config so the fixture is deterministic. `environment`
 *  adds variables (such as `PINNED_COMMIT_DATES`) but never overrides PATH, HOME or locale. */
export function gitResult(root: string, args: readonly string[], environment: Readonly<Record<string, string>> = {}): SpawnSyncReturns<string> {
  const result = spawnSync("git", [...args], {
    cwd: root,
    encoding: "utf-8",
    env: { ...environment, PATH: process.env["PATH"] ?? "", HOME: root, LC_ALL: "C" },
  });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  return result;
}

export function git(root: string, args: readonly string[], environment: Readonly<Record<string, string>> = {}): void {
  gitResult(root, args, environment);
}

export const headOf = (root: string): string => gitResult(root, ["rev-parse", "HEAD"]).stdout.trim();

export function write(root: string, path: string, contents: string): void {
  const full = join(root, path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, contents);
}

/**
 * A fixture repository at `root` holding exactly `files` (path to contents),
 * every file committed in one commit under the fixed fixture identity. What a
 * suite seeds stays its own; how it is committed lives here once.
 */
export function committedRepository<Root extends string>(root: Root, files: Readonly<Record<string, string>>, message = "fixture"): Root {
  for (const [path, contents] of Object.entries(files)) write(root, path, contents);
  git(root, ["init", "-q"]);
  git(root, ["add", "-A"]);
  git(root, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", message]);
  return root;
}

/** Where the main tree of a repository keeps its Git directory: in it, or elsewhere behind a `.git` file, as a submodule's is. */
export const MAIN_TREE_LAYOUTS = ["in the tree", "a separate Git directory", "a submodule"] as const;

/** A committed repository in the empty directory `home`, its Git directory laid out as `layout` says; the root of its main tree. */
export function repositoryLaidOut(layout: (typeof MAIN_TREE_LAYOUTS)[number], home: string, files: Readonly<Record<string, string>>): string {
  const root = join(home, "main");
  mkdirSync(root);
  committedRepository(root, files);
  if (layout === "in the tree") return root;
  if (layout === "a separate Git directory") {
    git(root, ["init", "-q", "--separate-git-dir", join(home, "elsewhere.git")]);
    return root;
  }
  const outer = join(home, "outer");
  mkdirSync(outer);
  committedRepository(outer, { "outer.txt": "outer\n" });
  git(outer, ["-c", "protocol.file.allow=always", "submodule", "--quiet", "add", root, "inner"]);
  return join(outer, "inner");
}

/**
 * The fixture repository's in-repository runs root, `<root>/runs`, created and
 * ignored. A Run Directory is engine output, never Wave workspace: the Wave
 * completion suite digests the repository's workspace, so a runs root Git can
 * see would change that digest as the run writes, read as unexplained drift.
 * Call it before the initial commit and stage the `.gitignore` it writes.
 */
export function ignoredRunsRoot(root: string): string {
  const runsRoot = join(root, "runs");
  mkdirSync(runsRoot, { recursive: true });
  writeFileSync(join(root, ".gitignore"), "runs/\n");
  return runsRoot;
}

/**
 * A pathspec contract over `paths`, with placeholder digests.
 *
 * The digests are deliberately not real: these suites exercise the STAGING
 * mechanics — literal pathspecs read from a NUL-delimited manifest on stdin —
 * and the digest proofs are `remediation-machine`'s own tests to make.
 */
export function pathspecContract(paths: readonly string[]): FixedGitPathspecContract {
  const bytes = [...Buffer.from(paths.map((path) => `${path}\0`).join(""), "utf-8")];
  return {
    schemaVersion: 1,
    kind: "fixed-git-pathspec-contract",
    globalArgs: ["--literal-pathspecs"],
    pathspecArgs: ["--pathspec-from-file=-", "--pathspec-file-nul"],
    manifest: {
      schemaVersion: 1,
      kind: "literal-nul-path-manifest",
      paths: { paths, digest: "0".repeat(64) },
      bytes,
      byteLength: bytes.length,
      contentDigest: "0".repeat(64),
      digest: "0".repeat(64),
    },
    digest: "0".repeat(64),
  } as unknown as FixedGitPathspecContract;
}
