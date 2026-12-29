/**
 * Which tree an attempt's code is in (ADR-0167), asked by Task: the main tree
 * while the project shares it, else the worktree prepared for the attempt. The
 * stop checks, settlement, the test runner and the guards all ask here, on
 * every harness. A live attempt whose worktree is not prepared has no code
 * root, and is never answered with the main tree. The observers throw nothing;
 * the lookups they share throw when the State File is gone.
 */
import { realpathSync } from "node:fs";
import { dirname } from "node:path";
import { sharedGitDirectory } from "../attempt-record";
import {
  observeSharedCodeRoot,
  observeSharedRepositoryRoot,
  type AttemptRootObservation,
  type IsolatedCodeRoot,
} from "../attempt-workspace";
import { attemptGraphAt, type AttemptGraph, type AttemptName } from "../core/attempt-name";
import type { AttemptWriteTree } from "../core/block-direct-edits";
import { attemptTreeOf } from "../core/attempt-worktree";
import type { ImplementationAuthorityDigest } from "../core/implementation-completion";
import { CanonicalTaskGraphPath } from "../core/implementation-sidecar-scope";
import { failure, success, type DomainResult } from "../core/orchestration-contract/identity";
import { StateManager } from "../state-manager";
import { describeCause } from "../utils/describe-cause";
import type { ResolvedBaseDirectory } from "../utils/no-follow-fs";
import type { CanonicalRepositoryRoot } from "../utils/workspace-digest";
import { codeRootHolding, describePreparationFailure, preparedCodeRoot } from "./attempt-worktree";

/** The tree that holds the graph at `stateFilePath` when it shares its Git directory with `tree`, or null. Throws when Git cannot name the root of one that does. */
export function siblingTreeOfGraph(tree: ResolvedBaseDirectory, stateFilePath: string): ResolvedBaseDirectory | null {
  const shared = sharedGitDirectory(dirname(stateFilePath));
  if (shared === null || shared !== sharedGitDirectory(tree)) return null;
  const holding = observeSharedRepositoryRoot(stateFilePath);
  if (!holding.ok) throw new Error(holding.reason);
  return holding.root;
}

/** A directory asked about, and the project's tree it is asked of. Both are canonical paths; neither need exist. */
export type RepositoryQuestion = Readonly<{ projectTree: string; directory: string }>;

/**
 * Whether `directory` is in the repository of `projectTree`: they share one Git
 * directory, as a main tree and its linked worktrees do, or the Git directory
 * of `directory` is inside that of `projectTree`, as a submodule's is. False
 * when either is outside Git. Throws when what Git keeps for one of them cannot
 * be read.
 */
export function isInRepositoryOf({ projectTree, directory }: RepositoryQuestion): boolean {
  const own = sharedGitDirectory(projectTree);
  const shared = sharedGitDirectory(directory);
  return own !== null && shared !== null && `${shared}/`.startsWith(`${own}/`);
}

/** The graph at `stateFilePath`, as its attempts are named after it. Throws when no file is there. */
export const attemptGraphOf = (stateFilePath: string): AttemptGraph =>
  attemptGraphAt(CanonicalTaskGraphPath(realpathSync.native(stateFilePath)));

/** An attempt that works in a worktree of its own: its name, and the main tree it was made from and is installed into. */
export type IsolatedAttempt = Readonly<{ attempt: AttemptName; mainTree: CanonicalRepositoryRoot }>;

/** The isolated attempt `authorityDigest` of the graph at `stateFilePath`, or why its main tree is unknown. Throws when no file is there. */
export function isolatedAttempt(stateFilePath: string, authorityDigest: ImplementationAuthorityDigest): DomainResult<IsolatedAttempt, string> {
  const main = observeSharedRepositoryRoot(stateFilePath);
  return main.ok
    ? success({ attempt: { graph: attemptGraphOf(stateFilePath), authorityDigest }, mainTree: main.root })
    : failure(main.reason);
}

/** The same attempt with the worktree prepared for it, or why it has none. Throws when no file is there. */
export function preparedAttempt(
  stateFilePath: string,
  authorityDigest: ImplementationAuthorityDigest,
): DomainResult<IsolatedAttempt & Readonly<{ codeRoot: IsolatedCodeRoot }>, string> {
  const isolated = isolatedAttempt(stateFilePath, authorityDigest);
  if (!isolated.ok) return isolated;
  const codeRoot = preparedCodeRoot(isolated.value.mainTree, isolated.value.attempt);
  return codeRoot.ok ? success({ ...isolated.value, codeRoot: codeRoot.value }) : failure(describePreparationFailure(codeRoot.error));
}

/** The worktree of the Task's live attempt, or what `shared` answers when its code is in the main tree. */
function attemptRoot<Shared extends AttemptRootObservation>(
  stateFilePath: string,
  taskId: string,
  shared: (stateFilePath: string) => Shared,
): Shared | AttemptRootObservation<CanonicalRepositoryRoot> {
  try {
    const manager = StateManager.fromPath(stateFilePath);
    // Without a TaskGraph there is no attempt either.
    if (manager === null) return shared(stateFilePath);
    const tree = attemptTreeOf(manager.load(), taskId);
    if (tree.kind === "main") return shared(stateFilePath);
    const prepared = preparedAttempt(stateFilePath, tree.authorityDigest);
    return prepared.ok ? { ok: true, root: prepared.value.codeRoot } : { ok: false, reason: prepared.error };
  } catch (cause) {
    return { ok: false, reason: describeCause(cause) };
  }
}

/** The code root of the Task's attempt, as settlement and the guards read it; a project outside Git has one too. */
export const observeAttemptCodeRoot = (stateFilePath: string, taskId: string): AttemptRootObservation =>
  attemptRoot(stateFilePath, taskId, observeSharedCodeRoot);

/** The same tree for what runs a runner in it: only a Git worktree has one. */
export const observeAttemptRepositoryRoot = (stateFilePath: string, taskId: string): AttemptRootObservation<CanonicalRepositoryRoot> =>
  attemptRoot(stateFilePath, taskId, observeSharedRepositoryRoot);

/** The worktree the edit guard confines the Task of `graph` to; `undefined` for one that works in the main tree, which observes nothing. */
export function observeAttemptWriteTree(graph: Pick<StateManager, "load" | "getPath">, taskId: string): AttemptWriteTree | undefined {
  try {
    const tree = attemptTreeOf(graph.load(), taskId);
    if (tree.kind === "main") return undefined;
    const prepared = preparedAttempt(graph.getPath(), tree.authorityDigest);
    return prepared.ok
      ? { kind: "resolved", worktree: prepared.value.codeRoot, mainTree: prepared.value.mainTree }
      : { kind: "unresolved", reason: prepared.error };
  } catch (cause) {
    return { kind: "unresolved", reason: describeCause(cause) };
  }
}

/**
 * The tree a command run in `directory` works on, for a helper that is given
 * files and no Task: the attempt's worktree it is run in, else the main tree.
 */
export function observeCallerRepositoryRoot(stateFilePath: string, directory: string): AttemptRootObservation<CanonicalRepositoryRoot> {
  const main = observeSharedRepositoryRoot(stateFilePath);
  if (!main.ok) return main;
  const held = codeRootHolding(main.root, directory);
  if (!held.ok) return { ok: false, reason: describePreparationFailure(held.error) };
  return held.value === null ? main : { ok: true, root: held.value };
}
