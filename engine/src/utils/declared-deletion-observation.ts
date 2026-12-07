/**
 * Shell: which of a Task's Declared Deletions (ADR-0134) are gone from the
 * repository, observed when a run is judged.
 *
 * A deletion counts only when the declaration and the observation agree: a
 * declared test file still on disk is still one its runs must pass, and an
 * undeclared absent test file still fails. The observation fails closed under
 * the one absence rule (`file-absence.ts`): only "no such path" reads as gone,
 * and any other refusal makes the whole observation unavailable, so an
 * unreadable test file can never pass for a deleted one.
 *
 * `lstat`, not `stat` or `access`: a dangling symlink at a declared path is
 * still a tracked file, not a deletion.
 */

import { lstatSync } from "node:fs";
import { join } from "node:path";
import { describeCause } from "./describe-cause";
import { isAbsence } from "./file-absence";

export type DeclaredDeletionObservation =
  /** The declared deletions observed absent, in declaration order. */
  | Readonly<{ ok: true; absent: readonly string[] }>
  /** Why one declared path's presence could not be observed. */
  | Readonly<{ ok: false; error: string }>;

const NOTHING_DECLARED: DeclaredDeletionObservation = Object.freeze({ ok: true, absent: Object.freeze([]) });

/**
 * The declared deletions under `repositoryRoot` that are gone. Declaring none
 * observes nothing. Never throws.
 */
export function observeDeclaredDeletions(repositoryRoot: string, deleted: readonly string[]): DeclaredDeletionObservation {
  if (deleted.length === 0) return NOTHING_DECLARED;
  const absent: string[] = [];
  for (const path of deleted) {
    try {
      lstatSync(join(repositoryRoot, path));
    } catch (cause) {
      if (!isAbsence(cause)) {
        return Object.freeze({ ok: false, error: `Declared Deletion ${path} could not be observed: ${describeCause(cause)}` });
      }
      absent.push(path);
    }
  }
  return Object.freeze({ ok: true, absent: Object.freeze(absent) });
}
