/**
 * The end of a reopen scope while its Task stays pending or settles: the one
 * place the scope and its reopen baseline are dropped together with the Proof
 * derived from them. A terminal settlement ends it (ADR-0093, ADR-0149,
 * ADR-0151), and so does the operator's widening (ADR-0189).
 *
 * Pure.
 */

import { derivePendingTaskProof, taskRedThenGreenEra, testFileTaskFiles, type RedThenGreenScope } from "./proof-obligations";
import { declaredTaskFiles, taskArtifactScope } from "./task-artifact-expectation";
import { taskVerificationPolicy } from "./verification-policy";
import type { Task } from "../types";

/**
 * `task` without its reopen scope, or `task` itself when it carries none. A
 * Task still pending gets a fresh pending Proof derived from its policy, era
 * and files, so it owes I6 unless it is a Test-File Task: its next attempt is
 * a full re-implementation. A Test-File Task instead gets its Test-File Task
 * Proof (ADR-0144), which is not a reopening's: it names no reopening and owes
 * no `implementation-files-unchanged`. Its receipts keep what failed.
 */
export function withoutReopenScope(task: Task, scope: RedThenGreenScope): Task {
  if (task.reopen_scope === undefined) return task;
  const { reopen_scope: _ended, reopen_baseline: _endedBaseline, ...rest } = task;
  if (task.status !== "pending") return rest;
  return {
    ...rest,
    status: "pending",
    proof: derivePendingTaskProof({
      verificationPolicy: taskVerificationPolicy(task),
      declaredArtifacts: task.file_list ?? [],
      ...taskArtifactScope(rest, testFileTaskFiles(scope, declaredTaskFiles(rest))),
      redThenGreen: taskRedThenGreenEra(scope, task.id),
    }),
    revalidation_required: true,
  };
}
