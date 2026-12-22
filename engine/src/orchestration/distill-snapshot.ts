/**
 * The Git adapter of the Distill Snapshot port (ADR-0068 §5,
 * `core/distill-snapshot.ts`): a Distill Task attempt's scope bytes as one
 * scope tree (`scope-tree-store.ts`), kept alive by
 * `refs/loom/distill/<authority digest>`. Capture points the ref at the tree,
 * restore writes the tree back, discard deletes the ref. A declared directory
 * is captured by the leaves the declared-artifact baseline hashes for it, so
 * "restored" and "equal to the attempt baseline" agree.
 *
 * Limit: a scope directory that was empty at capture is removed by a restore
 * when the attempt filled it; settlement's re-observation then reports the
 * difference as infrastructure rather than passing it.
 */
import { describeDistillSnapshotFailure, type DistillSnapshotPort, type DistillSnapshotResult } from "../core/distill-snapshot";
import { distillSnapshotRef } from "../core/distill-task";
import type { ResolvedBaseDirectory } from "../utils/no-follow-fs";
import { captureScopeTree, forgetScopeTree, keepScopeTree, readScopeTree, writeScopeTree, type ScopeTreeOutcome } from "./scope-tree-store";

/** The port's answer to an operation on `ref`. */
const answered = (ref: string, outcome: ScopeTreeOutcome<null>): DistillSnapshotResult => outcome.ok ? { ok: true, value: { ref } } : outcome;

function capture(root: ResolvedBaseDirectory, authorityDigest: string, scope: readonly string[]): DistillSnapshotResult {
  const ref = distillSnapshotRef(authorityDigest);
  const tree = captureScopeTree(root, scope);
  return tree.ok ? answered(ref, keepScopeTree(root, ref, tree.value)) : tree;
}

function restore(root: ResolvedBaseDirectory, authorityDigest: string, scope: readonly string[]): DistillSnapshotResult {
  const ref = distillSnapshotRef(authorityDigest);
  const tree = readScopeTree(root, ref);
  if (!tree.ok) return tree;
  return tree.value === null
    ? { ok: false, error: { kind: "no-snapshot", ref } }
    : answered(ref, writeScopeTree(root, scope, tree.value));
}

function discard(root: ResolvedBaseDirectory, authorityDigest: string): DistillSnapshotResult {
  const ref = distillSnapshotRef(authorityDigest);
  return answered(ref, forgetScopeTree(root, ref));
}

/**
 * Forget snapshots nothing reads any more, through `snapshots`. One that
 * cannot be forgotten is a leftover ref: it is noted on stderr and never
 * refuses or fails the registration or settlement that let it go.
 */
export function discardDistillSnapshots<Root extends string>(
  root: Root,
  authorityDigests: readonly string[],
  snapshots: DistillSnapshotPort<Root>,
): void {
  for (const authorityDigest of authorityDigests) {
    const discarded = snapshots.discard(root, authorityDigest);
    if (!discarded.ok) {
      process.stderr.write(`[loom] distill snapshot note: ${describeDistillSnapshotFailure(discarded.error)}\n`);
    }
  }
}

/** The production Distill Snapshot store: this repository's own object store and refs. */
export const gitDistillSnapshots: DistillSnapshotPort<ResolvedBaseDirectory> = Object.freeze({ capture, restore, discard });
