/**
 * The isolated workspace owner verification mutates (AD-8; FR-015, FR-016,
 * AS-016, AS-017). Every effect of mutant isolation lives here, and nothing
 * here decides an outcome:
 *
 * - `git worktree add --detach <mkdtemp> HEAD`, outside the repository, so the
 *   worktree shares the object store and costs one checkout.
 * - The reviewed workspace's uncommitted state and dependencies are brought
 *   into it (`main-tree-copy.ts`), so the matrix test runs against the Wave's
 *   bytes.
 * - `runWithOwner` rewrites only the owner file, deletes the runners' stale
 *   reports and makes sure their directories exist (an ignored report directory
 *   is never overlaid), runs, and restores the owner's original bytes afterwards, even
 *   when the run throws; a restore that fails after a throwing run keeps the
 *   run's throw as the cause.
 * - The worktree is removed (`removeWorktree`), whatever the use did, and also
 *   when a signal ends the engine call during it (`call-end.ts`).
 *
 * Setup and removal failures are the named `worktree-failed` infrastructure
 * failure, returned as data; a throw from the use itself is rethrown after the
 * worktree is removed, so the caller decides what it means. When that removal
 * fails too, the rethrown error names both, with the use's throw as its
 * `cause`, so a leaked worktree is never silent.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { failure, success, type DomainResult, type NonEmpty } from "../core/orchestration-contract/identity";
import type { OwnerInfrastructureFailure } from "../core/owner-verification/types";
import type { RepositoryRelativePath } from "../core/completion-suite";
import type { ReviewPath } from "../core/review-packet";
import { describeCause } from "../utils/describe-cause";
import { ensureDirectoryNoFollow, removeRunRegularFileNoFollow } from "../utils/no-follow-fs";
import { parseCanonicalRepositoryRoot, type CanonicalRepositoryRoot } from "../utils/workspace-digest";
import { CALL_END } from "./call-end";
import { absolute, copyMainTree, git, removeWorktree } from "./main-tree-copy";

/**
 * What one isolated workspace is for: the real workspace, the one file a
 * mutant rewrites, the reports its runs may leave, and the runner's cwd. Every path is already
 * parsed repository-relative (`ReviewPath`), so no spec names a path outside
 * the worktree.
 */
export type MutationWorkspaceSpec = Readonly<{
  /** The real, reviewed workspace. It is only ever read. */
  repositoryRoot: CanonicalRepositoryRoot;
  /** The only file a run rewrites. */
  ownerPath: ReviewPath;
  /** The report of each runner used here. All are deleted before every run, so a stale one can never be read as this run's. */
  reportPaths: NonEmpty<ReviewPath>;
  /** The runner's cwd, or "."; its `node_modules` is shared beside the root's and the listed packages'. */
  runnerCwd: RepositoryRelativePath;
}>;

/** The owner bytes one run sees: the Wave's own (the baseline), or a mutant's text. */
export type OwnerVariant =
  | Readonly<{ kind: "baseline" }>
  | Readonly<{ kind: "mutant"; text: string }>;

export type MutationWorkspace = Readonly<{
  /** The worktree's canonical root: where the runner's cwd and report resolve. */
  root: CanonicalRepositoryRoot;
  /**
   * One run with the owner's bytes as `owner` says (a mutant's text, or the
   * Wave's own for the baseline), the reports deleted first, and the owner's
   * original bytes restored afterwards, even when `execute` throws.
   */
  runWithOwner: <R>(owner: OwnerVariant, execute: (root: CanonicalRepositoryRoot) => Promise<R>) => Promise<R>;
}>;

const worktreeFailed = (detail: string): OwnerInfrastructureFailure => ({ kind: "worktree-failed", detail });

// ---------------------------------------------------------------------------
// Opening and removing the worktree
// ---------------------------------------------------------------------------

type OpenedBase = Readonly<{ directory: string; root: CanonicalRepositoryRoot }>;
type Opened = Readonly<{ directory: string; workspace: MutationWorkspace }>;

/** A generic detached worktree of one repository root, with its dirty bytes overlaid and node_modules shared. */
export type IsolatedWorktreeSpec = Readonly<{
  repositoryRoot: CanonicalRepositoryRoot;
  runnerCwd: RepositoryRelativePath;
}>;

/**
 * Rethrow `cause`, a run's own throw, after restoring the owner. When the
 * restore throws too, the rethrown error names both and keeps `cause` as its
 * cause, as `withMutationWorkspace` does for a failed removal.
 */
function restoreAndRethrow(restore: () => void, cause: unknown): never {
  try {
    restore();
  } catch (restoreFailure) {
    throw new Error(`${describeCause(cause)}; the owner's original bytes could not be restored afterwards: ${describeCause(restoreFailure)}`, { cause });
  }
  throw cause;
}

