/**
 * What one Contract Revision writes to the repository, and how it takes that
 * back (ADR-0215): the patched frozen files and the skeletons their types
 * refresh. Every write goes through the no-clobber writer, so a file someone
 * changed meanwhile is never overwritten, neither by the revision nor by
 * putting the old bytes back.
 *
 * It remembers only what this run wrote. A file an earlier, interrupted run
 * had already patched is not in it, so a failure leaves that file as this run
 * found it.
 */

import type { PatchedFile } from "../core/contract-patch";
import type { SkeletonRevision } from "../core/contract-revision";
import { sha256Hex } from "../core/digest";
import type { DomainResult } from "../core/orchestration-contract";
import { samePlanPath } from "../core/plan-path-match";
import type { TaskGraph } from "../types";
import type { CanonicalRepositoryRoot } from "../utils/workspace-digest";
import { readRepositoryLeafNoFollow } from "./repository-leaf";
import { refreshRevisedSkeletons } from "./skeleton-revision";
import { renderSkeletonWriteResult, replaceRevisedFile } from "./skeleton-writer";

/** One file this run wrote: the text it held before, and the digest of what it holds since. */
type WrittenFile = Readonly<{ path: string; before: string; sha256: string }>;

export type RevisionWrites = Readonly<{
  /** Write each file that still holds its frozen bytes; the notes name prepared files left behind. Throws at the first that cannot be written. */
  patch: (files: readonly PatchedFile[]) => readonly string[];
  /** Refresh the contract's untouched skeletons from the types file as it is now. */
  refreshSkeletons: (graph: TaskGraph, contract: string) => DomainResult<SkeletonRevision, string>;
  /** Whether this run wrote anything that is not put back. */
  pending: () => boolean;
  /** Put back every file this run wrote, the last one first. The answer names each that could not be. */
  putBack: () => readonly string[];
}>;

/** The text of each recorded skeleton of the contract that can be read, by path. */
function skeletonTexts(root: string, graph: TaskGraph, contract: string): readonly (readonly [path: string, text: string])[] {
  return (graph.skeletons ?? []).filter((record) => record.contract === contract).flatMap(({ path }) => {
    const leaf = readRepositoryLeafNoFollow(root, path);
    return leaf.ok && leaf.value.kind === "file" ? [[path, leaf.value.bytes.toString("utf8")] as const] : [];
  });
}

export function openRevisionWrites(root: CanonicalRepositoryRoot): RevisionWrites {
  const written: WrittenFile[] = [];

  const patch = (files: readonly PatchedFile[]): readonly string[] =>
    files.filter(({ holds }) => holds === "frozen").flatMap(({ path, frozen, patched }) => {
      const result = replaceRevisedFile(root, path, sha256Hex(frozen), patched);
      if (result.kind !== "written") throw new Error(`the patch could not be written: ${renderSkeletonWriteResult(path, result)}`);
      written.push({ path, before: frozen, sha256: result.sha256 });
      return result.leftover === null ? [] : [renderSkeletonWriteResult(path, result)];
    });

  const refreshSkeletons = (graph: TaskGraph, contract: string): DomainResult<SkeletonRevision, string> => {
    const before = skeletonTexts(root, graph, contract);
    const refreshed = refreshRevisedSkeletons(root, graph, contract);
    if (!refreshed.ok) return refreshed;
    for (const [path, settlement] of refreshed.value.settlements) {
      const text = before.find(([recorded]) => samePlanPath(recorded, path))?.[1];
      if (settlement.kind !== "refreshed" || text === undefined || sha256Hex(text) === settlement.skeleton.engineSha256) continue;
      written.push({ path, before: text, sha256: settlement.skeleton.engineSha256 });
    }
    return refreshed;
  };

  const putBack = (): readonly string[] =>
    written.splice(0).reverse().flatMap(({ path, before, sha256 }) => {
      const result = replaceRevisedFile(root, path, sha256, before);
      return result.kind === "written" ? [] : [renderSkeletonWriteResult(path, result)];
    });

  return Object.freeze({ patch, refreshSkeletons, pending: () => written.length > 0, putBack });
}
