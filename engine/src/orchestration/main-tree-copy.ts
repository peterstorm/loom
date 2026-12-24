/**
 * Makes a linked worktree hold what the main tree holds, uncommitted work and
 * dependencies included (ADR-0038, ADR-0167). Owner verification, the Change
 * Gate and an attempt's own worktree all start from such a copy.
 *
 * - Every changed, untracked-not-ignored and deleted path that
 *   `git status --porcelain=v2 -z --untracked-files=all` names is copied (or
 *   deleted) exactly. Other worktrees of the repository that lie inside the
 *   main tree, which Git lists as untracked directories, are not its content
 *   and are left out. So is the State File with its lock: a copy would be a
 *   second graph, out of date at once.
 * - Dependencies: the `node_modules` of the repository root, of the runner
 *   cwd, and of each directory Git lists an ignored entry under (a workspace
 *   package's own, issue #265; `sharedNodeModulesDirectories`). One inside a
 *   wholly ignored parent directory is left out. One the checkout carries from
 *   HEAD is replaced.
 * - A `linked` copy gets a directory with a symlink per package, not one link
 *   to the whole: an ignore rule for the directory does not match a link, and
 *   Git would take the link for the copy's own work. A package of this same
 *   repository is linked to the copy's own source; through the main tree's
 *   link it would load the main tree's version.
 * - A copy whose work may install packages gets the files themselves
 *   (`private`), so the install never writes into the main tree's. They are
 *   cloned where the filesystem can.
 *
 * Every failure is returned as text; the caller names the operation.
 */
import {
  constants,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
} from "node:fs";
import { basename, dirname, join, relative, sep } from "node:path";
import { orAbsent } from "../attempt-record";
import type { RepositoryRelativePath } from "../core/completion-suite";
import { isStateFilePath } from "../core/engine-runtime-paths";
import { failure, success, type DomainResult } from "../core/orchestration-contract/identity";
import { sharedNodeModulesDirectories } from "../core/owner-verification/node-modules-directories";
import { statusPaths } from "../core/owner-verification/status-paths";
import { parseWorktreeList, type RegisteredWorktree } from "../core/worktree-list";
import { describeCause } from "../utils/describe-cause";
import { GIT_PROBE_OUTPUT_LIMIT, NO_HOOKS, spawnGit } from "../utils/git-execution-policy";
import { describeGitOutcome, gitExitedWith } from "../utils/git-spawn-outcome";
import type { CanonicalRepositoryRoot } from "../utils/workspace-digest";

/** How a copy gets its `node_modules`: `linked` to the main tree's, or a `private` copy of them. */
export type DependencyMode = "linked" | "private";

export type Step<T> = DomainResult<T, string>;

/** One policy-bound, hook-free Git command in `cwd`: its stdout, or why it failed. */
export function git(cwd: string, args: readonly string[]): Step<Buffer> {
  const outcome = spawnGit(["-C", cwd, ...NO_HOOKS, ...args], { maxBuffer: GIT_PROBE_OUTPUT_LIMIT * 64 });
  return gitExitedWith(outcome, [0])
    ? success(outcome.stdout)
    : failure(`git ${args[0] ?? ""} ${describeGitOutcome(outcome)}`);
}

/** A repository-relative path beneath `root`. */
export const absolute = (root: string, path: string): string => (path === "." ? root : join(root, ...path.split("/")));

/** Whether `path` is `directory` or lies below it. Both are absolute. */
const within = (directory: string, path: string): boolean => path === directory || path.startsWith(`${directory}${sep}`);

/** Every worktree registered in the repository, the main one first. */
export function registeredWorktrees(repositoryRoot: string): Step<readonly RegisteredWorktree[]> {
  const listed = git(repositoryRoot, ["worktree", "list", "--porcelain", "-z"]);
  return listed.ok ? success(parseWorktreeList(listed.value.toString("utf-8"))) : listed;
}