function workspaceAt(root: CanonicalRepositoryRoot, ownerPath: ReviewPath, reportPaths: NonEmpty<ReviewPath>): MutationWorkspace {
  const owner = absolute(root, ownerPath);
  const reports = reportPaths.map((path) => absolute(root, path));
  const original = existsSync(owner) ? Uint8Array.from(readFileSync(owner)) : null;
  const restore = (): void => {
    if (original === null) rmSync(owner, { force: true });
    else writeFileSync(owner, original);
  };
  return Object.freeze({
    root,
    runWithOwner: async <R>(variant: OwnerVariant, execute: (at: CanonicalRepositoryRoot) => Promise<R>): Promise<R> => {
      for (const report of reports) {
        // The report directory is usually ignored, so the overlay never brings it;
        // a runner that does not create it (Bun's JUnit reporter) would exit 0 reportless.
        // A link the overlay did bring could lead out of the copy, so neither step follows one.
        ensureDirectoryNoFollow(dirname(report));
        removeRunRegularFileNoFollow(report);
      }
      let value: R;
      try {
        if (variant.kind === "mutant") {
          mkdirSync(dirname(owner), { recursive: true });
          writeFileSync(owner, variant.text);
        }
        value = await execute(root);
      } catch (cause) {
        return restoreAndRethrow(restore, cause);
      }
      restore();
      return value;
    },
  });
}

/** Remove the isolated copy. The answer is why it could not be, or nothing: a list, to say after whatever went wrong before. */
function removeCopy(repositoryRoot: CanonicalRepositoryRoot, directory: string): readonly string[] {
  const leftover = removeWorktree(repositoryRoot, directory);
  return leftover === null ? [] : [`the isolated copy could not be removed: ${leftover}`];
}

function openBase(
  repositoryRoot: CanonicalRepositoryRoot,
  runnerCwd: RepositoryRelativePath,
  prefix: string,
): DomainResult<OpenedBase, OwnerInfrastructureFailure> {
  let directory: string;
  try {
    directory = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  } catch (cause) {
    return failure(worktreeFailed(`the isolated copy's directory could not be made: ${describeCause(cause)}`));
  }
  const abandon = (detail: string): DomainResult<OpenedBase, OwnerInfrastructureFailure> =>
    failure(worktreeFailed([detail, ...removeCopy(repositoryRoot, directory)].join("; ")));

  const added = git(repositoryRoot, ["worktree", "add", "--detach", directory, "HEAD"]);
  if (!added.ok) return abandon(`the isolated copy could not be made: ${added.error}`);
  const copied = copyMainTree(repositoryRoot, directory, null, runnerCwd);
  if (!copied.ok) return abandon(copied.error);
  const root = parseCanonicalRepositoryRoot(directory);
  if (!root.ok) return abandon(`the isolated copy's root is not canonical: ${"message" in root.error ? root.error.message : root.error.kind}`);
  return success({ directory, root: root.value });
}

function open(spec: MutationWorkspaceSpec): DomainResult<Opened, OwnerInfrastructureFailure> {
  const base = openBase(spec.repositoryRoot, spec.runnerCwd, "loom-owner-mutation-");
  if (!base.ok) return base;
  const { directory, root } = base.value;
  try {
    return success({ directory, workspace: workspaceAt(root, spec.ownerPath, spec.reportPaths) });
  } catch (cause) {
    const detail = `the isolated copy's owner could not be read: ${describeCause(cause)}`;
    return failure(worktreeFailed([detail, ...removeCopy(spec.repositoryRoot, directory)].join("; ")));
  }
}

async function useOpenedWorkspace<T>(
  repositoryRoot: CanonicalRepositoryRoot,
  directory: string,
  use: () => Promise<T>,
): Promise<DomainResult<T, OwnerInfrastructureFailure>> {
  let value: T;
  try {
    value = await CALL_END.during({
      ended: () => {
        const [failed] = removeCopy(repositoryRoot, directory);
        if (failed !== undefined) throw new Error(failed);
      },
    }, use);
  } catch (cause) {
    const failed = removeCopy(repositoryRoot, directory);
    if (failed.length === 0) throw cause;
    throw new Error([describeCause(cause), ...failed].join("; "), { cause });
  }
  const [failed] = removeCopy(repositoryRoot, directory);
  return failed === undefined ? success(value) : failure(worktreeFailed(failed));
}

export async function withIsolatedWorktree<T>(
  spec: IsolatedWorktreeSpec,
  use: (root: CanonicalRepositoryRoot) => Promise<T>,
): Promise<DomainResult<T, OwnerInfrastructureFailure>> {
  const opened = openBase(spec.repositoryRoot, spec.runnerCwd, "loom-isolated-worktree-");
  if (!opened.ok) return opened;
  const { directory, root } = opened.value;
  return useOpenedWorkspace(spec.repositoryRoot, directory, () => use(root));
}

/**
 * Open one isolated workspace, hand it to `use`, and remove it afterwards.
 * A copy that cannot be made or removed is `worktree-failed`; `use` never runs
 * on a copy that could not be made. A throwing `use` is rethrown, carrying the
 * removal failure in its message (and the original throw as `cause`) when the
 * copy could not be removed either.
 */
export async function withMutationWorkspace<T>(
  spec: MutationWorkspaceSpec,
  use: (workspace: MutationWorkspace) => Promise<T>,
): Promise<DomainResult<T, OwnerInfrastructureFailure>> {
  const opened = open(spec);
  if (!opened.ok) return opened;
  const { directory, workspace } = opened.value;
  return useOpenedWorkspace(spec.repositoryRoot, directory, () => use(workspace));
}
