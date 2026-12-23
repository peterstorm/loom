/**
 * Where an Implementation Attempt's code is, as a type of its own (ADR-0167).
 *
 * A TaskGraph lives in one repository; the code an attempt edits, builds and
 * is judged on lives beneath its Attempt Code Root: the main tree, or a
 * worktree of the attempt's own when the project asks for one
 * (`orchestration/attempt-code-root.ts` answers which). The entry points that judge an attempt's bytes (the stop checks, exact
 * settlement on both harnesses, the engine test run, the mutation and owner
 * checks, the in-flight order feedback, the attesting Bash guard) take an
 * `AttemptCodeRoot`, so the TaskGraph's own root does not compile there. The
 * functions they call still take any root: several also serve callers that
 * judge the main tree.
 *
 * This module is the only minter: the two observers below are the one place the
 * main tree of a State File becomes an attempt's code root, and `isolatedCodeRoot` the
 * one place a prepared worktree does.
 *
 * What stays on the TaskGraph's root: the graph and its lock, spec and plan
 * documents, the attempt's registration (it baselines the tree the attempt
 * starts from), reconcile (it re-reads the main tree, not an attempt's) and
 * Pi's comparison of the runtime's files with their bytes at the attempt's
 * start (`implementationWriteBoundaryFor`: the runtime runs from the main
 * tree). The direct-edit guard places a write against the main tree first and
 * then confines an attempt's writes to its own (`AttemptWriteTree`).
 */

import { dirname, resolve } from "node:path";
import { observeResolvedTaskGraphProjectBoundary } from "./config";
import type { ResolvedBaseDirectory } from "./utils/no-follow-fs";
import { resolveCanonicalGitRepositoryRoot, type CanonicalRepositoryRoot } from "./utils/workspace-digest";

declare const ATTEMPT_CODE_ROOT: unique symbol;

/** The root of the tree one attempt's code is in. `Root` keeps what was already proven about the directory. */
export type AttemptCodeRoot<Root extends ResolvedBaseDirectory = ResolvedBaseDirectory> =
  Root & { readonly [ATTEMPT_CODE_ROOT]: true };

/** An attempt's code root that is also a canonical Git worktree root, as the runners and their lock need it. */
export type AttemptRepositoryRoot = AttemptCodeRoot<CanonicalRepositoryRoot>;

declare const ISOLATED_CODE_ROOT: unique symbol;

/** The code root of an attempt that has a worktree of its own: what an installation reads from, which the main tree can never be. */
export type IsolatedCodeRoot = AttemptRepositoryRoot & { readonly [ISOLATED_CODE_ROOT]: true };

/** An attempt's code root, or why it cannot be named. */
export type AttemptRootObservation<Root extends ResolvedBaseDirectory = ResolvedBaseDirectory> =
  | Readonly<{ ok: true; root: AttemptCodeRoot<Root> }>
  | Readonly<{ ok: false; reason: string }>;

/** The code root of an attempt that works in the main tree. */
const sharedTreeCodeRoot = <Root extends ResolvedBaseDirectory>(mainTree: Root): AttemptCodeRoot<Root> =>
  mainTree as AttemptCodeRoot<Root>;

/** The code root of an attempt that works in a worktree of its own; null for the main tree. Only `orchestration/attempt-worktree.ts` calls this. */
export const isolatedCodeRoot = (mainTree: CanonicalRepositoryRoot, worktree: CanonicalRepositoryRoot): IsolatedCodeRoot | null =>
  worktree === mainTree ? null : worktree as IsolatedCodeRoot;

/**
 * The main tree as an attempt's code root, for the TaskGraph at
 * `stateFilePath`, as settlement and the in-flight guards read it: the graph's project
 * boundary, which a project outside Git also has. Never throws.
 */
export function observeSharedCodeRoot(stateFilePath: string): AttemptRootObservation {
  const boundary = observeResolvedTaskGraphProjectBoundary(stateFilePath);
  return boundary.ok
    ? { ok: true, root: sharedTreeCodeRoot(boundary.value.root) }
    : { ok: false, reason: boundary.error };
}

/**
 * The same tree for what runs a runner in it: only a Git worktree has one. A
 * State File named through a symlink answers the real tree here, where
 * `observeSharedCodeRoot` refuses it. Never throws.
 */
export function observeSharedRepositoryRoot(stateFilePath: string): AttemptRootObservation<CanonicalRepositoryRoot> {
  const resolved = resolveCanonicalGitRepositoryRoot(dirname(resolve(stateFilePath)));
  if (resolved.ok) return { ok: true, root: sharedTreeCodeRoot(resolved.value) };
  const cause = "message" in resolved.error ? resolved.error.message : resolved.error.kind;
  return { ok: false, reason: `the protected TaskGraph's repository root is unavailable: ${cause}` };
}
