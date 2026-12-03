/**
 * Wave lint scope: which of a Wave's written paths full-tier lint reads.
 *
 * A Task's `files_modified` is cumulative across its attempts, so it still
 * names a path an earlier attempt touched after the Task restored that path
 * byte-for-byte and was rescoped off it. Whole-file lint of such a path judges
 * only violations the Wave never introduced, and blocks the Wave Gate on them.
 *
 * The decision is byte attribution, the same notion implementation Proof uses
 * (`attributedChangedArtifacts`): a write counts only when the path's current
 * snapshot differs from a baseline the Task recorded before it ran. A path is
 * left out only when EVERY Task that wrote it proves it unchanged against
 * every baseline that Task holds for it; no baseline is no proof, so it lints.
 */
import type { ArtifactSnapshot } from "./artifact-baseline";

/** One Task's write of one path: the path's current snapshot and the
 *  snapshots the Task recorded for it before it ran (its population
 *  `artifact_baseline` entry, its `start_sha` bytes), all under the
 *  `declared-artifact` digest scheme. */
export type WaveWrite = Readonly<{
  path: string;
  current: ArtifactSnapshot;
  baselines: readonly ArtifactSnapshot[];
}>;

/** What one Task's baselines prove about one path it wrote. */
export type WaveWriteVerdict =
  /** The current bytes differ from a recorded baseline: this Wave changed it. */
  | "changed"
  /** The current bytes equal every recorded baseline: restored, or never changed. */
  | "unchanged"
  /** The Task recorded no baseline for the path: nothing proves it unchanged. */
  | "unbaselined";

function sameSnapshot(left: ArtifactSnapshot, right: ArtifactSnapshot): boolean {
  if (left.kind === "missing" || right.kind === "missing") return left.kind === right.kind;
  return left.digest === right.digest;
}

export function waveWriteVerdict(write: WaveWrite): WaveWriteVerdict {
  if (write.baselines.length === 0) return "unbaselined";
  return write.baselines.every((baseline) => sameSnapshot(baseline, write.current)) ? "unchanged" : "changed";
}

/** The paths full-tier lint reads, sorted and distinct: every written path
 *  except one each of its writes proves unchanged. */
export function waveLintScope(writes: readonly WaveWrite[]): readonly string[] {
  const linted = new Set(writes.filter((write) => waveWriteVerdict(write) !== "unchanged").map(({ path }) => path));
  return Object.freeze([...linted].sort());
}
