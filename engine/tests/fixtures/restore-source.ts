/**
 * The commit the I6 repair restores from (`RestoreSource`), as a brief suite
 * supplies it in place of the shell's read: unread, or read at a revision
 * holding the given declared-artifact snapshots.
 */
import { DECLARED_ARTIFACT_BASELINE, type ArtifactSnapshot } from "../../src/core/artifact-baseline";
import type { RestoreSource } from "../../src/core/i6-restore-scope";
import type { RestoreSteps } from "../../src/core/implementation-brief";
import { nonEmpty, type NonEmpty } from "../../src/core/orchestration-contract";
import type { Task } from "../../src/types";
import { value } from "./parse-result";

/** A source the shell could not read: the repair restores nothing from a commit. */
export const UNREAD_RESTORE_SOURCE: RestoreSource = Object.freeze({ kind: "unread", reason: "the fixture reads no commit" });

/** The source read at `revision`, holding `entries` (path → snapshot). */
export function restoreSourceAt(revision: string, entries: Readonly<Record<string, ArtifactSnapshot>>): RestoreSource {
  const files = value(DECLARED_ARTIFACT_BASELINE.parse(Object.entries(entries).map(([artifact, snapshot]) => ({ artifact, snapshot }))));
  return Object.freeze({ kind: "read", revision, files });
}

const nonEmptyPaths = (paths: readonly string[]): NonEmpty<string> => {
  const listed = nonEmpty(paths);
  if (listed === null) throw new Error("fixture restore steps need at least one path");
  return listed;
};

/** Steps that restore `restored` from `revision`, then delete `deleted`. */
export const restoreFrom = (revision: string, restored: readonly string[], deleted: readonly string[] = []): RestoreSteps =>
  ({ fromCommit: { revision, files: nonEmptyPaths(restored) }, deleted });

/** Steps that only delete `deleted`. */
export const deleteOnly = (deleted: readonly string[]): RestoreSteps => ({ fromCommit: null, deleted: nonEmptyPaths(deleted) });

/** The source a Task's start commit is when it holds exactly the Task's proof baseline (`artifact_baseline`). */
export function proofBaselineSource(task: Pick<Task, "artifact_baseline" | "start_sha">, revision = task.start_sha ?? "f".repeat(40)): RestoreSource {
  return restoreSourceAt(revision, Object.fromEntries((task.artifact_baseline ?? []).map(({ artifact, snapshot }) => [artifact, snapshot])));
}
