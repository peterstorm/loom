/**
 * What Git itself records about an attempt's worktree (ADR-0167): the lock
 * whose reason names the attempt. The lock keeps Git and the harness from
 * pruning the worktree, and lets a sweep find one whose preparation or
 * settlement a crash cut short. Pure.
 */
import { parseImplementationAuthorityDigest, type ImplementationAuthorityDigest } from "./implementation-completion";
import type { RegisteredWorktree } from "./worktree-list";

const LOCK_PREFIX = "loom attempt ";

/** The reason an attempt's worktree is locked with. */
export const attemptLockReason = (authorityDigest: ImplementationAuthorityDigest): string => `${LOCK_PREFIX}${authorityDigest}`;

/** The attempt a lock reason or ref name ends with, or null when what follows `prefix` is no attempt's digest. */
export function attemptNamedAfter(prefix: string, name: string): ImplementationAuthorityDigest | null {
  const digest = name.startsWith(prefix) ? parseImplementationAuthorityDigest(name.slice(prefix.length)) : null;
  return digest?.ok === true ? digest.value : null;
}

/** The attempt a worktree belongs to, or null when it is no attempt's. */
export const attemptOfWorktree = ({ lockReason }: RegisteredWorktree): ImplementationAuthorityDigest | null =>
  lockReason === null ? null : attemptNamedAfter(LOCK_PREFIX, lockReason);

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
