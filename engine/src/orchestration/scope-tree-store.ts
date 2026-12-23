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
 *   it lacks (`writeScopeTree`), or changes only the paths it is given and
 *   fails rather than delete anything else (`writeLeaves`). Both write only where bytes, link target or executable bit
 *   differ, so they are idempotent and leave an untouched file's mtime alone.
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
  readdirSync,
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
import { worktreeLeaf, worktreeLeafBytes, worktreeVisibleLeafPaths, worktreeVisibleLeaves } from "../utils/git-leaves";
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
type StoredLeaf = Readonly<{ path: string; mode: ScopeTreeMode; bytes: Buffer }>;

/** The leaf at one path: a file's bytes, or a symlink's target text. Null when none is there, a directory included; no link is followed, not even a parent. */
function leafAt(root: string, path: string): StoredLeaf | null {
  const leaf = worktreeLeaf(root, path);
  if (leaf.kind !== "file" && leaf.kind !== "symlink") return null;
  const mode = leaf.kind === "symlink" ? "120000" : worktreeFileMode(lstatSync(leaf.absolute).mode);
  return { path, mode, bytes: worktreeLeafBytes(leaf) };
}

/**
 * The paths of the leaves one scope path holds now. A missing path holds none.
 * A file or symlink is itself, whatever the ignore rules say. A directory
 * holds its Git-visible leaves (`worktreeVisibleLeaves`, the enumerator the
 * declared-artifact baseline hashes a directory by). An index entry the
 * worktree no longer holds contributes nothing. A directory Git lists as one
 * entry, tracked or not (another repository, for example), is refused: its
 * files would be left out.
 */
function leafPathsBelow(root: ResolvedBaseDirectory, scopePath: string): ScopeTreeOutcome<readonly string[]> {
  return atScopePath(scopePath, () => {
    const inspected = inspectRepositoryPath(root, scopePath, SCOPE_LABEL, { allowLeafSymlink: true });
    if (!inspected.exists) return ok([]);
    const stat = lstatSync(inspected.absolute);
    if (stat.isFile() || stat.isSymbolicLink()) return ok([inspected.relative]);
    if (!stat.isDirectory()) throw new Error(`${inspected.relative} is neither a file, a directory nor a symlink`);
    return ok(worktreeVisibleLeaves(root, inspected.relative).flatMap(({ kind, path }) => {
      if (kind === "unsupported") throw new Error(`Git lists the directory ${path} as one entry, a repository of its own for example, so its files cannot be recorded`);
      return kind === "file" || kind === "symlink" ? [path] : [];
    }));
  });
}

/** Store one leaf's bytes as a blob: raw, with no clean filter or line-ending conversion. */
function storeBlob(root: string, leaf: StoredLeaf): ScopeTreeOutcome<ScopeTreeEntry> {
  const stored = git(root, "hash-object", ["hash-object", "-w", "--stdin"], { input: leaf.bytes });
  if (!stored.ok) return stored;
  return ok({ mode: leaf.mode, sha: stored.value.toString("utf-8").trim(), path: leaf.path });
}

