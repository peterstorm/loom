/**
 * What the repository records about an attempt's worktree (ADR-0167), and what
 * claiming one or sweeping the leftovers does about it. A record Git keeps with
 * the worktree names the attempt and the graph that owns it, and so does the
 * ref of the attempt's base, so a sweep finds both after a crash. While its
 * agent works, Git's lock keeps the worktree from being pruned. Pure.
 */
import type { Task, TaskGraph } from "../types";
import { attemptLabel, attemptNamedAfter, spelledAttempt, type AttemptGraph, type AttemptName } from "./attempt-name";
import type { ImplementationAuthorityDigest } from "./implementation-completion";
import { parseHostIdentity, renderHostIdentity, type HostIdentity } from "./roster-liveness";
import type { ScopeTreeRef } from "./scope-tree";
import { isolatesAttempts } from "./verification-manifest";
import type { RegisteredWorktree } from "./worktree-list";

const sameAttempt = (left: AttemptName, right: AttemptName): boolean => spelledAttempt(left) === spelledAttempt(right);

/** The tree a Task's code is in: the main tree, or the worktree of its live attempt. */
export type AttemptTree = Readonly<{ kind: "main" }> | Readonly<{ kind: "worktree"; authorityDigest: ImplementationAuthorityDigest }>;

/** Before and after an attempt a Task's code is what the main tree holds. A settled attempt's files are installed there only when it was implemented ({@link latestAttemptOf}). */
export function attemptTreeOf(graph: Pick<TaskGraph, "tasks" | "verification_manifest">, taskId: string): AttemptTree {
  const attempt = graph.tasks.find(({ id }) => id === taskId)?.active_implementation_attempt;
  return attempt === undefined || !isolatesAttempts(graph.verification_manifest)
    ? { kind: "main" }
    : { kind: "worktree", authorityDigest: attempt.authorityDigest };
}

/** A Task's latest attempt, and whether {@link attemptTreeOf} names a tree that holds its code. */
export type LatestAttempt = Readonly<{ attempt: ImplementationAuthorityDigest; reachable: boolean }>;

/**
 * The attempt in flight, even before its first stop, else the last one settled;
 * null when the Task was never attempted. A shared tree holds every attempt's
 * code. An isolated one's reaches the main tree only once it was implemented: a
 * worktree kept for the retry may still hold any other's, but nothing that asks
 * by Task reads it.
 */
export function latestAttemptOf(graph: Pick<TaskGraph, "verification_manifest">, task: Task): LatestAttempt | null {
  const live = task.active_implementation_attempt;
  if (live !== undefined) return { attempt: live.authorityDigest, reachable: true };
  const settled = task.implementation_attempt_history?.at(-1);
  return settled === undefined ? null
    : { attempt: settled.authorityDigest, reachable: !isolatesAttempts(graph.verification_manifest) || settled.transition === "implemented" };
}

/**
 * Why the main tree does not hold the code of the Task's latest attempt: it is
 * `running` in a worktree of its own, or it settled as anything but implemented,
 * so nothing of it was installed (`not-installed`). Null when the main tree
 * holds it, or the Task was never attempted.
 */
export function outsideMainTree(graph: Pick<TaskGraph, "verification_manifest">, task: Task): "running" | "not-installed" | null {
  if (!isolatesAttempts(graph.verification_manifest)) return null;
  if (task.active_implementation_attempt !== undefined) return "running";
  return latestAttemptOf(graph, task)?.reachable === false ? "not-installed" : null;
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

/** A worktree Git lists, the attempt it belongs to if any, and whether its directory is there: Git keeps listing one that was deleted. */
export type SeenWorktree = RegisteredWorktree & Readonly<{ owner: AttemptName | null; present: boolean }>;

const MADE_BY = "loom-agent-worktree ";

/** The lock reason of a worktree Loom made for an agent and no attempt has claimed yet: the process that made it. */
export const makerLabel = (maker: HostIdentity): string => `${MADE_BY}${renderHostIdentity(maker)}`;

/** The worktrees Loom made whose maker has exited before an attempt claimed them, so nobody will. */
export const abandonedWorktrees = (worktrees: readonly SeenWorktree[], hasExited: (maker: HostIdentity) => boolean): readonly string[] =>
  worktrees.flatMap(({ path, owner, lockReason }) => {
    const maker = owner === null && lockReason?.startsWith(MADE_BY) ? parseHostIdentity(lockReason.slice(MADE_BY.length)) : null;
    return maker !== null && hasExited(maker) ? [path] : [];
  });

/** What claiming a worktree for an attempt takes. */
export type WorktreeClaim =
  /** The attempt already holds it: it is recorded as the owner, and its lock is on it. */
  | Readonly<{ kind: "held" }>
  /** Lock it, once it is known to hold no uncommitted work: first drop the records of `gone`, and unlock it when someone else locked it. */
  | Readonly<{ kind: "take"; gone: readonly string[]; unlock: boolean }>
  | Readonly<{ kind: "refused"; detail: string }>;

/**
 * An attempt has one worktree: `candidate` is refused while it has another
 * whose directory is there. One recorded as its own without its lock is taken
 * again from the start: the claim was cut short, or the harness unlocked it.
 * Taking asks for a clean worktree here too, so one unlocked while its files
 * were being copied is refused: nothing tells that copy from an agent's work.
 */
export function decideClaim(worktrees: readonly SeenWorktree[], candidate: SeenWorktree, attempt: AttemptName): WorktreeClaim {
  const { owner, lockReason } = candidate;
  if (owner !== null && !sameAttempt(owner, attempt)) return { kind: "refused", detail: `it belongs to attempt ${owner.authorityDigest}` };
  if (owner !== null && lockReason === attemptLabel(attempt)) return { kind: "held" };
  const others = worktreesOf(worktrees, attempt).filter(({ path }) => path !== candidate.path);
  const working = others.find(({ present }) => present);
  return working === undefined
    ? { kind: "take", gone: others.map(({ path }) => path), unlock: lockReason !== null }
    : { kind: "refused", detail: `the attempt already works in ${working.path}` };
}

/** The worktrees of an attempt. More than one only while a deleted one is still listed. */
export const worktreesOf = (worktrees: readonly SeenWorktree[], attempt: AttemptName): readonly SeenWorktree[] =>
  worktrees.filter(({ owner }) => owner !== null && sameAttempt(owner, attempt));

/** One attempt to clear away: its worktrees, and then its base, which stays while one of them does. */
export type AttemptLeftover = Readonly<{ attempt: AttemptName; worktrees: readonly string[] }>;

/** What one graph's attempts left behind: every worktree and base that is named after it and is no live attempt's. Another graph's are never among them. */
export function decideSweep(
  worktrees: readonly SeenWorktree[],
  based: readonly AttemptName[],
  graph: AttemptGraph,
  live: ReadonlySet<ImplementationAuthorityDigest>,
): readonly AttemptLeftover[] {
  const working = worktrees.flatMap(({ owner }) => owner ?? []);
  const over = new Map([...working, ...based]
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
