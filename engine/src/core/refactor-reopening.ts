/**
 * Whether a Task can be put under a refactor scope (ADR-0151), the one rule
 * Task Reopening (`reopen-task --needs refactor`) and the re-scope of a
 * pending full reopening (`rescope-reopening --needs refactor`) both apply.
 *
 * A refactor Proof owes a green run of the Task's own tests before its first
 * implementation write, a changed implementation file, and passing tests. So
 * the target needs a frozen Test-File Classification of its `file_list` with
 * at least one implementation file and at least one test file. A Distill Task
 * and an Acceptance Contract writer are refused as they are for the other
 * scopes: the first owes `behaviour-preserved`, the second's tests stay red by
 * contract, so no green baseline could run them.
 *
 * Pure: it reads only the locked TaskGraph.
 */

import { declaredAsGone } from "./declared-deletions";
import { isDistillTask } from "./distill-task";
import type { DomainResult } from "./orchestration-contract";
import { redThenGreenScope, writtenContract } from "./proof-obligations";
import { classifyRefactorScope, type RefactorScope } from "./reopen-scope";
import type { Task, TaskGraph } from "../types";

/** Why a Task cannot take a refactor scope. */
export type RefactorRefusalKind =
  | "refactor-distill-task"
  | "refactor-contract-task"
  | "refactor-unclassified"
  | "refactor-no-implementation-files"
  | "refactor-no-test-files";

export type RefactorRefusal = Readonly<{ kind: RefactorRefusalKind; message: string }>;

const refuse = (kind: RefactorRefusalKind, message: string): DomainResult<never, RefactorRefusal> =>
  Object.freeze({ ok: false as const, error: Object.freeze({ kind, message }) });

/**
 * `task`'s refactor scope, citing the reopening audited at `reopening` in
 * `task_reopening_history`, or why it cannot take one. `fallback` is how the
 * refusal tells the operator to proceed instead.
 */
export function refactorTargetScope(
  graph: TaskGraph,
  task: Task,
  reopening: number,
  fallback: string,
): DomainResult<RefactorScope, RefactorRefusal> {
  const id = task.id;
  if (isDistillTask(task)) {
    return refuse("refactor-distill-task", `${id} is a Distill Task; its pass already owes behaviour-preserved over the Wave's code; ${fallback}`);
  }
  const contract = writtenContract(redThenGreenScope(graph.verification_manifest, graph.acceptance_contracts ?? []), id);
  if (contract !== undefined) {
    return refuse("refactor-contract-task", `${id} writes Acceptance Contract ${contract}, whose tests stay red by contract, so no green baseline can run them; ${fallback}`);
  }
  const scope = classifyRefactorScope(task.file_list ?? [], graph.verification_manifest, reopening, declaredAsGone(task));
  if (scope.ok) return scope;
  switch (scope.error.kind) {
    case "classification-unfrozen":
      return refuse("refactor-unclassified", `this TaskGraph froze no Test-File Classification, so a refactor Proof cannot tell test files from implementation files; ${fallback}`);
    case "no-implementation-files":
      return refuse("refactor-no-implementation-files", `${id}'s file_list names no implementation file, so there is nothing to refactor; reopen it with --needs tests instead`);
    case "no-test-files":
      return refuse("refactor-no-test-files", `${id}'s file_list names no test file, so no green baseline can run its own tests before the change; ` +
        `add one first (helper orchestration rescope-task after a full reopening), or ${fallback}`);
    default: {
      const unreachable: never = scope.error;
      return unreachable;
    }
  }
}
