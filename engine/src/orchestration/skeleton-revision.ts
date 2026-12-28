/**
 * The Contract Revision's skeleton refresh (AD-10, FR-033), run by the
 * `revise-contract` handler under the TaskGraph lock, once the revision is
 * known to be admissible and before it is committed. Every binding of the
 * revised contract is re-resolved against its types file as it is on disk now,
 * and each skeleton record of the contract is planned by `planRecordRefresh`
 * (INV-4, through `presentSkeletonOf`):
 * - untouched → regenerated from the revised types through the writer's
 *   guarded refresh (INV-3), or adopted when its bytes already are the
 *   revised canonical bytes; settled `refreshed`, so its record takes origin
 *   `revision` and the new digests;
 * - modified → left on disk exactly as the implementer wrote it, settled
 *   `stale`, so its record is flagged `stale: { revision }`. A refresh the
 *   writer refuses as `modified` (the file changed after it was observed) is
 *   settled the same way (ADR-0057);
 * - deleted → nothing (the next registration regenerates it).
 * Every binding problem the revised types raise, and every other write the
 * writer refuses or fails, is a binding problem of the outcome; a prepared
 * name a write left behind is a non-blocking leftover of it. Writes precede
 * the commit: a revision that applies a patch puts them back when it fails
 * (`revision-writes.ts`, ADR-0215), any other leaves refreshed bytes that
 * content-addressed recognition adopts.
 */

import { NO_SKELETON_REVISION, skeletonRevisionOf, type SkeletonRevision, type SkeletonSettlement } from "../core/contract-revision";
import type { DomainResult } from "../core/orchestration-contract";
import { samePlanPath } from "../core/plan-path-match";
import type { LeftPreparedName, SkeletonProblem } from "../core/skeleton/problems";
import { planRecordRefresh, type RecordRefreshAction } from "../core/skeleton/refresh-plan";
import type { TaskGraph } from "../types";
import { typedContract } from "./frozen-surface-observation";
import { readRepositoryLeafNoFollow } from "./repository-leaf";
import { observeSkeletonPaths } from "./skeleton-observation";
import { canonicalContractSkeletons, frozenSkeletonPaths, leftPreparedNameAt, writeFailure, writePlanned } from "./skeleton-refresh";

/** What carrying out one action settled: one path's settlement (with the
 *  prepared name its write left, if any), or the problem that settled nothing. */
type Settled =
  | Readonly<{ kind: "settled"; path: string; settlement: SkeletonSettlement; leftover: LeftPreparedName | null }>
  | Readonly<{ kind: "failed"; problem: SkeletonProblem }>;

const STALE: SkeletonSettlement = Object.freeze({ kind: "stale" });

/** One file that was replaced: the text it held before, and the digest of what it holds since. */
export type ReplacedFile = Readonly<{ path: string; before: string; sha256: string }>;

/** The text a refresh is about to replace, or null when nothing is replaced or it cannot be read. */
function replacedText(root: string, action: RecordRefreshAction): string | null {
  if (action.kind !== "refresh") return null;
  const leaf = readRepositoryLeafNoFollow(root, action.candidate.skeleton.path);
  return leaf.ok && leaf.value.kind === "file" ? leaf.value.bytes.toString("utf8") : null;
}

/** Carry out one action through the writer, and settle its path; `replaced` hears of a file it wrote over. */
function settle(root: string, action: RecordRefreshAction, frozen: ReadonlySet<string>, replaced: (file: ReplacedFile) => void): Settled {
  if (action.kind === "stale") return { kind: "settled", path: action.record.path, settlement: STALE, leftover: null };
  const { path } = action.candidate.skeleton;
  const before = replacedText(root, action);
  const written = writePlanned(root, action, "revision", frozen);
  if (written.kind === "recorded") {
    const { contract, language, engineSha256, typesSha256 } = written.record;
    if (before !== null) replaced({ path, before, sha256: engineSha256 });
    const skeleton = Object.freeze({ contract, language, engineSha256, typesSha256 });
    return { kind: "settled", path, settlement: Object.freeze({ kind: "refreshed", skeleton }), leftover: written.leftover };
  }
  const { result } = written;
  return result.kind === "refused" && result.reason === "modified"
    ? { kind: "settled", path, settlement: STALE, leftover: leftPreparedNameAt(path, result.leftover) }
    : { kind: "failed", problem: writeFailure(path, result) };
}

/**
 * Regenerate the revised contract's untouched skeletons from its types file as
 * it is on disk now, and settle its modified ones and name every binding
 * problem. Writes through the writer; commits nothing (the handler does,
 * with the revision). Nothing for an unknown contract or one with no types file.
 * `replaced` hears of each file as it is written over, for a caller that may
 * have to put it back.
 */
export function refreshRevisedSkeletons(
  root: string,
  graph: TaskGraph,
  contractId: string,
  replaced: (file: ReplacedFile) => void = () => undefined,
): DomainResult<SkeletonRevision, string> {
  const found = (graph.acceptance_contracts ?? []).find(({ id }) => id === contractId);
  const contract = found === undefined ? null : typedContract(found);
  if (contract === null) return { ok: true, value: NO_SKELETON_REVISION };
  const bindings = (graph.export_bindings ?? []).filter((binding) => binding.contract === contractId);
  const records = (graph.skeletons ?? []).filter((record) => record.contract === contractId);
  if (bindings.length === 0 && records.length === 0) return { ok: true, value: NO_SKELETON_REVISION };
  const canonical = canonicalContractSkeletons(root, contract, bindings);
  if (!canonical.ok) return canonical;
  const { candidates } = canonical.value;
  const canonicalSha256 = (path: string): string | null =>
    candidates.find(({ skeleton }) => samePlanPath(skeleton.path, path))?.skeleton.sha256 ?? null;
  const observed = observeSkeletonPaths(root, records.map(({ path }) => path), canonicalSha256);
  if (!observed.ok) return observed;
  const frozen = frozenSkeletonPaths(graph);
  const settled = planRecordRefresh(records, observed.value.observations, candidates)
    .map((action) => settle(root, action, frozen, replaced));
  return {
    ok: true,
    value: skeletonRevisionOf(
      settled.flatMap((done) => (done.kind === "settled" ? [[done.path, done.settlement] as const] : [])),
      [
        ...canonical.value.problems,
        ...observed.value.problems,
        ...settled.flatMap((done) => (done.kind === "failed" ? [done.problem] : [])),
      ],
      settled.flatMap((done) => (done.kind === "settled" && done.leftover !== null ? [done.leftover] : [])),
    ),
  };
}
