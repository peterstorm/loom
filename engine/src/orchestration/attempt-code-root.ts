/**
 * Which tree an attempt's code is in (ADR-0167), asked by Task: the main tree
 * while the project shares it, else the worktree prepared for the attempt. The
 * stop checks, settlement, the test runner and the guards all ask here, on
 * every harness. A live attempt whose worktree is not prepared has no code
 * root, and is never answered with the main tree. Nothing here throws.
 */
import { realpathSync } from "node:fs";
import {
  observeSharedCodeRoot,
  observeSharedRepositoryRoot,
  type AttemptRootObservation,
} from "../attempt-workspace";
import { attemptGraphAt, type AttemptGraph } from "../core/attempt-name";
import type { AttemptWriteTree } from "../core/block-direct-edits";
import { attemptTreeOf } from "../core/attempt-worktree";
import { CanonicalTaskGraphPath } from "../core/implementation-sidecar-scope";
import { StateManager } from "../state-manager";
import { describeCause } from "../utils/describe-cause";
import type { CanonicalRepositoryRoot } from "../utils/workspace-digest";
import { codeRootHolding, describePreparationFailure, preparedCodeRoot } from "./attempt-worktree";

/** The graph at `stateFilePath`, as its attempts are named after it. Throws when no file is there. */
export const attemptGraphOf = (stateFilePath: string): AttemptGraph =>
  attemptGraphAt(CanonicalTaskGraphPath(realpathSync.native(stateFilePath)));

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
    const main = observeSharedRepositoryRoot(stateFilePath);
    if (!main.ok) return main;
    const prepared = preparedCodeRoot(main.root, { graph: attemptGraphOf(stateFilePath), authorityDigest: tree.authorityDigest });
    return prepared.ok ? { ok: true, root: prepared.value } : { ok: false, reason: describePreparationFailure(prepared.error) };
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
    if (attemptTreeOf(graph.load(), taskId).kind === "main") return undefined;
  } catch (cause) {
    return { kind: "unresolved", reason: describeCause(cause) };
  }
  const main = observeSharedRepositoryRoot(graph.getPath());
  if (main.ok) {
    const own = observeAttemptRepositoryRoot(graph.getPath(), taskId);
    return own.ok ? { kind: "resolved", worktree: own.root, mainTree: main.root } : { kind: "unresolved", reason: own.reason };
  }
  return { kind: "unresolved", reason: main.reason };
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