/** The tree of `entries`, built in a throwaway index so the user's index is never read or written. */
export function writeTree(root: string, entries: readonly ScopeTreeEntry[]): ScopeTreeOutcome<string> {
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

/** The paths of the leaves the paths of `scope` hold on disk now, each once. */
export function scopeLeafPaths(root: ResolvedBaseDirectory, scope: readonly string[]): ScopeTreeOutcome<readonly string[]> {
  const paths = allOf(scope.map((scopePath) => leafPathsBelow(root, scopePath)));
  return paths.ok ? ok([...new Set(paths.value.flat())]) : paths;
}

/** The leaves at exactly these paths, whatever the ignore rules say, their bytes stored. A path that holds none contributes nothing. */
export function captureLeaves(root: ResolvedBaseDirectory, paths: readonly string[]): ScopeTreeOutcome<readonly ScopeTreeEntry[]> {
  const leaves = allOf(paths.map((path) => atScopePath(path, () => ok(leafAt(root, path)))));
  return leaves.ok ? allOf(leaves.value.flatMap((leaf) => leaf === null ? [] : [storeBlob(root, leaf)])) : leaves;
}

/** The leaves the paths of `scope` hold on disk now, as one tree: its Git name. A missing path has none. */
export function captureScopeTree(root: ResolvedBaseDirectory, scope: readonly string[]): ScopeTreeOutcome<string> {
  const paths = scopeLeafPaths(root, scope);
  if (!paths.ok) return paths;
  const leaves = captureLeaves(root, paths.value);
  return leaves.ok ? writeTree(root, leaves.value) : leaves;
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

/** The refs below `prefix`, which ends in a slash. */
export function scopeTreeRefsBelow(root: ResolvedBaseDirectory, prefix: string): ScopeTreeOutcome<readonly string[]> {
  const refs = git(root, "for-each-ref", ["for-each-ref", "--format=%(refname)", prefix]);
  return refs.ok ? ok(refs.value.toString("utf-8").split("\n").filter((ref) => ref !== "")) : refs;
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

/** The bytes of one leaf the tree holds. */
const readBlob = (root: string, { sha }: ScopeTreeEntry): ScopeTreeOutcome<Buffer> =>
  git(root, "cat-file", ["cat-file", "blob", sha], { maxBuffer: BLOB_OUTPUT_LIMIT });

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
      const blob = readBlob(root, entry);
      if (!blob.ok) return blob;
      ensureParentDirectories(root, scopePath, entry.path);
      writeEntry(root, staging, entry, blob.value);
    }
    return ok(null);
  });
}

