/**
 * How a file gets changed in the current Wave when no running Task may change
 * it: by the Task of that Wave that lists it, else by a Task added for it. It
 * is what an operator is told for a Problem Report (ADR-0178) and for settled
 * code that a revised contract breaks (ADR-0196).
 *
 * Pure.
 */

import { match } from "ts-pattern";
import type { Task, TaskGraph } from "../types";
import { dispatchHoldOf } from "./dispatch-holds";
import { isDistillTask } from "./distill-task";
import { listsFile } from "./plan-path-match";
import { quoteShellArgument } from "./shell-quoting";
import { deriveTaskImplementationDispatch } from "./task-implementation-dispatch";
import { pathAdmission } from "./task-rescope";

/** The Tasks that list `file`. A Distill Task lists its Wave's files and owns none. */
export const fileOwners = (graph: TaskGraph, file: string): readonly Task[] =>
  graph.tasks.filter((task) => !isDistillTask(task) && listsFile(task.file_list, file));

/** Does status owe `task`, of the current Wave, a dispatch now? Only then does `brief --task` render its brief. */
function dispatchOwed(graph: TaskGraph, task: Task): boolean {
  const reserved = new Set(graph.executing_tasks ?? []);
  return !reserved.has(task.id) && task.active_implementation_attempt === undefined && dispatchHoldOf(graph, reserved, task) === null &&
    deriveTaskImplementationDispatch(task, graph.export_bindings).kind === "dispatch";
}

/** The one owner of `file` in the current Wave changes it: reopened when it is implemented, else told in its brief. */
function repairByOwner(graph: TaskGraph, owner: Task, file: string): string {
  if (owner.status === "implemented") {
    return `helper orchestration reopen-task --wave ${owner.wave} --task ${owner.id} --reason ${quoteShellArgument(`<what is wrong in ${file}>`)}`;
  }
  const brief = `helper orchestration brief --task ${owner.id} --note ${quoteShellArgument(`<what to change in ${file}>`)}`;
  return dispatchOwed(graph, owner)
    ? `${owner.id} lists the file and is not implemented yet: ${brief}`
    : `${owner.id} lists the file and has no dispatch owed now; once status owes it: ${brief}`;
}

/** A Task added to the current Wave `wave` changes `file`, named as `pathAdmission` admits it. */
export const repairByAddedTask = (graph: TaskGraph, wave: number, file: string): string => {
  const addWith = (flag: string): string =>
    `helper orchestration add-task ${flag} ${quoteShellArgument(file)} --description '<the change>' --reason '<why>'`;
  return match(pathAdmission(graph, { id: "added-task", wave }, file))
    .with({ kind: "plain" }, () => addWith("--file"))
    .with({ kind: "sealed" }, () => addWith("--sealed-file"))
    .with({ kind: "barred" }, ({ why }) => `no Task can take the file (${why})`)
    .exhaustive();
};

/** The repair by the Task of the current Wave `wave` that lists `file`, or null when none does. */
export function repairInWave(graph: TaskGraph, wave: number, file: string): string | null {
  const owner = fileOwners(graph, file).find((task) => task.wave === wave && task.status !== "completed");
  return owner === undefined ? null : repairByOwner(graph, owner, file);
}
