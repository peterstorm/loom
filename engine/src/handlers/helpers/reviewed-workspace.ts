import { lstatSync, readFileSync, readlinkSync } from "node:fs";
import type { Task } from "../../types";
import {
  reviewedWorkspaceObservation,
  type ObservedArtifact,
  type ReviewedWorkspaceObservation,
} from "../../core/reviewed-workspace";
import { taskReviewScope } from "../../core/wave-review-authority";
import { canonicalRepositoryPaths, inspectRepositoryPath } from "../../utils/repository-path";
import type { ResolvedBaseDirectory } from "../../utils/no-follow-fs";
import { worktreeLeafBytes, worktreeVisibleLeaves } from "../../utils/git-leaves";

/** A declared path's reviewed files: the file itself, a declared path that is
 * itself a symlink (ADR-0141), or every Git-visible leaf of a declared
 * directory — the same leaves a directory artifact snapshot hashes. A leaf is
 * its bytes, a symlink's target text (never followed, as a symlink leaf of a
 * directory already reads), or null when an index entry has no worktree file;
 * a directory with no visible leaf is absent. */
function reviewedArtifacts(root: ResolvedBaseDirectory, taskId: string, path: string): readonly ObservedArtifact[] {
  const inspected = inspectRepositoryPath(root, path, `Task ${taskId} reviewed artifact`, { allowLeafSymlink: true });
  if (!inspected.exists) return [{ path, bytes: null }];
  const stat = lstatSync(inspected.absolute);
  if (stat.isFile()) return [{ path, bytes: readFileSync(inspected.absolute) }];
  if (stat.isSymbolicLink()) return [{ path, bytes: readlinkSync(inspected.absolute, { encoding: "buffer" }) }];
  if (!stat.isDirectory()) throw new Error(`Task ${taskId} reviewed artifact must be a regular file, symlink or directory: ${path}`);
  const leaves = worktreeVisibleLeaves(root, path);
  if (leaves.length === 0) return [{ path, bytes: null }];
  return leaves.map((leaf): ObservedArtifact => {
    switch (leaf.kind) {
      case "file":
      case "symlink":
        return { path: leaf.path, bytes: worktreeLeafBytes(leaf) };
      case "absent":
        return { path: leaf.path, bytes: null };
      case "shadowed":
      case "unsupported":
        throw new Error(`Task ${taskId} reviewed artifact must be a regular file or symlink: ${leaf.path}`);
    }
  });
}

/** I/O adapter for the functional reviewed-workspace core. It reads exact
 * declared bytes, including already-dirty and untracked files, and expands a
 * declared directory into its Git-visible leaf files; Git HEAD is not
 * consulted because it is not the reviewed workspace. `root` is the root of the
 * project of the graph that holds `tasks` (`observeGraphProject`). It has no
 * default: the process's own repository can hold other bytes at the same paths
 * (loom#484). A declared path is re-spelled onto it before it is compared with
 * it, so a Task that names a file through a symlink to the repository names
 * that file (ADR-0116, "Comparing supplied paths"). */
export function observeReviewedWorkspace(
  tasks: readonly Task[],
  root: ResolvedBaseDirectory,
): readonly ReviewedWorkspaceObservation[] {
  return tasks.map((task) => {
    const scope = canonicalRepositoryPaths(root, taskReviewScope(task), `Task ${task.id} review scope`);
    const byPath = new Map<string, ObservedArtifact>();
    for (const path of scope) {
      for (const artifact of reviewedArtifacts(root, task.id, path)) byPath.set(artifact.path, artifact);
    }
    const observation = reviewedWorkspaceObservation(task.id, scope, [...byPath.values()]);
    if (!observation.ok) throw new Error(`Task ${task.id} reviewed workspace: ${observation.error}`);
    return observation.value;
  });
}
