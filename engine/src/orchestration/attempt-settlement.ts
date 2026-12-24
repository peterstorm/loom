/**
 * What settling does with an attempt's worktree (ADR-0167): an implemented
 * attempt's declared files are installed into the main tree, and the worktrees
 * no attempt needs any more are cleared away. Both read which attempt is meant
 * from the TaskGraph the caller holds locked, on every harness. A project that
 * shares the main tree has nothing to install.
 */
import { observeSharedRepositoryRoot } from "../attempt-workspace";
import { observeResolvedTaskGraphProjectBoundary } from "../config";
import type { AttemptGraph } from "../core/attempt-name";
import { attemptsInUse } from "../core/attempt-predecessors";
import { attemptTreeOf } from "../core/attempt-worktree";
import { failure, success, type DomainResult } from "../core/orchestration-contract/identity";
import type { TaskGraph } from "../types";
import { describeCause } from "../utils/describe-cause";
import { preparedAttempt } from "./attempt-code-root";
import { installAttempt } from "./attempt-installer";
import { describePreparationFailure, sweepAttempts } from "./attempt-worktree";

/** Install the declared files of the Task's live attempt, or say why none was written. Doing it again finishes what a crash left. */
export function installAttemptOf(stateFilePath: string, graph: TaskGraph, taskId: string): DomainResult<null, string> {
  try {
    const tree = attemptTreeOf(graph, taskId);
    if (tree.kind === "main") return success(null);
    const prepared = preparedAttempt(stateFilePath, tree.authorityDigest);
    if (!prepared.ok) return prepared;
    const declared = graph.tasks.find(({ id }) => id === taskId)?.file_list ?? [];
    const installed = installAttempt({ ...prepared.value, declared });
    if (!installed.ok) return failure(describePreparationFailure(installed.error));
    return installed.value.kind === "install"
      ? success(null)
      : failure(`the main tree's ${installed.value.paths.join(", ")} changed after the attempt started, so nothing was installed; its version is in ${prepared.value.codeRoot}`);
  } catch (cause) {
    return failure(describeCause(cause));
  }
}

/**
 * Clear away every worktree of the graph that no attempt of `tasks` needs: a
 * live attempt works in its own, and a retry takes its files from the newest
 * unfinished one that is still there. The caller holds the State File lock, or has removed the graph,
 * so no attempt can start in between. The problems, each left for the next sweep.
 */
export function sweepFinishedAttempts(stateFilePath: string, graph: AttemptGraph, tasks: TaskGraph["tasks"]): readonly string[] {
  const main = observeSharedRepositoryRoot(stateFilePath);
  if (main.ok) return sweepAttempts(main.root, graph, attemptsInUse(tasks));
  // Outside a Git repository no attempt ever had a worktree.
  const boundary = observeResolvedTaskGraphProjectBoundary(stateFilePath);
  return boundary.ok && boundary.value.kind !== "git-repository" ? [] : [main.reason];
}
