/**
 * Where an Implementation Attempt's code is, as a type of its own (ADR-0167).
 *
 * A TaskGraph lives in one repository; the code an attempt edits, builds and
 * is judged on lives beneath its Attempt Code Root. Today both are the main
 * tree. Everything that judges an attempt's bytes (the stop checks, exact
 * settlement, the engine test run, the mutation and owner checks, the in-flight
 * order feedback, the attesting Bash guard) takes an `AttemptCodeRoot`, so the
 * TaskGraph's own root does not compile there.
 *
 * This module is the only minter. The two observers below are the one place a
 * State File path becomes an attempt's code root.
 *
 * What stays on the TaskGraph's root: the graph and its lock, spec and plan
 * documents, the attempt's registration (it baselines the tree the attempt
 * starts from) and reconcile (it re-reads the main tree, not an attempt's).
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

/** An attempt's code root, or why it cannot be named. */
export type AttemptRootObservation<Root extends ResolvedBaseDirectory = ResolvedBaseDirectory> =
  | Readonly<{ ok: true; root: AttemptCodeRoot<Root> }>
  | Readonly<{ ok: false; reason: string }>;

/** The code root of an attempt that works in the main tree, as every attempt does today. */
export const sharedTreeCodeRoot = <Root extends ResolvedBaseDirectory>(mainTree: Root): AttemptCodeRoot<Root> =>
  mainTree as AttemptCodeRoot<Root>;

/**
 * The code root of an attempt registered in the TaskGraph at `stateFilePath`,
 * as settlement and the in-flight guards read it: the graph's project
 * boundary, which a project outside Git also has. Never throws.
 */
export function observeAttemptCodeRoot(stateFilePath: string): AttemptRootObservation {
  const boundary = observeResolvedTaskGraphProjectBoundary(stateFilePath);
  return boundary.ok
    ? { ok: true, root: sharedTreeCodeRoot(boundary.value.root) }
    : { ok: false, reason: boundary.error };
}

/** The same root for what runs a runner in it: only a Git worktree has one. Never throws. */
export function observeAttemptRepositoryRoot(stateFilePath: string): AttemptRootObservation<CanonicalRepositoryRoot> {
  const resolved = resolveCanonicalGitRepositoryRoot(dirname(resolve(stateFilePath)));
  return resolved.ok
    ? { ok: true, root: sharedTreeCodeRoot(resolved.value) }
    : { ok: false, reason: "the protected TaskGraph's repository root is unavailable" };
}
