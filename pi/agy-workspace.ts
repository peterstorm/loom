/**
 * Isolated workspace for a headless agy worker.
 *
 * agy runs in a detached Git worktree of the caller's workspace, carrying the
 * caller's dirty bytes and sharing installed `node_modules`; untrusted
 * workspace hook, plugin, MCP, agent, rule, skill, workflow and prompt entries
 * are stripped from that disposable copy before the worker starts. The caller's
 * workspace is never mutated, and the worktree is removed whatever the worker
 * does, also when this process ends first. One that cannot be removed does not
 * cost the worker's answer.
 */

import { chmodSync, mkdirSync, readdirSync, realpathSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import type { RepositoryRelativePath } from "../engine/src/core/completion-suite";
import { parseReviewPath } from "../engine/src/core/review-packet";
import { removeWorktree } from "../engine/src/orchestration/main-tree-copy";
import { withIsolatedWorktree } from "../engine/src/orchestration/owner-mutation-workspace";
import { resolveCanonicalGitRepositoryRoot, type WorkspaceDigestFailure } from "../engine/src/utils/workspace-digest";
import { stripWorkspaceAgentHooks } from "./agy-worker";
import { undoneAtExit } from "./run-folder";

const describeWorkspaceFailure = (error: WorkspaceDigestFailure): string =>
  "message" in error && typeof error.message === "string" ? error.message : error.kind;

const workspaceError = (workspace: string, detail: string): Error =>
  new Error(`Cannot isolate agy worker workspace ${workspace}: ${detail}`);

function resolveRunnerCwd(root: string, canonicalWorkspace: string, workspace: string): RepositoryRelativePath {
  const relativePath = relative(root, canonicalWorkspace);
  if (relativePath === "" || relativePath === ".") return ".";
  const parsed = parseReviewPath(relativePath.split(sep).join("/"), "agy worker cwd");
  if (!parsed.ok) throw workspaceError(workspace, parsed.errors.join("; "));
  return parsed.value;
}

/** Strip every folder from `workerCwd` up to the root, and name what was taken, relative to the root. */
function stripCustomizationsAlong(worktreeRoot: string, workerCwd: string): readonly string[] {
  const removed: string[] = [];
  let directory = workerCwd;
  for (;;) {
    for (const entry of stripWorkspaceAgentHooks(directory)) removed.push(relative(worktreeRoot, join(directory, entry)).split(sep).join("/"));
    if (directory === worktreeRoot) return Object.freeze(removed);
    const parent = dirname(directory);
    if (parent === directory || (parent !== worktreeRoot && !parent.startsWith(`${worktreeRoot}${sep}`))) {
      throw new Error(`refusing to strip agent hooks outside worktree: ${workerCwd}`);
    }
    directory = parent;
  }
}

/**
 * Let every folder of the copy be emptied, following no link: one that nobody
 * may write to in the operator's tree is copied like that, and would stay.
 */
function openFolders(directory: string): void {
  chmodSync(directory, 0o700);
  for (const entry of readdirSync(directory, { withFileTypes: true })) if (entry.isDirectory()) openFolders(join(directory, entry.name));
}

/** The disposable copy a worker runs in. */
export type AgyWorkspace = Readonly<{
  workerCwd: string;
  worktreeRoot: string;
  /** The files and folders of the repository that were left out of it, by their path below the root. */
  stripped: readonly string[];
}>;

/** What `use` gave, and why the copy is still there when it could not be removed afterwards. */
export type AgyWorkspaceUse<T> = Readonly<{ value: T; leftover: string | null }>;

export async function withAgyWorkerWorkspace<T>(
  workspace: string,
  use: (copy: AgyWorkspace) => Promise<T>,
): Promise<AgyWorkspaceUse<T>> {
  const requested = resolve(workspace);
  let canonicalWorkspace: string;
  try {
    canonicalWorkspace = realpathSync.native(requested);
  } catch (cause) {
    const causeMessage = cause instanceof Error ? cause.message : String(cause);
    throw workspaceError(workspace, `workspace cannot be resolved: ${causeMessage}`);
  }
  const root = resolveCanonicalGitRepositoryRoot(canonicalWorkspace);
  if (!root.ok) throw workspaceError(workspace, describeWorkspaceFailure(root.error));
  const runnerCwd = resolveRunnerCwd(root.value, canonicalWorkspace, workspace);
  const used: T[] = [];
  const isolated = await withIsolatedWorktree(
    { repositoryRoot: root.value, runnerCwd },
    async (worktreeRoot) => {
      const workerCwd = runnerCwd === "." ? worktreeRoot : join(worktreeRoot, ...runnerCwd.split("/"));
      const makeRemovable = (): void => {
        try {
          openFolders(worktreeRoot);
        } catch {
          // The removal that follows says what it could not take away.
        }
      };
      const remove = (): void => {
        makeRemovable();
        removeWorktree(root.value, worktreeRoot);
      };
      try {
        mkdirSync(workerCwd, { recursive: true });
        const stripped = stripCustomizationsAlong(worktreeRoot, workerCwd);
        used.push(await undoneAtExit(remove, () => use(Object.freeze({ workerCwd, worktreeRoot, stripped }))));
      } finally {
        makeRemovable();
      }
    },
  );
  // A failure after `use` gave its value is the removal's alone.
  if (used.length === 0) throw workspaceError(workspace, isolated.ok ? "the worker gave no result" : isolated.error.detail);
  return Object.freeze({ value: used[0], leftover: isolated.ok ? null : isolated.error.detail });
}
