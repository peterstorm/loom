/**
 * Which attempt a linked worktree belongs to (ADR-0167): one line in a file of
 * Loom's own, in the directory Git keeps for that worktree. It goes away with
 * the worktree, and no harness touches it. Git's lock carries the same line for
 * a person to read, but Claude Code unlocks a worktree when its agent ends.
 *
 * The engine launcher asks on every invocation, so this reads Git's own files
 * and starts no process. An absent file is no attempt; every other fault is
 * thrown.
 */
import { lstatSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { attemptLabel, attemptOfLabel, type AttemptName } from "./core/attempt-name";

const RECORD = "loom-attempt";

const isAbsence = (error: unknown): boolean => {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
};

/** What `read` answers, or null when nothing is there. Every other fault is thrown. */
export function orAbsent<T>(read: () => T): T | null {
  try {
    return read();
  } catch (error) {
    if (isAbsence(error)) return null;
    throw error;
  }
}

/** The one line a file of Git's administration holds, or null when there is no such file. */
const line = (path: string): string | null => orAbsent(() => readFileSync(path, "utf8").trim());

/** Git's directory for the linked worktree that holds `directory`, or null in a main tree and outside Git. */
export function linkedWorktreeAdmin(directory: string): string | null {
  for (let current = resolve(directory); ; current = dirname(current)) {
    const marker = join(current, ".git");
    const found = orAbsent(() => lstatSync(marker));
    if (found !== null) {
      const named = found.isFile() ? /^gitdir: (.+)$/.exec(line(marker) ?? "")?.[1] : undefined;
      return named === undefined ? null : resolve(current, named);
    }
    if (dirname(current) === current) return null;
  }
}

/** The Git directory every worktree of the repository shares, from the one Git keeps for a linked worktree. */
export const sharedGitDirectory = (admin: string): string => resolve(admin, line(join(admin, "commondir")) ?? "../..");

/** Each linked worktree of the repository: its root, and Git's directory for it. */
export const linkedWorktrees = (shared: string): readonly Readonly<{ root: string; admin: string }>[] =>
  (orAbsent(() => readdirSync(join(shared, "worktrees"))) ?? []).flatMap((name) => {
    const admin = join(shared, "worktrees", name);
    const marker = line(join(admin, "gitdir"));
    return marker === null ? [] : [{ root: dirname(resolve(admin, marker)), admin }];
  });

/** The attempt recorded in Git's directory for a worktree, or null when it is no attempt's. */
export const recordedAttempt = (admin: string): AttemptName | null => attemptOfLabel(line(join(admin, RECORD)) ?? "");

/** The attempts that have a worktree of the repository whose tree `root` is, by the worktree's root. */
export function recordedAttempts(root: string): ReadonlyMap<string, AttemptName> {
  const admin = linkedWorktreeAdmin(root);
  return new Map(linkedWorktrees(admin === null ? join(root, ".git") : sharedGitDirectory(admin)).flatMap((worktree) => {
    const attempt = recordedAttempt(worktree.admin);
    return attempt === null ? [] : [[worktree.root, attempt] as const];
  }));
}

/** Record that the linked worktree at `root` is the attempt's. */
export function recordAttempt(root: string, attempt: AttemptName): void {
  const admin = linkedWorktreeAdmin(root);
  if (admin === null) throw new Error(`${root} is not a linked worktree`);
  writeFileSync(join(admin, RECORD), `${attemptLabel(attempt)}\n`);
}
