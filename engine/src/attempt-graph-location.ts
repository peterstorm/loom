/**
 * Which TaskGraph governs a directory inside an attempt's worktree (ADR-0167).
 *
 * The State File is not in that worktree: it stays in the tree the attempt was
 * made from. What names it is the lock Git keeps on the worktree, whose reason
 * carries the attempt and its graph. This shell reads that lock, and looks for
 * the State File with that name in every tree of the repository.
 *
 * The engine launcher asks on every invocation, so it reads Git's own files
 * and starts no process. Nothing here throws. A lock that names an attempt
 * whose graph cannot be found is a failure, never "no graph": the guards of
 * that attempt would otherwise be off.
 */
import { lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { attemptGraphAt, attemptOfLock, type AttemptName } from "./core/attempt-name";
import { CANONICAL_TASK_GRAPH_PATHS } from "./core/engine-owned-paths";
import type { CanonicalTaskGraphPath } from "./core/implementation-sidecar-scope";
import { failure, success, type DomainResult } from "./core/orchestration-contract/identity";

const isAbsence = (error: unknown): boolean => {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
};

/** What `read` answers, or null when nothing is there. Every other fault is thrown. */
function orAbsent<T>(read: () => T): T | null {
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
function linkedWorktreeAdmin(directory: string): string | null {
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

/** The root of every tree of the repository whose worktree `admin` describes, the main tree first. */
function treesOfRepository(admin: string): readonly string[] {
  const common = resolve(admin, line(join(admin, "commondir")) ?? "../..");
  const linked = readdirSync(join(common, "worktrees")).flatMap((name) => {
    const entry = join(common, "worktrees", name);
    const marker = line(join(entry, "gitdir"));
    return marker === null ? [] : [dirname(resolve(entry, marker))];
  });
  return [dirname(common), ...linked];
}

/** The State File at `path` as attempts name it: the real path, or the path as it would be when nothing is there. */
const canonicalStateFile = (root: string, path: string): CanonicalTaskGraphPath =>
  (orAbsent(() => realpathSync.native(join(root, path))) ?? join(root, path)) as CanonicalTaskGraphPath;

/** The State File of the graph `attempt` belongs to, or null when no tree of the repository would hold it. */
const stateFileOf = (admin: string, attempt: AttemptName): string | null =>
  treesOfRepository(admin)
    .flatMap((root) => CANONICAL_TASK_GRAPH_PATHS.map((path) => canonicalStateFile(root, path)))
    .find((path) => attemptGraphAt(path) === attempt.graph) ?? null;

/** The State File that governs the attempt whose worktree holds `directory`, or null when it is in no attempt's worktree. */
export function attemptStateFile(directory: string): DomainResult<string | null, Error> {
  try {
    const admin = linkedWorktreeAdmin(directory);
    if (admin === null) return success(null);
    const attempt = attemptOfLock(line(join(admin, "locked")) ?? "");
    if (attempt === null) return success(null);
    const path = stateFileOf(admin, attempt);
    return path === null
      ? failure(new Error(`${directory} is in the worktree of attempt ${attempt.authorityDigest}, and no tree of its repository holds the TaskGraph it belongs to`))
      : success(path);
  } catch (error) {
    return failure(error instanceof Error ? error : new Error(String(error)));
  }
}
