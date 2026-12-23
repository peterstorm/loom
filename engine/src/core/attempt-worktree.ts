/**
 * What Git itself records about an attempt's worktree (ADR-0167), and what
 * claiming one or sweeping the leftovers does about it. The lock keeps Git and
 * the harness from pruning the worktree; its reason names the attempt and the
 * graph that owns it, and so does the ref of the attempt's base. A sweep finds
 * both after a crash without any other record. Pure.
 */
import type { TaskGraph } from "../types";
import { attemptNamedAfter, attemptOfLock, spelledAttempt, type AttemptGraph, type AttemptName } from "./attempt-name";
import type { ImplementationAuthorityDigest } from "./implementation-completion";
import type { ScopeTreeRef } from "./scope-tree";
import { attemptWorktreesSetting } from "./verification-manifest";
import type { RegisteredWorktree } from "./worktree-list";

const sameAttempt = (left: AttemptName, right: AttemptName): boolean => spelledAttempt(left) === spelledAttempt(right);

/** The attempt a worktree belongs to, or null when it is no attempt's. */
export const attemptOfWorktree = ({ lockReason }: RegisteredWorktree): AttemptName | null =>
  lockReason === null ? null : attemptOfLock(lockReason);

/** The tree a Task's code is in: the main tree, or the worktree of its live attempt. */
export type AttemptTree = Readonly<{ kind: "main" }> | Readonly<{ kind: "worktree"; authorityDigest: ImplementationAuthorityDigest }>;

/** Before and after an attempt a Task's code is what the main tree holds: a settled attempt's files are installed there. */
export function attemptTreeOf(graph: Pick<TaskGraph, "tasks" | "verification_manifest">, taskId: string): AttemptTree {
  const attempt = graph.tasks.find(({ id }) => id === taskId)?.active_implementation_attempt;
  return attempt === undefined || attemptWorktreesSetting(graph.verification_manifest).use === "off"
    ? { kind: "main" }
    : { kind: "worktree", authorityDigest: attempt.authorityDigest };
}

const BASE_REFS = "refs/loom/attempt/";

/** The ref that keeps an attempt's base. */
export const attemptBaseRef = (attempt: AttemptName): ScopeTreeRef => `${BASE_REFS}${spelledAttempt(attempt)}`;

/** Every base of one graph is a ref below this. */
export const graphBaseRefs = (graph: AttemptGraph): string => `${BASE_REFS}${graph}/`;

/** The attempt whose base a ref keeps, or null when it keeps none. */
export const attemptOfBaseRef = (ref: string): AttemptName | null => attemptNamedAfter(BASE_REFS, ref);

// ---------------------------------------------------------------------------
// Claiming and sweeping
// ---------------------------------------------------------------------------

/** A worktree Git lists, and whether its directory is there. Git keeps listing a locked one whose directory was deleted. */
export type SeenWorktree = RegisteredWorktree & Readonly<{ present: boolean }>;

/** What claiming a worktree for an attempt takes. */
export type WorktreeClaim =
  /** The attempt already holds it. */
  | Readonly<{ kind: "held" }>
  /** Lock it, once it is known to hold no uncommitted work: first drop the records of `gone`, and unlock it when someone else locked it. */
  | Readonly<{ kind: "take"; gone: readonly string[]; unlock: boolean }>
  | Readonly<{ kind: "refused"; detail: string }>;

/** An attempt has one worktree: `candidate` is refused while it has another whose directory is there. */
export function decideClaim(worktrees: readonly SeenWorktree[], candidate: RegisteredWorktree, attempt: AttemptName): WorktreeClaim {
  const owner = attemptOfWorktree(candidate);
  if (owner !== null) {
    return sameAttempt(owner, attempt) ? { kind: "held" } : { kind: "refused", detail: `it belongs to attempt ${owner.authorityDigest}` };
  }
  const others = worktreesOf(worktrees, attempt);
  const working = others.find(({ present }) => present);
  return working === undefined
    ? { kind: "take", gone: others.map(({ path }) => path), unlock: candidate.lockReason !== null }
    : { kind: "refused", detail: `the attempt already works in ${working.path}` };
}

/** The worktrees an attempt's lock is on. More than one only while a deleted one is still listed. */
export const worktreesOf = <Worktree extends RegisteredWorktree>(worktrees: readonly Worktree[], attempt: AttemptName): readonly Worktree[] =>
  worktrees.filter((worktree) => {
    const owner = attemptOfWorktree(worktree);
    return owner !== null && sameAttempt(owner, attempt);
  });

/** One attempt to clear away: its worktrees, and then its base, which stays while one of them does. */
export type AttemptLeftover = Readonly<{ attempt: AttemptName; worktrees: readonly string[] }>;

/** What one graph's attempts left behind: every worktree and base that is named after it and is no live attempt's. Another graph's are never among them. */
export function decideSweep(
  worktrees: readonly RegisteredWorktree[],
  based: readonly AttemptName[],
  graph: AttemptGraph,
  live: ReadonlySet<ImplementationAuthorityDigest>,
): readonly AttemptLeftover[] {
  const locked = worktrees.flatMap((worktree) => attemptOfWorktree(worktree) ?? []);
  const over = new Map([...locked, ...based]
    .filter((attempt) => attempt.graph === graph && !live.has(attempt.authorityDigest))
    .map((attempt) => [spelledAttempt(attempt), attempt] as const));
  return [...over.values()].map((attempt) => ({ attempt, worktrees: worktreesOf(worktrees, attempt).map(({ path }) => path) }));
}

// ---------------------------------------------------------------------------
// Dependencies
// ---------------------------------------------------------------------------

/** The files a JavaScript package manager installs from. */
const DEPENDENCY_FILES: ReadonlySet<string> = new Set([
  "package.json", "package-lock.json", "npm-shrinkwrap.json", "bun.lock", "bun.lockb", "yarn.lock", "pnpm-lock.yaml", "pnpm-workspace.yaml",
]);

/**
 * Whether a Task that declares these paths may install packages, and so needs
 * `node_modules` of its own. A declared directory does not say it holds a
 * manifest, so only a manifest or lockfile declared by name counts.
 */
export const mayInstallPackages = (declared: readonly string[]): boolean => declared.some((path) => DEPENDENCY_FILES.has(path.slice(path.lastIndexOf("/") + 1)));
