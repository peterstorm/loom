/**
 * Which TaskGraph governs a directory inside an attempt's worktree (ADR-0167).
 *
 * The State File is not in that worktree: it stays in the tree the attempt was
 * made from. What names it is Loom's record of the worktree
 * (`attempt-record.ts`), which carries the attempt and its graph. This shell
 * looks for the State File with that name in every tree of the repository.
 *
 * Nothing here throws, and no process starts. A record that names an attempt
 * whose graph cannot be found is a failure, never "no graph": the guards of
 * that attempt would otherwise be off.
 */
import { realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { linkedWorktreeAdmin, linkedWorktrees, orAbsent, recordedAttempt, sharedGitDirectory } from "./attempt-record";
import { attemptGraphAt, type AttemptName } from "./core/attempt-name";
import { CANONICAL_TASK_GRAPH_PATHS } from "./core/engine-owned-paths";
import type { CanonicalTaskGraphPath } from "./core/implementation-sidecar-scope";
import { failure, success, type DomainResult } from "./core/orchestration-contract/identity";

/** The root of every tree of the repository whose worktree `admin` describes, the main tree first. */
function treesOfRepository(admin: string): readonly string[] {
  const shared = sharedGitDirectory(admin);
  return [dirname(shared), ...linkedWorktrees(shared).map(({ root }) => root)];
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
    const attempt = recordedAttempt(admin);
    if (attempt === null) return success(null);
    const path = stateFileOf(admin, attempt);
    return path === null
      ? failure(new Error(`${directory} is in the worktree of attempt ${attempt.authorityDigest}, and no tree of its repository holds the TaskGraph it belongs to`))
      : success(path);
  } catch (error) {
    return failure(error instanceof Error ? error : new Error(String(error)));
  }
}
