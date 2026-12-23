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
  type IsolatedCodeRoot,
} from "../attempt-workspace";
import { attemptGraphAt, type AttemptName } from "../core/attempt-name";
import { attemptTreeOf } from "../core/attempt-worktree";
import { CanonicalTaskGraphPath } from "../core/implementation-sidecar-scope";
import { StateManager } from "../state-manager";
import { describeCause } from "../utils/describe-cause";
import type { CanonicalRepositoryRoot } from "../utils/workspace-digest";
import { attemptHolding, describePreparationFailure, preparedCodeRoot, type Prepared } from "./attempt-worktree";

const observed = (prepared: Prepared<IsolatedCodeRoot>): AttemptRootObservation<CanonicalRepositoryRoot> =>
  prepared.ok ? { ok: true, root: prepared.value } : { ok: false, reason: describePreparationFailure(prepared.error) };

/** The worktree of the Task's live attempt, or null when its code is in the main tree. */
function isolatedRoot(stateFilePath: string, taskId: string): AttemptRootObservation<CanonicalRepositoryRoot> | null {
  try {
    const manager = StateManager.fromPath(stateFilePath);
    // Without a TaskGraph there is no attempt either.
    if (manager === null) return null;
    const tree = attemptTreeOf(manager.load(), taskId);
    if (tree.kind === "main") return null;
    const main = observeSharedRepositoryRoot(stateFilePath);
    if (!main.ok) return main;
    const attempt: AttemptName = { graph: attemptGraphAt(CanonicalTaskGraphPath(realpathSync.native(stateFilePath))), authorityDigest: tree.authorityDigest };
    return observed(preparedCodeRoot(main.root, attempt));
  } catch (cause) {
    return { ok: false, reason: describeCause(cause) };
  }
}

/** The code root of the Task's attempt, as settlement and the guards read it; a project outside Git has one too. */
export const observeAttemptCodeRoot = (stateFilePath: string, taskId: string): AttemptRootObservation =>
  isolatedRoot(stateFilePath, taskId) ?? observeSharedCodeRoot(stateFilePath);

/** The same tree for what runs a runner in it: only a Git worktree has one. */
export const observeAttemptRepositoryRoot = (stateFilePath: string, taskId: string): AttemptRootObservation<CanonicalRepositoryRoot> =>
  isolatedRoot(stateFilePath, taskId) ?? observeSharedRepositoryRoot(stateFilePath);

/**
 * The tree a command run in `directory` works on, for a helper that is given
 * files and no Task: the attempt's worktree it is run in, else the main tree.
 */
export function observeCallerRepositoryRoot(stateFilePath: string, directory: string): AttemptRootObservation<CanonicalRepositoryRoot> {
  const main = observeSharedRepositoryRoot(stateFilePath);
  if (!main.ok) return main;
  try {
    const held = attemptHolding(main.root, directory);
    if (!held.ok) return observed(held);
    return held.value === null ? main : observed(preparedCodeRoot(main.root, held.value));
  } catch (cause) {
    return { ok: false, reason: describeCause(cause) };
  }
}
