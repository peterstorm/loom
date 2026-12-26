/**
 * The pending Proof a Task owes as it stands, shared by a revalidation that
 * re-derives it, the end of attestation mode, an escalation that ends a reopen
 * scope and the red-window waiver. `rescope-task` and `rescope-reopening`
 * derive their own over the files and scope they are writing. Pure.
 */

import {
  derivePendingTaskProof,
  taskRedThenGreenEra,
  testFileTaskFiles,
  type PendingTaskProof,
  type RedThenGreenScope,
} from "./proof-obligations";
import { declaredTaskFiles, taskArtifactScope } from "./task-artifact-expectation";
import { taskVerificationPolicy } from "./verification-policy";
import type { Task } from "../types";

/** Derived from the Task's own policy, declared artifacts, mode or reopen scope, and its I6 era under `scope`. */
export const pendingProofUnder = (task: Task, scope: RedThenGreenScope): PendingTaskProof => derivePendingTaskProof({
  verificationPolicy: taskVerificationPolicy(task),
  declaredArtifacts: task.file_list ?? [],
  ...taskArtifactScope(task, testFileTaskFiles(scope, declaredTaskFiles(task))),
  redThenGreen: taskRedThenGreenEra(scope, task.id),
});
