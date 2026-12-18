/**
 * Isolated workspace for a headless agy worker.
 *
 * agy runs in a detached Git worktree of the caller's workspace, carrying the
 * caller's dirty bytes and sharing installed `node_modules`; untrusted
 * workspace hook, plugin, MCP, agent, rule, skill, workflow and prompt entries
 * are stripped from that disposable copy before the worker starts. The caller's
 * workspace is never mutated, and the worktree is removed whatever the worker
 * does.
 */

import { mkdirSync, realpathSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import type { RepositoryRelativePath } from "../engine/src/core/completion-suite";
import { parseReviewPath } from "../engine/src/core/review-packet";
import { withIsolatedWorktree } from "../engine/src/orchestration/owner-mutation-workspace";
import { resolveCanonicalGitRepositoryRoot, type WorkspaceDigestFailure } from "../engine/src/utils/workspace-digest";
import { stripWorkspaceAgentHooks } from "./agy-worker";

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

function stripCustomizationsAlong(worktreeRoot: string, workerCwd: string): void {
  let directory = workerCwd;
  for (;;) {
    stripWorkspaceAgentHooks(directory);
    if (directory === worktreeRoot) return;
    const parent = dirname(directory);
    if (parent === directory || (parent !== worktreeRoot && !parent.startsWith(`${worktreeRoot}${sep}`))) {
      throw new Error(`refusing to strip agent hooks outside worktree: ${workerCwd}`);
    }
    directory = parent;
  }
}

export async function withAgyWorkerWorkspace<T>(
  workspace: string,
  use: (workerCwd: string, worktreeRoot: string) => Promise<T>,
): Promise<T> {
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
  const isolated = await withIsolatedWorktree(
    { repositoryRoot: root.value, runnerCwd },
    async (worktreeRoot) => {
      const workerCwd = runnerCwd === "." ? worktreeRoot : join(worktreeRoot, ...runnerCwd.split("/"));
      mkdirSync(workerCwd, { recursive: true });
      stripCustomizationsAlong(worktreeRoot, workerCwd);
      return await use(workerCwd, worktreeRoot);
    },
  );
  if (!isolated.ok) throw workspaceError(workspace, isolated.error.detail);
  return isolated.value;
}
