/**
 * What one Contract Revision writes to the repository, and how it takes that
 * back (ADR-0215): the patched frozen files and the skeletons their types
 * refresh. Every write goes through the no-clobber writer: a file found changed
 * is refused, neither overwritten by the revision nor by putting the old bytes
 * back (for the window that remains, see `skeleton-writer.ts`).
 *
 * It remembers only what this run wrote. A file an earlier, interrupted run
 * had already patched is not in it, so a failure leaves that file as this run
 * found it.
 */

import type { PatchedFile } from "../core/contract-patch";
import type { SkeletonRevision } from "../core/contract-revision";
import { sha256Hex } from "../core/digest";
import type { DomainResult } from "../core/orchestration-contract";
import type { TaskGraph } from "../types";
import type { CanonicalRepositoryRoot } from "../utils/workspace-digest";
import { refreshRevisedSkeletons, type ReplacedFile } from "./skeleton-revision";
import { leftoverClause, renderSkeletonWriteResult, replaceRevisedFile, type PreparedNameLeftover } from "./skeleton-writer";

export type RevisionWrites = Readonly<{
  /** Write each file that still holds its frozen bytes. Throws at the first that cannot be written. */
  patch: (files: readonly PatchedFile[]) => void;
  /** Refresh the contract's untouched skeletons from the types file as it is now. */
  refreshSkeletons: (graph: TaskGraph, contract: string) => DomainResult<SkeletonRevision, string>;
  /** Whether this run wrote anything that is not put back. */
  pending: () => boolean;
  /** Put back every file this run wrote, the last one first. The answer names each that could not be. */
  putBack: () => readonly string[];
  /** Each prepared file that any write so far, putting back included, could not remove. */
  leftBehind: () => readonly string[];
}>;

export function openRevisionWrites(root: CanonicalRepositoryRoot): RevisionWrites {
  const written: ReplacedFile[] = [];
  const leftBehind: string[] = [];
  const noteLeftover = (path: string, leftover: PreparedNameLeftover | null): void => {
    if (leftover !== null) leftBehind.push(`${path}: written${leftoverClause(leftover)}`);
  };

  const patch = (files: readonly PatchedFile[]): void => {
    for (const { path, frozen, patched } of files.filter(({ holds }) => holds === "frozen")) {
      const result = replaceRevisedFile(root, path, sha256Hex(frozen), patched);
      if (result.kind !== "written") throw new Error(`the patch could not be written: ${renderSkeletonWriteResult(path, result)}`);
      written.push({ path, before: frozen, sha256: result.sha256 });
      noteLeftover(path, result.leftover);
    }
  };

  const refreshSkeletons = (graph: TaskGraph, contract: string): DomainResult<SkeletonRevision, string> => {
    const refreshed = refreshRevisedSkeletons(root, graph, contract, (file) => written.push(file));
    if (refreshed.ok) for (const leftover of refreshed.value.leftovers) noteLeftover(leftover.path, leftover);
    return refreshed;
  };

  const putBack = (): readonly string[] =>
    written.splice(0).reverse().flatMap(({ path, before, sha256 }) => {
      const result = replaceRevisedFile(root, path, sha256, before);
      if (result.kind !== "written") return [renderSkeletonWriteResult(path, result)];
      noteLeftover(path, result.leftover);
      return [];
    });

  return Object.freeze({ patch, refreshSkeletons, pending: () => written.length > 0, putBack, leftBehind: () => [...leftBehind] });
}
