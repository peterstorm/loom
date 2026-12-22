/**
 * Reads and writes a set of repository paths as one Git tree
 * (`core/scope-tree.ts`).
 *
 * - **Capture** hashes every scope leaf into the object store
 *   (`hash-object -w --stdin`: raw bytes, no clean filter) and builds the tree
 *   in a throwaway index (`update-index --index-info`, `write-tree`). The
 *   user's index and worktree are never touched. A scope path is read from
 *   disk whatever the ignore rules say (it is declared scope); a scope DIRECTORY contributes its Git-visible leaves,
 *   exactly the leaves the declared-artifact baseline hashes for it, so
 *   "restored" and "equal to the attempt baseline" agree.
 * - **Write** makes every scope path what the tree holds, and removes what
 *   it lacks. It writes only where bytes, link target or executable bit
 *   differ, so it is idempotent and leaves an untouched file's mtime alone.
 *   Each leaf is staged in the Git directory and renamed into place, so a
 *   crash leaves it as it was, as the tree has it, or absent where a directory
 *   had to make way; never half written. Where the Git directory is on
 *   another filesystem the leaf is staged beside its place instead, and a
 *   crash can leave that file (`.loom-staged-leaf`) behind.
 * - A ref keeps a captured tree from being collected.
 *
 * Every Git child runs under the one execution policy (`spawnGit`); the ref
 * writes additionally run with no hooks directory, so an engine-internal ref
 * never fires a repository's reference-transaction hook. Every expected
 * failure is a `ScopeTreeFailure` value. The worktrees of one repository share
 * its object store, so a tree captured in one can be written into another.
 *
 * Limit: Git stores no empty directory. A scope directory that was empty at
 * capture is indistinguishable from a missing one, so writing the tree back
 * removes it when something has filled it since.
 */
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  type Stats,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  parseScopeTree,
  restoredFilePermissions,
  scopeTreeEntriesUnder,
  scopeTreeIndexInfo,
  withinScopePath,
  worktreeFileMode,
  type ScopeTreeEntry,
  type ScopeTreeFailure,
  type ScopeTreeMode,
  type ScopeTreeRef,
} from "../core/scope-tree";
import type { DomainResult } from "../core/orchestration-contract";
import { describeCause } from "../utils/describe-cause";
import { GIT_PROBE_OUTPUT_LIMIT, NO_HOOKS, spawnGit, type SpawnGitRun } from "../utils/git-execution-policy";
import { worktreeVisibleLeafPaths } from "../utils/git-leaves";
import { describeGitOutcome, gitCleanNegative, gitExitedWith, gitStdoutText } from "../utils/git-spawn-outcome";
import { inspectRepositoryPath } from "../utils/repository-path";
import type { ResolvedBaseDirectory } from "../utils/no-follow-fs";

/** One operation's value, or why it failed. */
export type ScopeTreeOutcome<T> = DomainResult<T, ScopeTreeFailure>;

const ok = <T>(value: T): ScopeTreeOutcome<T> => ({ ok: true, value });
const failed = (error: ScopeTreeFailure): ScopeTreeOutcome<never> => ({ ok: false, error });

/** One blob's budget: a scope file, read back whole. */
const BLOB_OUTPUT_LIMIT = 100 * 1024 * 1024;

/** Where a leaf is staged beside its place, when the Git directory is on another filesystem. */
const STAGED_BESIDE = ".loom-staged-leaf";

const SCOPE_LABEL = "scope path";

/** One Git command that must exit 0: its stdout, or the failure naming it. */
function git(root: string, command: string, args: readonly string[], run: Partial<SpawnGitRun> = {}): ScopeTreeOutcome<Buffer> {
  const outcome = spawnGit(args, { cwd: root, maxBuffer: GIT_PROBE_OUTPUT_LIMIT, ...run });
  return gitExitedWith(outcome, [0])
    ? ok(outcome.stdout)
    : failed({ kind: "git-failed", command, detail: describeGitOutcome(outcome) });
}

/** A filesystem step at one scope path: a throw becomes that path's failure. */
function atScopePath<T>(path: string, step: () => ScopeTreeOutcome<T>): ScopeTreeOutcome<T> {
  try {
    return step();
  } catch (error) {
    return failed({ kind: "scope-path-failed", path, detail: describeCause(error) });
  }
}

/** Every result's value in order, or the first failure. */
function allOf<T>(results: readonly ScopeTreeOutcome<T>[]): ScopeTreeOutcome<readonly T[]> {
  const failure = results.find((result) => !result.ok);
  if (failure !== undefined && !failure.ok) return failure;
  return ok(results.flatMap((result) => (result.ok ? [result.value] : [])));
}