// ---------------------------------------------------------------------------
// The overlay: every path the main tree differs from HEAD in
// ---------------------------------------------------------------------------

/** Make the worktree's `path` exactly what the main tree holds there: its bytes, its link, or nothing. Throws when it cannot. */
export function copyPath(source: string, target: string, path: string): void {
  const trimmed = path.endsWith("/") ? path.slice(0, -1) : path;
  const from = absolute(source, trimmed);
  const to = absolute(target, trimmed);
  rmSync(to, { recursive: true, force: true });
  let stat;
  try {
    stat = lstatSync(from);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return;
    throw cause;
  }
  mkdirSync(dirname(to), { recursive: true });
  if (stat.isSymbolicLink()) symlinkSync(readlinkSync(from), to);
  else if (stat.isDirectory()) cpSync(from, to, { recursive: true, verbatimSymlinks: true });
  else if (stat.isFile()) copyFileSync(from, to);
  else throw new Error(`${trimmed} is neither a file, a directory nor a symlink`);
}

/** Where in `source` the State File is, however it was named, or null when none is in use or its directory is not there. */
function statePathIn(source: CanonicalRepositoryRoot, stateFile: string | null): string | null {
  const directory = stateFile === null ? null : orAbsent(() => realpathSync.native(dirname(stateFile)));
  return stateFile === null || directory === null ? null : relative(source, join(directory, basename(stateFile))).split(sep).join("/");
}

function overlay(source: CanonicalRepositoryRoot, target: string, stateFile: string | null): Step<void> {
  const status = git(source, ["status", "--porcelain=v2", "-z", "--untracked-files=all"]);
  if (!status.ok) return status;
  const paths = statusPaths(status.value.toString("utf-8"));
  if (!paths.ok) return paths;
  const worktrees = registeredWorktrees(source);
  if (!worktrees.ok) return worktrees;
  // A worktree that contains the source, as the main checkout does one below it, leaves nothing out.
  const nested = worktrees.value.map(({ path }) => path).filter((path) => path !== source && within(source, path));
  try {
    const statePath = statePathIn(source, stateFile);
    for (const path of paths.value.filter((changed) => !isStateFilePath(changed, statePath))) {
      if (!nested.some((other) => within(other, join(source, path)))) copyPath(source, target, path);
    }
    return success(undefined);
  } catch (cause) {
    return failure(`overlaying the main tree failed: ${describeCause(cause)}`);
  }
}

// ---------------------------------------------------------------------------
// Dependencies
// ---------------------------------------------------------------------------

/** Where in the copy a `node_modules` entry of the main tree points, when it links a package of this same repository, its root included; null otherwise. */
function ownPackage(source: string, target: string, entry: string): string | null {
  if (!lstatSync(entry).isSymbolicLink() || !existsSync(entry)) return null;
  const real = realpathSync.native(entry);
  if (!within(source, real)) return null;
  const path = relative(source, real);
  const copied = join(target, path);
  return path.split(sep).includes("node_modules") || !existsSync(copied) ? null : copied;
}

/** The dot-directories of a `node_modules` that hold what a package manager installed. Any other is taken for a tool's cache: linked, two trees would write the same one, or fail to where the main tree is read-only. A dot-file is a package manager's own record. */
const INSTALLED_DOT_DIRECTORIES: ReadonlySet<string> = new Set([".bin", ".bun", ".pnpm", ".prisma", ".store"]);

/** The packages one `node_modules` holds, `@scope/name` included, as paths beneath it. A scope that is itself a link is one entry. */
function packageEntries(nodeModules: string): readonly string[] {
  return readdirSync(nodeModules, { withFileTypes: true }).flatMap((entry) => {
    const { name } = entry;
    if (!entry.isDirectory()) return [name];
    if (name.startsWith("@")) return readdirSync(join(nodeModules, name)).map((child) => join(name, child));
    return !name.startsWith(".") || INSTALLED_DOT_DIRECTORIES.has(name) ? [name] : [];
  });
}

