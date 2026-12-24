/**
 * Which attempt a linked worktree belongs to (ADR-0167): one line in a file of
 * Loom's own, in the directory Git keeps for that worktree. It goes away with
 * the worktree, and no harness touches it. Git's lock carries the same line for
 * a person to read, but Claude Code unlocks a worktree when its agent ends.
 *
 * The engine launcher asks on every invocation, so this reads Git's own files
 * and starts no process. An absent file is no attempt, and neither is one that
 * does not read as an attempt's; a file that cannot be read is thrown.
 */
import { lstatSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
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

/** A linked worktree: its root, Git's directory for it, and the Git directory every tree of the repository shares. */
export type LinkedWorktree = Readonly<{ root: string; admin: string; shared: string }>;

/** The tree a directory is in, by what Git keeps for it. */
type GitTree = Readonly<{ kind: "main"; shared: string }> | (Readonly<{ kind: "linked" }> & LinkedWorktree);

/**
 * The tree whose root holds a `.git` file. A linked worktree has one, and so has
 * the main tree of a submodule or of a repository made with a separate Git
 * directory. Only the directory of a linked worktree says where the shared one is.
 */
function treeOfPointer(root: string, pointer: string): GitTree | null {
  const named = /^gitdir: (.+)$/.exec(pointer)?.[1];
  if (named === undefined) return null;
  const directory = resolve(root, named);
  const shared = line(join(directory, "commondir"));
  return shared === null ? { kind: "main", shared: directory } : { kind: "linked", root, admin: directory, shared: resolve(directory, shared) };
}

/** The tree that holds `directory`, or null outside Git. */
function gitTreeOf(directory: string): GitTree | null {
  for (let current = resolve(directory); ; current = dirname(current)) {
    const marker = join(current, ".git");
    const found = orAbsent(() => lstatSync(marker));
    if (found !== null) return found.isFile() ? treeOfPointer(current, line(marker) ?? "") : { kind: "main", shared: marker };
    if (dirname(current) === current) return null;
  }
}

/** The Git directory that every tree of the repository around `directory` shares, without links, or null outside Git. */
export function sharedGitDirectory(directory: string): string | null {
  const tree = gitTreeOf(directory);
  return tree === null ? null : realpathSync.native(tree.shared);
}

/** The linked worktree that holds `directory`, or null in a main tree and outside Git. */
export function linkedWorktreeAt(directory: string): LinkedWorktree | null {
  const tree = gitTreeOf(directory);
  return tree?.kind === "linked" ? tree : null;
}

/** Each linked worktree of the repository whose trees share the Git directory `shared`. */
export const linkedWorktrees = (shared: string): readonly LinkedWorktree[] =>
  (orAbsent(() => readdirSync(join(shared, "worktrees"))) ?? []).flatMap((name) => {
    const admin = join(shared, "worktrees", name);
    const marker = line(join(admin, "gitdir"));
    return marker === null ? [] : [{ root: dirname(resolve(admin, marker)), admin, shared }];
  });

/** Where the attempt is recorded in Git's directory for a worktree. */
export const recordFile = (admin: string): string => join(admin, RECORD);

/** The attempt recorded in Git's directory for a worktree, or null when it is no attempt's. */
export const recordedAttempt = (admin: string): AttemptName | null => attemptOfLabel(line(recordFile(admin)) ?? "");

/** The attempts that have a worktree of the repository `directory` is in, by the worktree's root. */
export function recordedAttempts(directory: string): ReadonlyMap<string, AttemptName> {
  const tree = gitTreeOf(directory);
  return new Map((tree === null ? [] : linkedWorktrees(tree.shared)).flatMap((worktree) => {
    const attempt = recordedAttempt(worktree.admin);
    return attempt === null ? [] : [[worktree.root, attempt] as const];
  }));
}

/** Record that the linked worktree holding `directory` is the attempt's. */
export function recordAttempt(directory: string, attempt: AttemptName): void {
  const worktree = linkedWorktreeAt(directory);
  if (worktree === null) throw new Error(`${directory} is not a linked worktree`);
  writeFileSync(recordFile(worktree.admin), `${attemptLabel(attempt)}\n`);
}
