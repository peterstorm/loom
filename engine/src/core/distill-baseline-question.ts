/**
 * What one Distill Task attempt's starting code is judged against (ADR-0177),
 * read from the TaskGraph alone: the one place that says which files are the
 * Wave's own, which failures the plan expects, and what a retry owes.
 *
 * Apart from the judge (`distill-baseline.ts`) because it reads the retry
 * lineage, and `implementation-retry.ts` imports the judge's receipt parser.
 *
 * Pure.
 */

import { pendingAcceptanceFiles } from "./acceptance-contract";
import { declaredDeletions, retainedFiles } from "./declared-deletions";
import type { DistillBaselineQuestion } from "./distill-baseline";
import { observableEntries } from "./file-list-entry";
import { redBaselineBefore } from "./implementation-retry";
import type { Task, TaskGraph } from "../types";

/**
 * The baseline question of `task`'s live attempt. A file a Task of the Wave
 * declares as deleted is none of the Wave's files: no run can pass a file that
 * is gone, so counting it would make a retry impossible.
 */
export function distillBaselineQuestion(
  state: Pick<TaskGraph, "tasks" | "acceptance_contracts">,
  task: Task,
): DistillBaselineQuestion {
  const siblings = state.tasks.filter(({ id, wave }) => id !== task.id && wave === task.wave);
  return Object.freeze({
    scope: observableEntries(task.file_list ?? []),
    waveFiles: observableEntries(siblings.flatMap((sibling) => retainedFiles(sibling.file_list ?? [], declaredDeletions(sibling)))),
    pendingAcceptanceFiles: pendingAcceptanceFiles(state.acceptance_contracts ?? [], task, state.tasks),
    redBefore: redBaselineBefore(task),
  });
}