/** Run `write` with a new directory in this worktree's Git directory to stage leaves in. */
function staged(root: string, write: (staging: string) => ScopeTreeOutcome<null>): ScopeTreeOutcome<null> {
  const located = git(root, "rev-parse", ["rev-parse", "--absolute-git-dir"]);
  if (!located.ok) return located;
  let staging: string;
  try {
    staging = mkdtempSync(join(located.value.toString("utf-8").replace(/\n$/, ""), "loom-staged-"));
  } catch (error) {
    return failed({ kind: "staging-failed", detail: describeCause(error) });
  }
  try {
    return write(staging);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

/** Make every path of `scope` what `tree` holds. Idempotent. */
export function writeScopeTree(root: ResolvedBaseDirectory, scope: readonly string[], tree: readonly ScopeTreeEntry[]): ScopeTreeOutcome<null> {
  return staged(root, (staging) => {
    const written = allOf(scope.map((scopePath) => writeScopePath(root, staging, scopePath, tree)));
    return written.ok ? ok(null) : written;
  });
}

// ---------------------------------------------------------------------------
// Write single leaves
// ---------------------------------------------------------------------------

/** The first file at or below `path` that is not in `leaving`, or null. A link counts as a file. */
function fileBelow(root: string, path: string, leaving: ReadonlySet<string>): string | null {
  const stat = lstatIfPresent(join(root, path));
  if (stat === null) return null;
  if (!stat.isDirectory()) return leaving.has(path) ? null : path;
  for (const name of readdirSync(join(root, path))) {
    const found = fileBelow(root, `${path}/${name}`, leaving);
    if (found !== null) return found;
  }
  return null;
}

/** What stands where `path` must be written: a file in the place of one of its directories, or one below a directory in its own place. */
function inTheWayOf(root: string, path: string, leaving: ReadonlySet<string>): string | null {
  const segments = path.split("/");
  for (const [depth] of segments.slice(0, -1).entries()) {
    const parent = segments.slice(0, depth + 1).join("/");
    const stat = lstatIfPresent(join(root, parent));
    if (stat === null) return null;
    if (!stat.isDirectory()) return leaving.has(parent) ? null : parent;
  }
  return lstatIfPresent(join(root, path))?.isDirectory() === true ? fileBelow(root, path, leaving) : null;
}

/** The files `writeLeaves` would have to delete to make `paths` what `tree` holds, though none of `paths` names them. It fails while there is one. */
export function filesInTheWay(root: ResolvedBaseDirectory, paths: readonly string[], tree: readonly ScopeTreeEntry[]): ScopeTreeOutcome<readonly string[]> {
  const held = new Set(tree.map(({ path }) => path));
  const leaving = new Set(paths.filter((path) => !held.has(path)));
  const found = allOf(paths.filter((path) => held.has(path)).map((path) => atScopePath(path, () => ok(inTheWayOf(root, path, leaving)))));
  return found.ok ? ok([...new Set(found.value.flatMap((path) => path ?? []))].sort()) : found;
}

/** Remove a directory that holds nothing but directories. One that holds anything else fails, and keeps it. */
function removeEmptyDirectory(directory: string): void {
  for (const name of readdirSync(directory)) {
    const child = join(directory, name);
    if (lstatSync(child).isDirectory()) removeEmptyDirectory(child);
  }
  rmdirSync(directory);
}

/** Write one leaf where nothing but a file, a link or an empty directory may give way. */
function writeLeaf(root: ResolvedBaseDirectory, staging: string, entry: ScopeTreeEntry): ScopeTreeOutcome<null> {
  return atScopePath(entry.path, () => {
    const { absolute } = inspectRepositoryPath(root, entry.path, SCOPE_LABEL, { allowLeafSymlink: true });
    const blob = readBlob(root, entry);
    if (!blob.ok) return blob;
    if (lstatIfPresent(absolute)?.isDirectory() === true) removeEmptyDirectory(absolute);
    mkdirSync(dirname(absolute), { recursive: true });
    writeEntry(root, staging, entry, blob.value);
    return ok(null);
  });
}

/**
 * Make exactly `paths` what `tree` holds: remove those it lacks, then write
 * the others. A path outside every path of `scope` is refused before anything
 * is changed. Unlike `writeScopeTree` it removes no other file, not even an
 * ignored one in the way of a write (`filesInTheWay`); that write fails
 * instead. Directories a removal empties go, as there. Idempotent.
 */
export function writeLeaves(
  root: ResolvedBaseDirectory,
  { scope, paths, tree }: Readonly<{ scope: readonly string[]; paths: readonly string[]; tree: readonly ScopeTreeEntry[] }>,
): ScopeTreeOutcome<null> {
  const scopes = allOf(scope.map((raw) => atScopePath(raw, () => ok(inspectRepositoryPath(root, raw, SCOPE_LABEL, { allowLeafSymlink: true }).relative))));
  if (!scopes.ok) return scopes;
  const scoped = allOf(paths.map((path) => {
    const scopePath = scopes.value.find((candidate) => withinScopePath(candidate, path));
    return scopePath === undefined ? failed({ kind: "scope-path-failed", path, detail: "it is outside the scope that may be written" }) : ok({ path, scopePath });
  }));
  if (!scoped.ok) return scoped;
  const wanted = new Map(tree.map((entry) => [entry.path, entry] as const));
  return staged(root, (staging) => {
    const removed = allOf(scoped.value.filter(({ path }) => !wanted.has(path)).map(({ path, scopePath }) => atScopePath(path, () => {
      inspectRepositoryPath(root, path, SCOPE_LABEL, { allowLeafSymlink: true });
      removeLeaf(root, scopePath, path, scopeTreeEntriesUnder(tree, scopePath).length === 0);
      return ok(null);
    })));
    if (!removed.ok) return removed;
    const written = allOf(paths.flatMap((path) => wanted.get(path) ?? []).map((entry) => writeLeaf(root, staging, entry)));
    return written.ok ? ok(null) : written;
  });
}
