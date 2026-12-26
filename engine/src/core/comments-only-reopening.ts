/**
 * Whether a Task can be put under a comments-only scope (ADR-0149), the one
 * rule Task Reopening (`reopen-task --needs comments`) and the re-scope of a
 * pending full reopening (`rescope-reopening`) both apply, from what the
 * shell observed of the Task's Review Basis and worktree.
 *
 * A comments-only Proof is measured from the bytes the Wave Gate reviewed:
 * the Review Basis's frozen source, whose fingerprints the scope stores. So
 * the target needs a Review Basis the shell could read and prove, a frozen
 * Test-File Classification, at least one implementation file, a test file to
 * run when the policy waives regression, and no implementation file that has
 * already changed beyond its comments since that basis. A Distill Task and an
 * Acceptance Contract writer are refused as they are for a tests-only scope:
 * the first owes `behaviour-preserved`, the second's tests stay red.
 *
 * Pure: the shell reads the Run Directory and the worktree.
 */

import { policyOutsideAttestation } from "./attestation-mode";
import { declaredAsGone } from "./declared-deletions";
import { isDistillTask } from "./distill-task";
import type { DomainResult } from "./orchestration-contract";
import { redThenGreenScope, writtenContract } from "./proof-obligations";
import { classifyCommentsOnlyScope, commentsOnlyPartition, type CommentsOnlyScope, type ObservedCommentFile } from "./reopen-scope";
import { holdsBasis, type ReviewBasisAuthority } from "./review-narrowing";
import type { Task, TaskGraph } from "../types";

/**
 * What the shell observed of one target's Review Basis (ADR-0149): the basis
 * it read with each frozen file's basis and worktree fingerprints, the Task
 * holding no basis, or why the basis packets could not be read or proven.
 */
export type CommentScopeObservation =
  | Readonly<{ kind: "observed"; basis: ReviewBasisAuthority; files: ReadonlyMap<string, ObservedCommentFile> }>
  | Readonly<{ kind: "no-review-basis" }>
  | Readonly<{ kind: "basis-unreadable"; detail: string }>;

/** Each target's observation, by Task id. */
export type CommentScopeObservations = ReadonlyMap<string, CommentScopeObservation>;

/** The observations of an operation that names no comments-only scope. */
export const NO_COMMENT_SCOPE_OBSERVATIONS: CommentScopeObservations = new Map();

/** Why a Task cannot take a comments-only scope. */
export type CommentsOnlyRefusalKind =
  | "comments-only-distill-task"
  | "comments-only-contract-task"
  | "comments-only-unclassified"
  | "comments-only-no-implementation-files"
  | "comments-only-no-test-files"
  | "comments-only-no-review-basis"
  | "comments-only-basis-unreadable"
  | "comments-only-basis-moved"
  | "comments-only-file-unreviewed"
  | "comments-only-code-changed";

export type CommentsOnlyRefusal = Readonly<{ kind: CommentsOnlyRefusalKind; message: string }>;

const refuse = (kind: CommentsOnlyRefusalKind, message: string): DomainResult<never, CommentsOnlyRefusal> =>
  Object.freeze({ ok: false as const, error: Object.freeze({ kind, message }) });

/**
 * `task`'s comments-only scope, citing the reopening audited at `reopening`
 * in `task_reopening_history`, or why it cannot take one. `fallback` is how
 * the refusal tells the operator to proceed instead.
 */
export function commentsOnlyTargetScope(
  graph: TaskGraph,
  task: Task,
  reopening: number,
  observation: CommentScopeObservation | undefined,
  fallback: string,
): DomainResult<CommentsOnlyScope, CommentsOnlyRefusal> {
  const id = task.id;
  if (isDistillTask(task)) {
    return refuse("comments-only-distill-task", `${id} is a Distill Task; its pass owes behaviour-preserved over the Wave's code, not a comment fix; ${fallback}`);
  }
  const contract = writtenContract(redThenGreenScope(graph.verification_manifest, graph.acceptance_contracts ?? []), id);
  if (contract !== undefined) {
    return refuse("comments-only-contract-task", `${id} writes Acceptance Contract ${contract}, whose tests stay red by contract, so no passing run can prove it; ${fallback}`);
  }
  // The reopening ends attestation mode, so the policy judged is the one the Task leaves it with.
  const partition = commentsOnlyPartition(task.file_list ?? [], graph.verification_manifest, declaredAsGone(task), policyOutsideAttestation(task));
  if (!partition.ok) {
    switch (partition.error.kind) {
      case "classification-unfrozen":
        return refuse("comments-only-unclassified", `this TaskGraph froze no Test-File Classification, so a comments-only Proof cannot tell test files from implementation files; ${fallback}`);
      case "no-implementation-files":
        return refuse("comments-only-no-implementation-files", `${id}'s file_list names no implementation file, so there is no comment to fix; reopen it with --needs tests instead`);
      case "no-test-files-to-run":
        return refuse("comments-only-no-test-files", `${id}'s policy waives regression and its file_list names no test file, so no passing run could prove the comment fix breaks nothing; ${fallback}`);
      default: {
        const unreachable: never = partition.error;
        return unreachable;
      }
    }
  }
  if (observation === undefined || observation.kind === "no-review-basis") {
    return refuse("comments-only-no-review-basis", `${id} holds no Review Basis, so there are no reviewed bytes to measure a comment-only change from; ${fallback}`);
  }
  if (observation.kind === "basis-unreadable") {
    return refuse("comments-only-basis-unreadable", `${id}'s Review Basis could not be read: ${observation.detail}; check --runs-root names the Wave Gate runs root, or ${fallback}`);
  }
  if (!holdsBasis(task, observation.basis)) {
    return refuse("comments-only-basis-moved", `${id}'s Review Basis changed after it was read (run ${observation.basis.runId}); retry`);
  }
  const scope = classifyCommentsOnlyScope(partition.value, reopening, observation.files);
  if (scope.ok) return scope;
  switch (scope.error.kind) {
    case "file-unobserved":
      return refuse("comments-only-file-unreviewed", `${id}'s Review Basis (run ${observation.basis.runId}) froze no bytes of ${scope.error.path}; ${fallback}`);
    case "code-changed":
      return refuse("comments-only-code-changed", `${scope.error.artifacts.join(", ")} already differ from ${id}'s Review Basis (run ` +
        `${observation.basis.runId}) beyond comments, so a comments-only Proof could not tell that change from the attempt's own; ` +
        `restore the reviewed code first, or ${fallback}`);
    default: {
      const unreachable: never = scope.error;
      return unreachable;
    }
  }
}
