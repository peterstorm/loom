/**
 * The name of one attempt that works in its own worktree (ADR-0167), and the
 * Git lock that carries it. The engine launcher reads that lock on every
 * invocation, so this is a leaf that imports next to nothing. Pure.
 */
import { isSha256Hex, sha256Hex } from "./digest";
import type { ImplementationAuthorityDigest } from "./implementation-completion";
import type { CanonicalTaskGraphPath } from "./implementation-sidecar-scope";

/** The TaskGraph an attempt belongs to. Several graphs can share one repository: two worktrees of it, or two harnesses. */
export type AttemptGraph = string & { readonly __brand: "AttemptGraph" };

/** The graph kept in this State File. A later graph at the same path has the same name, so it can sweep what an earlier one left. */
export const attemptGraphAt = (stateFilePath: CanonicalTaskGraphPath): AttemptGraph => sha256Hex(stateFilePath) as AttemptGraph;

/** One attempt among all those whose worktrees share a repository. */
export type AttemptName = Readonly<{ graph: AttemptGraph; authorityDigest: ImplementationAuthorityDigest }>;

export const spelledAttempt = ({ graph, authorityDigest }: AttemptName): string => `${graph}/${authorityDigest}`;

/** The attempt `text` names after `prefix`, or null when it names none. */
export function attemptNamedAfter(prefix: string, text: string): AttemptName | null {
  if (!text.startsWith(prefix)) return null;
  const [graph, digest, ...rest] = text.slice(prefix.length).split("/");
  return isSha256Hex(graph) && isSha256Hex(digest) && rest.length === 0
    ? { graph: graph as AttemptGraph, authorityDigest: digest as string as ImplementationAuthorityDigest }
    : null;
}

const LOCK_PREFIX = "loom attempt ";

/** The reason an attempt's worktree is locked with. */
export const attemptLockReason = (attempt: AttemptName): string => `${LOCK_PREFIX}${spelledAttempt(attempt)}`;

/** The attempt a worktree locked with `reason` belongs to, or null when it is no attempt's. */
export const attemptOfLock = (reason: string): AttemptName | null => attemptNamedAfter(LOCK_PREFIX, reason);
