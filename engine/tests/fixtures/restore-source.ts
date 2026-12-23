/**
 * The commit the I6 repair restores from (`RestoreSourceRead`), as a brief
 * suite supplies it in place of the shell's read: unread, or read at a
 * revision holding the given declared-artifact snapshots. Also the
 * declared-artifact baselines those snapshots build, and the repair's steps.
 */
import { DECLARED_ARTIFACT_BASELINE, type ArtifactBaseline, type ArtifactSnapshot } from "../../src/core/artifact-baseline";
import type { RestoreSourceRead, RestoreSteps } from "../../src/core/i6-restore-scope";
import { nonEmpty, type NonEmpty } from "../../src/core/orchestration-contract";
import type { Task } from "../../src/types";
import { value } from "./parse-result";

/** Declared-artifact snapshots by path. */
export type SnapshotsByPath = Readonly<Record<string, ArtifactSnapshot>>;

/** `snapshots` as baseline entries, in key order: the stored shape of `artifact_baseline`. */
export const baselineEntries = (snapshots: SnapshotsByPath): readonly Readonly<{ artifact: string; snapshot: ArtifactSnapshot }>[] =>
  Object.entries(snapshots).map(([artifact, snapshot]) => ({ artifact, snapshot }));

/** `snapshots` parsed as a declared-artifact baseline. */
export const baselineOf = (snapshots: SnapshotsByPath): ArtifactBaseline<"declared-artifact"> =>
  value(DECLARED_ARTIFACT_BASELINE.parse(baselineEntries(snapshots)));

/** A source the shell could not read: the repair restores nothing from a commit. */
export const UNREAD_RESTORE_SOURCE: RestoreSourceRead = Object.freeze({ kind: "unread", reason: "the fixture reads no commit" });

/** The source read at `revision`, holding `entries` (path → snapshot). */
export function restoreSourceAt(revision: string, entries: SnapshotsByPath): RestoreSourceRead {
  return Object.freeze({ kind: "read", revision, files: baselineOf(entries) });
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
export function proofBaselineSource(task: Pick<Task, "artifact_baseline" | "start_sha">, revision = task.start_sha ?? "f".repeat(40)): RestoreSourceRead {
  return restoreSourceAt(revision, Object.fromEntries((task.artifact_baseline ?? []).map(({ artifact, snapshot }) => [artifact, snapshot])));
}
