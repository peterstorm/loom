/**
 * Makes an attempt's worktree ready before its agent works on it (ADR-0167),
 * from what the TaskGraph says: the Task's declared files, the ignored files
 * the project names, and the unfinished attempt it continues. Every harness
 * asks here. A project that shares the main tree is always ready.
 *
 * Several hooks may ask for one agent at once, and preparing starts the
 * worktree over, so one lock per attempt lets one of them do it while the
 * others wait and find it done.
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { observeSharedRepositoryRoot, type IsolatedCodeRoot } from "../attempt-workspace";
import { subagentDir } from "../config";
import { attemptsToContinue, unfinishedAttempts } from "../core/attempt-predecessors";
import type { AttemptGraph, AttemptName } from "../core/attempt-name";
import { attemptTreeOf } from "../core/attempt-worktree";
import { PREPARATION_LOCK_WAIT } from "../core/lock-wait";
import { attemptWorktreesSetting, isolatesAttempts } from "../core/verification-manifest";
import type { ImplementationAttemptAuthority, ImplementationAuthorityDigest } from "../core/implementation-completion";
import { failure, success, type DomainResult } from "../core/orchestration-contract/identity";
import type { StateManager } from "../state-manager";
import type { Task, TaskGraph } from "../types";
import { describeCause } from "../utils/describe-cause";
import { withLockSync } from "../utils/lock";
import type { CanonicalRepositoryRoot } from "../utils/workspace-digest";
import { attemptGraphOf, isolatedAttempt, type IsolatedAttempt } from "./attempt-code-root";
import { continuedCodeRoot, describePreparationFailure, firstPrepared, prepareAttempt, preparedCodeRoot, type AttemptPreparation, type Prepared } from "./attempt-worktree";

export type AttemptAsking = Readonly<{
  graph: StateManager;
  authority: ImplementationAttemptAuthority;
  /** Where the agent's harness runs it: the worktree it made, or any directory in it. */
  directory: string;
  unconfinedReported: AttemptPreparation["unconfinedReported"];
}>;

const namedIn = (graph: AttemptGraph, attempts: readonly ImplementationAuthorityDigest[]): readonly AttemptName[] =>
  attempts.map((authorityDigest) => ({ graph, authorityDigest }));

/** Prepare the worktree that holds `directory` for the attempt. */
function prepare({ mainTree, attempt }: IsolatedAttempt, { graph: manager, authority: { taskId }, directory, unconfinedReported }: AttemptAsking, graph: TaskGraph): Prepared<unknown> {
  const task = graph.tasks.find(({ id }) => id === taskId);
  const retries = firstPrepared(mainTree, namedIn(attempt.graph, unfinishedAttempts(task?.implementation_attempt_history ?? [])));
  return retries.ok
    ? prepareAttempt({
        mainTree,
        stateFile: manager.getPath(),
        worktree: directory,
        declared: task?.file_list ?? [],
        ignoredFiles: attemptWorktreesSetting(graph.verification_manifest).ignoredFiles,
        attempt,
        retries: retries.value?.authorityDigest ?? null,
        unconfinedReported,
      })
    : retries;
}

/**
 * The main tree of a project whose attempts work in worktrees of their own,
 * or null when they share it. A harness that makes no worktrees itself asks
 * before it starts an agent.
 */
export function isolatingMainTree(graph: StateManager): DomainResult<CanonicalRepositoryRoot | null, string> {
  if (!isolatesAttempts(graph.load().verification_manifest)) return success(null);
  const main = observeSharedRepositoryRoot(graph.getPath());
  return main.ok ? success(main.root) : failure(main.reason);
}

/**
 * The worktree the declared files of the Task's next attempt will come from, or
 * null for the main tree. Registration asks before the attempt exists, so its
 * baseline is of the bytes its agent will find.
 */
export function treeToContinue(stateFilePath: string, task: Task): DomainResult<IsolatedCodeRoot | null, string> {
  try {
    const main = observeSharedRepositoryRoot(stateFilePath);
    if (!main.ok) return failure(main.reason);
    const continued = continuedCodeRoot(main.root, task.file_list ?? [], namedIn(attemptGraphOf(stateFilePath), attemptsToContinue(task)));
    return continued.ok ? continued : failure(describePreparationFailure(continued.error));
  } catch (cause) {
    return failure(describeCause(cause));
  }
}

const lockOf = (authorityDigest: ImplementationAuthorityDigest): string => {
  mkdirSync(subagentDir(), { recursive: true, mode: 0o700 });
  return join(subagentDir(), `attempt-worktree.${authorityDigest.slice(0, 16)}`);
};

/**
 * Null once the agent may work, or why its worktree is not ready. Asking again
 * once it is ready changes nothing, from whatever directory: the agent may have
 * moved, and which files it may write is the edit guard's to say.
 */
export function readyAttemptWorktree(asking: AttemptAsking): DomainResult<null, string> {
  const { graph: manager, authority } = asking;
  try {
    const graph = manager.load();
    const tree = attemptTreeOf(graph, authority.taskId);
    if (tree.kind === "main") return success(null);
    if (tree.authorityDigest !== authority.authorityDigest) return failure(`Task ${authority.taskId} has moved on to another attempt`);
    const isolated = isolatedAttempt(manager.getPath(), tree.authorityDigest);
    if (!isolated.ok) return isolated;
    if (preparedCodeRoot(isolated.value.mainTree, isolated.value.attempt).ok) return success(null);
    const prepared = withLockSync(
      lockOf(tree.authorityDigest),
      () => prepare(isolated.value, asking, graph),
      PREPARATION_LOCK_WAIT,
    );
    return prepared.ok ? success(null) : failure(describePreparationFailure(prepared.error));
  } catch (cause) {
    return failure(describeCause(cause));
  }
}
