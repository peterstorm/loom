/**
 * Makes an attempt's worktree ready before its agent's first write (ADR-0167),
 * from what the TaskGraph says: the Task's declared files, the ignored files
 * the project names, and the unfinished attempt it continues. Every harness
 * asks here. A project that shares the main tree is always ready.
 *
 * Several hooks may ask for one agent at once, and preparing starts the
 * worktree over, so one lock per attempt lets one of them do it while the
 * others wait and find it done.
 */
import { mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { observeSharedRepositoryRoot } from "../attempt-workspace";
import { subagentDir } from "../config";
import { attemptGraphAt, type AttemptName } from "../core/attempt-name";
import { unfinishedAttempts } from "../core/attempt-predecessors";
import { attemptTreeOf } from "../core/attempt-worktree";
import { attemptWorktreesSetting } from "../core/verification-manifest";
import type { ImplementationAttemptAuthority, ImplementationAuthorityDigest } from "../core/implementation-completion";
import { CanonicalTaskGraphPath } from "../core/implementation-sidecar-scope";
import { failure, success, type DomainResult } from "../core/orchestration-contract/identity";
import type { StateManager } from "../state-manager";
import type { TaskGraph } from "../types";
import { describeCause } from "../utils/describe-cause";
import { withLockSync } from "../utils/lock";
import type { CanonicalRepositoryRoot } from "../utils/workspace-digest";
import { describePreparationFailure, firstPrepared, prepareAttempt, preparedCodeRoot, type Prepared } from "./attempt-worktree";

export type AttemptAsking = Readonly<{
  graph: StateManager;
  authority: ImplementationAttemptAuthority;
  /** Where the agent's harness runs it: the worktree it made, or any directory in it. */
  directory: string;
}>;

/** Prepare the worktree that holds `directory` for the attempt. */
function prepare(mainTree: CanonicalRepositoryRoot, directory: string, attempt: AttemptName, graph: TaskGraph, taskId: string): Prepared<unknown> {
  const task = graph.tasks.find(({ id }) => id === taskId);
  const earlier = unfinishedAttempts(task?.implementation_attempt_history ?? [])
    .map((authorityDigest) => ({ graph: attempt.graph, authorityDigest }));
  const retries = firstPrepared(mainTree, earlier);
  return retries.ok
    ? prepareAttempt({
        mainTree,
        worktree: directory,
        declared: task?.file_list ?? [],
        ignoredFiles: attemptWorktreesSetting(graph.verification_manifest).ignoredFiles,
        attempt,
        retries: retries.value?.authorityDigest ?? null,
      })
    : retries;
}

const lockOf = (authorityDigest: ImplementationAuthorityDigest): string => {
  mkdirSync(subagentDir(), { recursive: true, mode: 0o700 });
  return join(subagentDir(), `attempt-worktree.${authorityDigest.slice(0, 16)}`);
};

/** Whether the agent may write: null, or why its worktree is not ready. Asking again once it is ready changes nothing. */
export function readyAttemptWorktree({ graph: manager, authority, directory }: AttemptAsking): DomainResult<null, string> {
  try {
    const graph = manager.load();
    const tree = attemptTreeOf(graph, authority.taskId);
    if (tree.kind === "main") return success(null);
    if (tree.authorityDigest !== authority.authorityDigest) return failure(`Task ${authority.taskId} has moved on to another attempt`);
    const main = observeSharedRepositoryRoot(manager.getPath());
    if (!main.ok) return failure(main.reason);
    const attempt = { graph: attemptGraphAt(CanonicalTaskGraphPath(realpathSync.native(manager.getPath()))), authorityDigest: tree.authorityDigest };
    if (preparedCodeRoot(main.root, attempt).ok) return success(null);
    const prepared = withLockSync(lockOf(tree.authorityDigest), () => prepare(main.root, directory, attempt, graph, authority.taskId));
    return prepared.ok ? success(null) : failure(describePreparationFailure(prepared.error));
  } catch (cause) {
    return failure(describeCause(cause));
  }
}