/** The node at `path` without following a link, or null when none is there:
 *  the path is missing, or a parent of it is no directory (an index entry
 *  behind a file that took its directory's place). */
function lstatIfPresent(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch (error) {
    const code = errorCodeOf(error);
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw error;
  }
}

/** The system error code a filesystem throw carries, or null when it carries none. */
const errorCodeOf = (error: unknown): unknown =>
  error !== null && typeof error === "object" && "code" in error ? error.code : null;

// ---------------------------------------------------------------------------
// Capture
// ---------------------------------------------------------------------------

/** One leaf to store: its path, its Git mode and the bytes Git stores for it. */
type WorktreeLeaf = Readonly<{ path: string; mode: ScopeTreeMode; bytes: Buffer }>;

/** The leaf at one present path: a file's bytes, or a symlink's target text (never followed). */
function leafAt(root: string, path: string): WorktreeLeaf | null {
  const absolute = join(root, path);
  const stat = lstatIfPresent(absolute);
  if (stat === null) return null;
  if (stat.isSymbolicLink()) return { path, mode: "120000", bytes: readlinkSync(absolute, { encoding: "buffer" }) };
  if (stat.isFile()) return { path, mode: worktreeFileMode(stat.mode), bytes: readFileSync(absolute) };
  throw new Error(`${path} is neither a file nor a symlink`);
}

/**
 * The leaves one scope path holds now. A missing path holds none. A file or
 * symlink is itself, whatever the ignore rules say. A directory holds its
 * Git-visible leaves (`worktreeVisibleLeafPaths`, the enumerator the
 * declared-artifact baseline hashes a directory by); an index entry the
 * worktree no longer holds has no bytes and contributes nothing.
 */
function scopeLeaves(root: ResolvedBaseDirectory, scopePath: string): ScopeTreeOutcome<readonly WorktreeLeaf[]> {
  return atScopePath(scopePath, () => {
    const inspected = inspectRepositoryPath(root, scopePath, SCOPE_LABEL, { allowLeafSymlink: true });
    if (!inspected.exists) return ok([]);
    const paths = lstatSync(inspected.absolute).isDirectory()
      ? worktreeVisibleLeafPaths(root, inspected.relative).filter((path) => !path.endsWith("/"))
      : [inspected.relative];
    return ok(paths.flatMap((path) => {
      const leaf = leafAt(root, path);
      return leaf === null ? [] : [leaf];
    }));
  });
}

/** Store one leaf's bytes as a blob: raw, with no clean filter or line-ending conversion. */
function storeBlob(root: string, leaf: WorktreeLeaf): ScopeTreeOutcome<ScopeTreeEntry> {
  const stored = git(root, "hash-object", ["hash-object", "-w", "--stdin"], { input: leaf.bytes });
  if (!stored.ok) return stored;
  return ok({ mode: leaf.mode, sha: stored.value.toString("utf-8").trim(), path: leaf.path });
}

