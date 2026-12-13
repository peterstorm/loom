/**
 * The reads a comments-only scope is decided and settled from (ADR-0147): a
 * Review Basis's Review Packets from its Run Directory, and the comment
 * fingerprint of a repository file read without following a link. The Wave
 * Gate start reads basis packets through the same `loadBasisPackets` to
 * narrow a reviewer roster (ADR-0094), so a comments-only reopening and the
 * next gate's narrowing measure from the same frozen bytes.
 *
 * Effects only: which file changed beyond comments, and whether a Task can
 * take the scope, are the pure core's (`changedBeyondComments`,
 * `commentsOnlyTargetScope`).
 */

import type { CommentScopeObservation, CommentScopeObservations } from "../../core/comments-only-reopening";
import type { DomainResult } from "../../core/orchestration-contract";
import type { ObservedCommentFile } from "../../core/reopen-scope";
import { commentFingerprint, reviewFileContentOfBytes, type CommentFingerprint } from "../../core/reviewed-file";
import { reviewBasisOf } from "../../core/review-narrowing";
import { basisFrozenFiles, basisPacketView, type BasisPacket } from "../../core/wave-review-roles";
import { readRepositoryLeafNoFollow, type RepositoryLeaf } from "../../orchestration/repository-leaf";
import { openRunDirectory } from "../../orchestration/run-directory-handle";
import type { Task, TaskGraph } from "../../types";

/** The no-follow read of one repository leaf under the resolved root. */
export type CommentLeafReader = (realRoot: string, path: string) => DomainResult<RepositoryLeaf, string>;

/**
 * The Review Packets run `runId` issued its Wave reviewers, read from its Run
 * Directory under `runsRoot`, each with the role its request named; or why
 * they could not be read.
 */
export function loadBasisPackets(runsRoot: string, runId: string): DomainResult<readonly BasisPacket[], string> {
  const opened = openRunDirectory(runsRoot, runId);
  if (!opened.ok) return { ok: false, error: opened.error.message };
  const requests = opened.value.readIssuedRequests();
  if (!requests.ok) return { ok: false, error: requests.error.message };
  const packets: BasisPacket[] = [];
  for (const request of requests.value) {
    if (request.program !== "wave-gate" || request.attempt !== 1 || request.role === "spec-check-invoker") continue;
    const packet = opened.value.readContext(request.contextDigest);
    if (!packet.ok) return { ok: false, error: packet.error.message };
    packets.push(Object.freeze({ role: request.role, packet: packet.value }));
  }
  return { ok: true, value: Object.freeze(packets) };
}

const NOT_A_FILE: CommentFingerprint = Object.freeze({ kind: "not-a-file" });

/** The comment fingerprint of what a repository leaf holds. */
export function leafCommentFingerprint(path: string, leaf: RepositoryLeaf): CommentFingerprint {
  switch (leaf.kind) {
    case "absent": return commentFingerprint(path, Object.freeze({ kind: "absent" }));
    case "not-a-regular-file": return NOT_A_FILE;
    case "file": return commentFingerprint(path, reviewFileContentOfBytes(leaf.bytes));
    default: {
      const unreachable: never = leaf;
      return unreachable;
    }
  }
}

/** The comment fingerprint of `path` under `realRoot` now; throws when it cannot be read. */
export function readCommentFingerprint(
  realRoot: string,
  path: string,
  readLeaf: CommentLeafReader = readRepositoryLeafNoFollow,
): CommentFingerprint {
  const leaf = readLeaf(realRoot, path);
  if (!leaf.ok) throw new Error(`comment fingerprint of ${path}: ${leaf.error}`);
  return leafCommentFingerprint(path, leaf.value);
}

/**
 * What one Task's Review Basis froze and its worktree holds now, file by
 * file: the basis's packets read from `runsRoot` and proven to be the basis
 * (`basisFrozenFiles`), each frozen file's fingerprint beside the worktree's.
 * A worktree file that cannot be read throws: no scope is decided over it.
 */
export function observeCommentScope(
  task: Task,
  runsRoot: string,
  realRoot: string,
  readLeaf: CommentLeafReader = readRepositoryLeafNoFollow,
): CommentScopeObservation {
  const basis = reviewBasisOf(task);
  if (basis === undefined) return Object.freeze({ kind: "no-review-basis" });
  const packets = loadBasisPackets(runsRoot, basis.run_id);
  const view = packets.ok
    ? basisPacketView(basis.run_id, basis.packet_id, task.id, packets.value)
    : { ok: false as const, error: `basis run ${basis.run_id}: ${packets.error}` };
  const frozen = basisFrozenFiles(task, basis, view);
  if (!frozen.ok) return Object.freeze({ kind: "basis-unreadable", detail: frozen.error });
  const files = new Map<string, ObservedCommentFile>(frozen.value.map(({ path, content }) => [path, Object.freeze({
    before: commentFingerprint(path, content),
    current: readCommentFingerprint(realRoot, path, readLeaf),
  })]));
  return Object.freeze({
    kind: "observed",
    basis: Object.freeze({ runId: basis.run_id, authorityDigest: basis.authority_digest, packetId: basis.packet_id, headSha: basis.head_sha }),
    files,
  });
}

/** Each named Task's observation, by Task id; a Task the graph does not hold is left for the core to refuse. */
export function observeCommentScopes(
  graph: TaskGraph,
  taskIds: readonly string[],
  runsRoot: string,
  realRoot: string,
): CommentScopeObservations {
  return new Map(graph.tasks
    .filter(({ id }) => taskIds.includes(id))
    .map((task) => [task.id, observeCommentScope(task, runsRoot, realRoot)] as const));
}
