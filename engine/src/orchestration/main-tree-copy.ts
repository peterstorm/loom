/**
 * Makes a linked worktree hold what the main tree holds, uncommitted work and
 * dependencies included (ADR-0038, ADR-0167). Owner verification, the Change
 * Gate and an attempt's own worktree all start from such a copy.
 *
 * - Every changed, untracked-not-ignored and deleted path that
 *   `git status --porcelain=v2 -z --untracked-files=all` names is copied (or
 *   deleted) exactly. Other worktrees of the repository that lie inside the
 *   main tree, which Git lists as untracked directories, are not its content
 *   and are left out.
 * - `node_modules` are shared by symlink, never copied, and never written
 *   through: the repository root's, the runner cwd's, and that of each
 *   directory Git lists an ignored entry under (a workspace package's own,
 *   issue #265; `sharedNodeModulesDirectories`). One inside a wholly ignored
 *   parent directory is not shared. One the checkout carries from HEAD is
 *   replaced by the link.
 * - A `node_modules` that links a package of this same repository is shared
 *   entry by entry instead, with that package linked to the copy's own source.
 *   Linked whole, it would load the main tree's version of the package.
 * - A copy whose work may install packages gets `node_modules` of its own
 *   (`private`), so the install never writes into the main tree's. The files
 *   are cloned where the filesystem can.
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
import { dirname, join, relative, sep } from "node:path";
import type { RepositoryRelativePath } from "../core/completion-suite";
import { failure, success, type DomainResult } from "../core/orchestration-contract/identity";
import { sharedNodeModulesDirectories } from "../core/owner-verification/node-modules-directories";
import { statusPaths } from "../core/owner-verification/status-paths";
import { parseWorktreeList, type RegisteredWorktree } from "../core/worktree-list";
import { describeCause } from "../utils/describe-cause";
import { GIT_PROBE_OUTPUT_LIMIT, spawnGit } from "../utils/git-execution-policy";
import { describeGitOutcome, gitExitedWith } from "../utils/git-spawn-outcome";
import type { CanonicalRepositoryRoot } from "../utils/workspace-digest";

/** How a copy gets its `node_modules`: `linked` to the main tree's, or a `private` copy of them. */
export type DependencyMode = "linked" | "private";

export type Step<T> = DomainResult<T, string>;

/** A worktree the engine makes or changes runs none of the repository's hooks. */
const NO_HOOKS = ["-c", "core.hooksPath=/dev/null"] as const;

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