/** Provide the `node_modules` at `from` as the directory `to`, where nothing is: its files, or a link per package. */
function provideNodeModules(mode: DependencyMode, source: string, target: string, from: string, to: string): void {
  const entries = packageEntries(from).map((name) => ({ name, own: ownPackage(source, target, join(from, name)) }));
  if (mode === "private") {
    // The directory itself, when `from` is a link: a copied link would hand the install the main tree's.
    cpSync(realpathSync.native(from), to, { recursive: true, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE });
    for (const { name, own } of entries) {
      if (own === null) continue;
      unlinkSync(join(to, name));
      symlinkSync(own, join(to, name));
    }
    return;
  }
  for (const { name, own } of entries) {
    mkdirSync(dirname(join(to, name)), { recursive: true });
    symlinkSync(own ?? join(from, name), join(to, name));
  }
}

/**
 * Share the `node_modules` of every directory `sharedNodeModulesDirectories`
 * names from the main tree. A
 * `node_modules` the checkout itself carries (committed to Git) is replaced,
 * never kept: a test must resolve the main tree's installed packages, not a
 * stale committed subset. A directory whose checkout resolves outside the
 * copy (a committed symlink) is refused before anything is removed, so the
 * replacement can never delete the main tree's dependencies.
 */
function shareNodeModules(source: CanonicalRepositoryRoot, target: string, runnerCwd: RepositoryRelativePath, mode: DependencyMode): Step<void> {
  const listed = git(source, ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"]);
  if (!listed.ok) return listed;
  const directories = sharedNodeModulesDirectories(listed.value.toString("utf-8"), runnerCwd);
  if (!directories.ok) return directories;
  try {
    for (const directory of directories.value) {
      const from = join(absolute(source, directory), "node_modules");
      const to = join(absolute(target, directory), "node_modules");
      if (!existsSync(from)) continue;
      mkdirSync(dirname(to), { recursive: true });
      const parent = realpathSync.native(dirname(to));
      if (!within(target, parent)) {
        return failure(`sharing node_modules refused: ${directory} resolves to ${parent}, outside the isolated copy`);
      }
      rmSync(to, { recursive: true, force: true });
      provideNodeModules(mode, source, target, from, to);
    }
    return success(undefined);
  } catch (cause) {
    return failure(`sharing node_modules failed: ${describeCause(cause)}`);
  }
}

// ---------------------------------------------------------------------------
// The copy
// ---------------------------------------------------------------------------

/**
 * Bring `target`, a worktree checked out at the main tree's HEAD, to what the
 * main tree holds. After a failure it is part-way there: remove it, or check it
 * out again and start over. `stateFile` is the State File in use, or null when
 * the copy serves none: it may be kept elsewhere than where one is looked for.
 */
export function copyMainTree(
  source: CanonicalRepositoryRoot,
  target: string,
  stateFile: string | null,
  runnerCwd: RepositoryRelativePath,
  dependencies: DependencyMode = "linked",
): Step<void> {
  const overlaid = overlay(source, target, stateFile);
  return overlaid.ok ? shareNodeModules(source, target, runnerCwd, dependencies) : overlaid;
}

/**
 * Remove a worktree, locked or not; null when it is gone. The directory goes
 * first, its links never followed: Git drops its record of a worktree even
 * when it could not delete all of it, and with the record goes the lock that
 * names what is left. A directory that was never registered is no problem.
 */
export function removeWorktree(repositoryRoot: CanonicalRepositoryRoot, directory: string): string | null {
  try {
    rmSync(directory, { recursive: true, force: true });
  } catch (cause) {
    return `removing ${directory} failed: ${describeCause(cause)}`;
  }
  const removed = git(repositoryRoot, ["worktree", "remove", "--force", "--force", directory]);
  if (removed.ok) return null;
  const left = registeredWorktrees(repositoryRoot);
  return left.ok && !left.value.some(({ path }) => path === directory) ? null : removed.error;
}
