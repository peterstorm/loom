/**
 * The end of a reopen scope while its Task stays pending or settles: the one
 * place the scope and its reopen baseline are dropped together with the Proof
 * derived from them. A terminal settlement ends it (ADR-0093, ADR-0149,
 * ADR-0151), and so does the operator's widening (ADR-0189).
 *
 * Pure.
 */

import type { RedThenGreenScope } from "./proof-obligations";
import { pendingProofUnder } from "./task-pending-proof";
import type { Task } from "../types";

export type PendingTask = Extract<Task, Readonly<{ status: "pending" }>>;

/**
 * Pending `task` without its reopen scope: its next attempt is a full
 * re-implementation. It gets a fresh pending Proof derived from its policy,
 * era and files, so it owes I6 unless it is a Test-File Task. A Test-File Task
 * instead gets its Test-File Task Proof (ADR-0144), which is not a
 * reopening's: it names no reopening and owes no
 * `implementation-files-unchanged`. Its receipts keep what failed.
 */
export function pendingWithoutScope(task: PendingTask, scope: RedThenGreenScope) {
  const { reopen_scope: _ended, reopen_baseline: _endedBaseline, ...rest } = task;
  return { ...rest, status: "pending" as const, proof: pendingProofUnder(rest, scope), revalidation_required: true as const };
}

/** `task` once its scoped lineage settled: without its reopen scope, or `task` itself when it carries none. */
export function withoutReopenScope(task: Task, scope: RedThenGreenScope): Task {
  if (task.reopen_scope === undefined) return task;
  if (task.status === "pending") return pendingWithoutScope(task, scope);
  const { reopen_scope: _ended, reopen_baseline: _endedBaseline, ...rest } = task;
  return rest;
}