/** Make the worktree's `path` exactly what the main tree holds there: its bytes, its link, or nothing. */
function overlayPath(source: string, target: string, path: string): void {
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

function overlay(source: CanonicalRepositoryRoot, target: string): Step<void> {
  const status = git(source, ["status", "--porcelain=v2", "-z", "--untracked-files=all"]);
  if (!status.ok) return status;
  const paths = statusPaths(status.value.toString("utf-8"));
  if (!paths.ok) return paths;
  const worktrees = registeredWorktrees(source);
  if (!worktrees.ok) return worktrees;
  const others = worktrees.value.map(({ path }) => path).filter((path) => path !== source);
  try {
    for (const path of paths.value) {
      if (!others.some((other) => within(other, join(source, path)))) overlayPath(source, target, path);
    }
    return success(undefined);
  } catch (cause) {
    return failure(`overlaying the main tree failed: ${describeCause(cause)}`);
  }
}

// ---------------------------------------------------------------------------
// Dependencies
// ---------------------------------------------------------------------------

/** Remove each shared `node_modules`, never following a link; the problems, empty when every one is gone. */
function unshareAll(shared: readonly string[]): readonly string[] {
  const problems: string[] = [];
  for (const path of shared) {
    try {
      if (lstatSync(path).isSymbolicLink()) unlinkSync(path);
      else rmSync(path, { recursive: true });
    } catch (cause) {
      problems.push(`unlinking ${path} failed: ${describeCause(cause)}`);
    }
  }
  return problems;
}

/** Where in the copy a `node_modules` entry of the main tree points, when it links a package of this same repository; null otherwise. */
function ownPackage(source: string, target: string, entry: string): string | null {
  if (!lstatSync(entry).isSymbolicLink() || !existsSync(entry)) return null;
  const real = realpathSync.native(entry);
  if (real === source || !within(source, real)) return null;
  const path = relative(source, real);
  const copied = join(target, path);
  return path.split(sep).includes("node_modules") || !existsSync(copied) ? null : copied;
}

/** The packages one `node_modules` holds, `@scope/name` included, as paths beneath it. A scope that is itself a link is one entry. */
function packageEntries(nodeModules: string): readonly string[] {
  return readdirSync(nodeModules).flatMap((name) => {
    const entry = join(nodeModules, name);
    return name.startsWith("@") && lstatSync(entry).isDirectory() ? readdirSync(entry).map((child) => join(name, child)) : [name];
  });
}

/** Provide the `node_modules` at `from` as `to`: a copy, one link, or a link per package when it links packages of this repository. */
function provideNodeModules(mode: DependencyMode, source: string, target: string, from: string, to: string): void {
  const entries = packageEntries(from).map((name) => ({ name, own: ownPackage(source, target, join(from, name)) }));
  if (mode === "private") {
    cpSync(from, to, { recursive: true, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE });
    for (const { name, own } of entries) {
      if (own === null) continue;
      unlinkSync(join(to, name));
      symlinkSync(own, join(to, name));
    }
    return;
  }
  if (entries.every(({ own }) => own === null)) {
    symlinkSync(from, to);
    return;
  }
  for (const { name, own } of entries) {
    mkdirSync(dirname(join(to, name)), { recursive: true });
    symlinkSync(own ?? join(from, name), join(to, name));
  }
}

/**
 * Share the `node_modules` of every directory `sharedNodeModulesDirectories`
 * names from the main tree; what this created, for removal. A
 * `node_modules` the checkout itself carries (committed to Git) is replaced,
 * never kept: a test must resolve the main tree's installed packages, not a
 * stale committed subset. A directory whose checkout resolves outside the
 * copy (a committed symlink) is refused before anything is removed, so the
 * replacement can never delete the main tree's dependencies. A refusal or
 * failure removes what was already shared before it returns, so cleanup never
 * depends on the caller.
 */
function shareNodeModules(source: CanonicalRepositoryRoot, target: string, runnerCwd: RepositoryRelativePath, mode: DependencyMode): Step<readonly string[]> {
  const listed = git(source, ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"]);
  if (!listed.ok) return listed;
  const directories = sharedNodeModulesDirectories(listed.value.toString("utf-8"), runnerCwd);
  if (!directories.ok) return directories;
  const shared: string[] = [];
  const withdraw = (detail: string): Step<readonly string[]> => {
    const problems = unshareAll(shared);
    return failure(problems.length === 0 ? detail : `${detail}; ${problems.join("; ")}`);
  };
  try {
    for (const directory of directories.value) {
      const from = join(absolute(source, directory), "node_modules");
      const to = join(absolute(target, directory), "node_modules");
      if (!existsSync(from)) continue;
      mkdirSync(dirname(to), { recursive: true });
      const parent = realpathSync.native(dirname(to));
      if (!within(target, parent)) {
        return withdraw(`sharing node_modules refused: ${directory} resolves to ${parent}, outside the isolated copy`);
      }
      rmSync(to, { recursive: true, force: true });
      shared.push(to);
      provideNodeModules(mode, source, target, from, to);
    }
    return success(shared);
  } catch (cause) {
    return withdraw(`sharing node_modules failed: ${describeCause(cause)}`);
  }
}

// ---------------------------------------------------------------------------
// The copy
// ---------------------------------------------------------------------------

/**
 * Bring `target`, a worktree checked out at the main tree's HEAD, to what the
 * main tree holds; the `node_modules` it shares, for `removeWorktree`.
 */
export function copyMainTree(
  source: CanonicalRepositoryRoot,
  target: string,
  runnerCwd: RepositoryRelativePath,
  dependencies: DependencyMode = "linked",
): Step<readonly string[]> {
  const overlaid = overlay(source, target);
  return overlaid.ok ? shareNodeModules(source, target, runnerCwd, dependencies) : overlaid;
}

/** Remove a worktree: the `node_modules` it shares first (never followed), then Git's registration, locked or not, and the directory. Null when it is gone. */
export function removeWorktree(repositoryRoot: CanonicalRepositoryRoot, directory: string, shared: readonly string[]): string | null {
  const problems = [...unshareAll(shared)];
  const removed = git(repositoryRoot, ["worktree", "remove", "--force", "--force", directory]);
  try {
    rmSync(directory, { recursive: true, force: true });
  } catch (cause) {
    problems.push(`removing ${directory} failed: ${describeCause(cause)}`);
  }
  const pruned = git(repositoryRoot, ["worktree", "prune"]);
  if (!removed.ok && !pruned.ok) problems.push(`${removed.error}; ${pruned.error}`);
  return problems.length === 0 && !existsSync(directory) ? null : problems.join("; ") || `${directory} still exists`;
}
