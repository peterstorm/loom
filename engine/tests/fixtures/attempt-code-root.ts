/**
 * An attempt's code root for a fixture whose root is only a spelling (a fake
 * port that reads no disk) or a directory the fixture already resolved.
 * Production mints one only in `src/attempt-workspace.ts`.
 */

import type { AttemptRepositoryRoot, IsolatedCodeRoot } from "../../src/attempt-workspace";
import { attemptGraphAt, type AttemptName } from "../../src/core/attempt-worktree";
import { CanonicalTaskGraphPath } from "../../src/core/implementation-sidecar-scope";
import { parseImplementationAuthorityDigest, type ImplementationAuthorityDigest } from "../../src/core/implementation-completion";

export const attemptRootAt = (root: string): AttemptRepositoryRoot => root as AttemptRepositoryRoot;

/** An attempt's authority digest: one hex digit, repeated. */
export function attemptDigest(digit: string): ImplementationAuthorityDigest {
  const digest = parseImplementationAuthorityDigest(digit.repeat(64));
  if (!digest.ok) throw new Error(`not a hex digit: ${digit}`);
  return digest.value;
}

/** A prepared worktree's code root, for a fixture that made the worktree itself. */
export const isolatedRootAt = (root: string): IsolatedCodeRoot => root as IsolatedCodeRoot;

/** An attempt of the fixtures' one graph, or of the graph another State File holds. */
export const attemptNamed = (digit: string, stateFile = "/fixture/active_task_graph.json"): AttemptName =>
  ({ graph: attemptGraphAt(CanonicalTaskGraphPath(stateFile)), authorityDigest: attemptDigest(digit) });