/** The tree of `entries`, built in a throwaway index so the user's index is never read or written. */
function writeTree(root: string, entries: readonly ScopeTreeEntry[]): ScopeTreeOutcome<string> {
  let directory: string;
  try {
    directory = mkdtempSync(join(tmpdir(), "loom-scope-index-"));
  } catch (error) {
    return failed({ kind: "staging-failed", detail: describeCause(error) });
  }
  try {
    const location = { GIT_INDEX_FILE: join(directory, "index") };
    // Git reads a missing index as an empty one, so an empty tree stages nothing.
    const staged = entries.length === 0
      ? ok(Buffer.alloc(0))
      : git(root, "update-index", ["update-index", "-z", "--index-info"], { location, input: Buffer.from(scopeTreeIndexInfo(entries), "utf-8") });
    if (!staged.ok) return staged;
    const tree = git(root, "write-tree", ["write-tree"], { location });
    return tree.ok ? ok(tree.value.toString("utf-8").trim()) : tree;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

/** The leaves the paths of `scope` hold on disk now, their bytes stored. A missing path has none. */
export function captureScopeLeaves(root: ResolvedBaseDirectory, scope: readonly string[]): ScopeTreeOutcome<readonly ScopeTreeEntry[]> {
  const leaves = allOf(scope.map((scopePath) => scopeLeaves(root, scopePath)));
  if (!leaves.ok) return leaves;
  const distinct = [...new Map(leaves.value.flat().map((leaf) => [leaf.path, leaf] as const)).values()];
  return allOf(distinct.map((leaf) => storeBlob(root, leaf)));
}

/** The same leaves as one tree: its Git name. */
export function captureScopeTree(root: ResolvedBaseDirectory, scope: readonly string[]): ScopeTreeOutcome<string> {
  const entries = captureScopeLeaves(root, scope);
  return entries.ok ? writeTree(root, entries.value) : entries;
}

/** Point `ref` at `tree`, replacing what it held. */
export function keepScopeTree(root: ResolvedBaseDirectory, ref: ScopeTreeRef, tree: string): ScopeTreeOutcome<null> {
  const pointed = git(root, "update-ref", [...NO_HOOKS, "update-ref", ref, tree]);
  return pointed.ok ? ok(null) : pointed;
}

/** Delete `ref`. Deleting one that does not exist exits 0, so a repeated call is no failure. */
export function forgetScopeTree(root: ResolvedBaseDirectory, ref: ScopeTreeRef): ScopeTreeOutcome<null> {
  const deleted = git(root, "update-ref", [...NO_HOOKS, "update-ref", "-d", ref]);
  return deleted.ok ? ok(null) : deleted;
}

// ---------------------------------------------------------------------------
// Read and write back
// ---------------------------------------------------------------------------

/** The leaves of the tree `name` (a ref or a tree) names, or null when it names none. */
export function readScopeTree(root: ResolvedBaseDirectory, name: string): ScopeTreeOutcome<readonly ScopeTreeEntry[] | null> {
  const resolved = spawnGit(["rev-parse", "--verify", "--quiet", `${name}^{tree}`], { cwd: root, maxBuffer: GIT_PROBE_OUTPUT_LIMIT });
  if (gitCleanNegative(resolved)) return ok(null);
  if (!gitExitedWith(resolved, [0])) return failed({ kind: "git-failed", command: "rev-parse", detail: describeGitOutcome(resolved) });
  const listing = git(root, "ls-tree", ["ls-tree", "-r", "-z", gitStdoutText(resolved).trim()], { maxBuffer: BLOB_OUTPUT_LIMIT });
  if (!listing.ok) return listing;
  const parsed = parseScopeTree(listing.value.toString("utf-8"));
  return parsed.ok ? ok(parsed.value) : failed({ kind: "git-failed", command: "ls-tree", detail: parsed.error });
}

/** The present leaves at or below one scope path: what a write may have to remove. */
function presentLeafPaths(root: string, scopePath: string, exists: boolean): readonly string[] {
  if (!exists) return [];
  if (!lstatSync(join(root, scopePath)).isDirectory()) return [scopePath];
  return worktreeVisibleLeafPaths(root, scopePath)
    .filter((path) => !path.endsWith("/") && lstatIfPresent(join(root, path)) !== null);
}

/**
 * Remove one leaf the tree lacks, then every directory it leaves empty
 * below the scope path — and the scope path itself when the tree holds
 * nothing there, so a directory made since the capture is gone again. The walk
 * up ends at the first directory that still holds something (`ENOTEMPTY`, or
 * `EEXIST` where the platform reports it so) or is already gone; any other
 * failure to remove one is thrown, and becomes this scope path's failure.
 */
function removeLeaf(root: string, scopePath: string, leaf: string, removeScopeDirectory: boolean): void {
  rmSync(join(root, leaf), { force: true });
  let directory = dirname(leaf);
  while (withinScopePath(scopePath, directory) && (directory !== scopePath || removeScopeDirectory)) {
    try {
      rmdirSync(join(root, directory));
    } catch (error) {
      const code = errorCodeOf(error);
      if (code === "ENOTEMPTY" || code === "EEXIST" || code === "ENOENT") return;
      throw error;
    }
    directory = dirname(directory);
  }
}

/**
 * Make every parent of `path` a real directory. A parent at or below the
 * scope path that is a file or a link is within the Task's declared scope and
 * is replaced; one above the scope path is not this Task's to change.
 */
function ensureParentDirectories(root: string, scopePath: string, path: string): void {
  const segments = path.split("/").slice(0, -1);
  let parent = "";
  for (const segment of segments) {
    parent = parent === "" ? segment : `${parent}/${segment}`;
    const absolute = join(root, parent);
    const stat = lstatIfPresent(absolute);
    if (stat?.isDirectory() === true) continue;
    if (stat !== null) {
      if (!withinScopePath(scopePath, parent)) throw new Error(`parent ${parent} is not a directory`);
      rmSync(absolute, { recursive: true, force: true });
    }
    mkdirSync(absolute);
  }
}

/** Create one leaf at `path`, where nothing is. */
function createLeaf(path: string, entry: ScopeTreeEntry, bytes: Buffer, permissions: number | null): void {
  if (entry.mode === "120000") {
    symlinkSync(bytes, path);
    return;
  }
  writeFileSync(path, bytes);
  chmodSync(path, restoredFilePermissions(permissions ?? lstatSync(path).mode & 0o777, entry.mode === "100755"));
}

/** Create one leaf at `staged` and rename it to `path`, replacing a file or a link itself, never a link's target. */
function placeLeaf(staged: string, path: string, entry: ScopeTreeEntry, bytes: Buffer, permissions: number | null): void {
  rmSync(staged, { force: true });
  try {
    createLeaf(staged, entry, bytes, permissions);
    renameSync(staged, path);
  } catch (error) {
    rmSync(staged, { force: true });
    throw error;
  }
}

/** Write one leaf back, touching the path only where it differs. */
function writeEntry(root: string, staging: string, entry: ScopeTreeEntry, bytes: Buffer): void {
  const absolute = join(root, entry.path);
  const stat = lstatIfPresent(absolute);
  const permissions = stat?.isFile() === true ? stat.mode & 0o777 : null;
  if (entry.mode === "120000") {
    if (stat?.isSymbolicLink() === true && readlinkSync(absolute, { encoding: "buffer" }).equals(bytes)) return;
  } else if (permissions !== null && readFileSync(absolute).equals(bytes)) {
    const wanted = restoredFilePermissions(permissions, entry.mode === "100755");
    if (wanted !== permissions) chmodSync(absolute, wanted);
    return;
  }
  // Only a directory must go first: a rename replaces anything else.
  if (stat?.isDirectory() === true) rmSync(absolute, { recursive: true, force: true });
  try {
    placeLeaf(join(staging, "leaf"), absolute, entry, bytes, permissions);
  } catch (error) {
    if (errorCodeOf(error) !== "EXDEV") throw error;
    placeLeaf(join(dirname(absolute), STAGED_BESIDE), absolute, entry, bytes, permissions);
  }
}

/** Make one scope path what the tree holds: remove what it lacks, write back what it has. */
function writeScopePath(root: ResolvedBaseDirectory, staging: string, rawScopePath: string, tree: readonly ScopeTreeEntry[]): ScopeTreeOutcome<null> {
  return atScopePath(rawScopePath, () => {
    const inspected = inspectRepositoryPath(root, rawScopePath, SCOPE_LABEL, { allowLeafSymlink: true });
    const scopePath = inspected.relative;
    const wanted = scopeTreeEntriesUnder(tree, scopePath);
    const kept = new Set(wanted.map(({ path }) => path));
    for (const leaf of presentLeafPaths(root, scopePath, inspected.exists)) {
      if (!kept.has(leaf)) removeLeaf(root, scopePath, leaf, wanted.length === 0);
    }
    for (const entry of wanted) {
      const blob = git(root, "cat-file", ["cat-file", "blob", entry.sha], { maxBuffer: BLOB_OUTPUT_LIMIT });
      if (!blob.ok) return blob;
      ensureParentDirectories(root, scopePath, entry.path);
      writeEntry(root, staging, entry, blob.value);
    }
    return ok(null);
  });
}

/** A new directory in this worktree's Git directory, to stage leaves in. */
function stagingDirectory(root: string): ScopeTreeOutcome<string> {
  const located = git(root, "rev-parse", ["rev-parse", "--absolute-git-dir"]);
  if (!located.ok) return located;
  try {
    return ok(mkdtempSync(join(located.value.toString("utf-8").replace(/\n$/, ""), "loom-staged-")));
  } catch (error) {
    return failed({ kind: "staging-failed", detail: describeCause(error) });
  }
}

/** Make every path of `scope` what `tree` holds. Idempotent. */
export function writeScopeTree(root: ResolvedBaseDirectory, scope: readonly string[], tree: readonly ScopeTreeEntry[]): ScopeTreeOutcome<null> {
  const staging = stagingDirectory(root);
  if (!staging.ok) return staging;
  try {
    const written = allOf(scope.map((scopePath) => writeScopePath(root, staging.value, scopePath, tree)));
    return written.ok ? ok(null) : written;
  } finally {
    rmSync(staging.value, { recursive: true, force: true });
  }
}
