/**
 * What Git itself records about an attempt's worktree (ADR-0167): the lock
 * whose reason names the attempt. The lock keeps Git and the harness from
 * pruning the worktree, and lets a sweep find one whose preparation or
 * settlement a crash cut short. Pure.
 */
import type { RegisteredWorktree } from "./worktree-list";

const LOCK_PREFIX = "loom attempt ";

/** The reason an attempt's worktree is locked with. */
export const attemptLockReason = (authorityDigest: string): string => `${LOCK_PREFIX}${authorityDigest}`;

/** The attempt a worktree belongs to, or null when it is no attempt's. */
export const attemptOfWorktree = ({ lockReason }: RegisteredWorktree): string | null =>
  lockReason?.startsWith(LOCK_PREFIX) === true ? lockReason.slice(LOCK_PREFIX.length) : null;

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
