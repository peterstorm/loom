/**
 * Wave lint scope: which of a Wave's written paths full-tier lint reads.
 *
 * A Task's `files_modified` is cumulative across its attempts, so it still
 * names a path an earlier attempt touched after the Task restored that path
 * byte-for-byte and was rescoped off it. Whole-file lint of such a path judges
 * only violations the Wave never introduced, and blocks the Wave Gate on them.
 *
 * The decision is a byte comparison under the `declared-artifact` digest
 * scheme, the same one `changedDeclaredArtifacts` makes (`snapshotEquals`): a
 * write counts only when the path's current snapshot differs from a baseline
 * the Task recorded before it ran. The baselines that count for one path are
 * the Task's population `artifact_baseline` entry for exactly that path and
 * the path's bytes at the Task's `start_sha`. A path is left out only when
 * EVERY Task that wrote it proves it unchanged against every baseline that
 * Task holds for it; no baseline is no proof, so it lints.
 */
import { compareStrings } from "./ordering";
import { snapshotEquals, type ArtifactBaseline, type ArtifactSnapshot } from "./artifact-baseline";
import type { ReviewPath } from "./review-packet";

type DeclaredBaseline = ArtifactBaseline<"declared-artifact">;

/** One Task's writes and the baselines it recorded before it ran, every one
 *  hashed under the `declared-artifact` scheme:
 *  - `current`: each path the Task wrote (its canonical `files_modified`) and
 *    the path's snapshot now;
 *  - `population`: its parsed `artifact_baseline`, or `undefined` when the
 *    Task carries none (an entry for a path it did not write is ignored);
 *  - `atStart`: its written paths' bytes at its `start_sha`, or `undefined`
 *    when it recorded no `start_sha`. */
export type TaskWaveWrites = Readonly<{
  current: DeclaredBaseline;
  population: DeclaredBaseline | undefined;
  atStart: DeclaredBaseline | undefined;
}>;

/** What one Task's baselines prove about one path it wrote. */
export type WaveWriteVerdict =
  /** The current bytes differ from a recorded baseline: this Wave changed it. */
  | "changed"
  /** The current bytes equal every recorded baseline: restored, or never changed. */
  | "unchanged"
  /** The Task recorded no baseline for the path: nothing proves it unchanged. */
  | "unbaselined";

export type TaskWriteVerdict = Readonly<{ path: ReviewPath; verdict: WaveWriteVerdict }>;

/** The full-tier lint scope of one Wave. `linted` and `dropped` are each
 *  sorted and distinct, disjoint, and together exactly the written paths. */
export type WaveLintScope = Readonly<{
  /** The paths full-tier lint reads. */
  linted: readonly ReviewPath[];
  /** The written paths every writing Task proves unchanged. */
  dropped: readonly ReviewPath[];
}>;

function snapshotsByPath(baseline: DeclaredBaseline | undefined): ReadonlyMap<ReviewPath, ArtifactSnapshot> {
  return new Map((baseline ?? []).map(({ artifact, snapshot }) => [artifact, snapshot] as const));
}

function verdictAgainst(current: ArtifactSnapshot, baselines: readonly ArtifactSnapshot[]): WaveWriteVerdict {
  if (baselines.length === 0) return "unbaselined";
  return baselines.every((baseline) => snapshotEquals(baseline, current)) ? "unchanged" : "changed";
}

/** The verdict on each path one Task wrote, in `current` order. */
export function taskWriteVerdicts(writes: TaskWaveWrites): readonly TaskWriteVerdict[] {
  const population = snapshotsByPath(writes.population);
  const atStart = snapshotsByPath(writes.atStart);
  return Object.freeze(writes.current.map(({ artifact, snapshot }): TaskWriteVerdict => {
    const baselines = [population.get(artifact), atStart.get(artifact)].filter((recorded) => recorded !== undefined);
    return Object.freeze({ path: artifact, verdict: verdictAgainst(snapshot, baselines) });
  }));
}

const sortedDistinct = (paths: Iterable<ReviewPath>): readonly ReviewPath[] =>
  Object.freeze([...new Set(paths)].sort(compareStrings));

/** Every written path is linted except one that every write of it proves
 *  unchanged; those are reported as dropped. */
export function waveLintScope(tasks: readonly TaskWaveWrites[]): WaveLintScope {
  const verdicts = tasks.flatMap(taskWriteVerdicts);
  const linted = new Set(verdicts.filter(({ verdict }) => verdict !== "unchanged").map(({ path }) => path));
  return Object.freeze({
    linted: sortedDistinct(linted),
    dropped: sortedDistinct(verdicts.map(({ path }) => path).filter((path) => !linted.has(path))),
  });
}
