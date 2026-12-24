/**
 * A Task's Type Reshapes, judged again before its first attempt (loom#375,
 * ADR-0168).
 *
 * Decompose Admission judges a roster against the repository as it was before
 * the run. An earlier Wave then writes files of its own, and one of them can
 * depend on a type a later Task reshapes; a plan edit can take a dependent
 * file off that Task. Either way the Task would break a file it may not
 * change. So its first attempt starts only when every file that depends on the
 * changed shape now is in its `file_list`, deleted by its Wave, or waived.
 *
 * Only a first attempt is judged: once an agent has run for the Task, or a
 * scoped Reopening (`reopen_scope`) returned it, the repository may hold its
 * own change and files written for the new shape. That holds even when the
 * earlier attempt left nothing behind. A reservation no agent ran under
 * (`recordsNoRun`) is no attempt.
 *
 * The refusal is the whole remedy: one `rescope-task` command that takes every
 * file the Task may take, and why it may not take each of the others.
 *
 * Pure module: no I/O, no clock, no randomness.
 */

import { declaredDeletions } from "./declared-deletions";
import { nonEmpty, type NonEmpty } from "./orchestration-contract/identity";
import { readScopeWith, removalReadScope, type RemovalReadScope, type RemovalSources } from "./removals";
import { quoteShellArgument } from "./shell-quoting";
import { recordsNoRun } from "./reclaim-reason";
import { pathAdmission, RESCOPE_FLAGS } from "./task-rescope";
import { describeUnanswered, reshapedTypes, unansweredReshapes, type ReshapeTaskView } from "./type-reshapes";
import type { Task, TaskGraph } from "../types";

const reshapeView = (task: Task): ReshapeTaskView => ({
  id: task.id,
  wave: task.wave,
  fileList: task.file_list ?? [],
  deletedFiles: declaredDeletions(task),
  reshapes: reshapedTypes(task),
});

const startsFirstAttempt = (task: Task): boolean =>
  task.reopen_scope === undefined && (task.implementation_attempt_history ?? []).every(({ failureKinds }) => recordsNoRun(failureKinds));

/** The Tasks of `taskIds` whose reshapes a start judges, in roster order. */
const judgedTasks = (graph: TaskGraph, taskIds: readonly string[]): readonly Task[] =>
  graph.tasks.filter((task) => taskIds.includes(task.id) && reshapedTypes(task).length > 0 && startsFirstAttempt(task));

/** The read starting `taskIds` owes: the families of the types they reshape, nothing when none does. */
export const reshapeStartReadScope = (graph: TaskGraph, taskIds: readonly string[]): RemovalReadScope =>
  readScopeWith(removalReadScope([]), judgedTasks(graph, taskIds).flatMap((task) => reshapedTypes(task).map(({ path }) => path)));

/** One Task's refusal, none when its reshapes leave nothing broken: what they do, the command that takes the files, and the ones it cannot take. */
function refusalOf(graph: TaskGraph, task: Task, sources: RemovalSources): readonly string[] {
  const unanswered = unansweredReshapes(reshapeView(task), graph.tasks.map(reshapeView), sources);
  if (unanswered.length === 0) return [];
  const wanted = [...new Set(unanswered.flatMap(({ references }) => references))]
    .map((path) => ({ path, admission: pathAdmission(graph, task, path) }));
  const added = wanted.flatMap(({ path, admission }) =>
    (admission.kind === "barred" ? [] : [`${RESCOPE_FLAGS[admission.kind]} ${quoteShellArgument(path)}`]));
  const barred = wanted.flatMap(({ admission }) => (admission.kind === "barred" ? [admission.why] : []));
  const rescope = (flags: string): string => `helper orchestration rescope-task --task ${task.id} ${flags} --reason "<why>"`;
  return [[
    `${task.id} ${unanswered.map(describeUnanswered).join("; it also ")}. Nothing in ${task.id}'s file_list or its Wave's deleted_files answers for them, so its attempt could not leave them working.`,
    ...(added.length === 0 ? [] : [`Take them: ${rescope(added.join(" "))}.`]),
    ...(barred.length === 0 ? [] : [`It cannot take these: ${barred.join("; ")}.`]),
    added.length === 0
      ? `Waive a file the change cannot break: ${rescope("--waive-file <path>")}.`
      : "Waive a file the change cannot break with --waive-file <path> in the same command.",
  ].join(" ")];
}

/** Why the Tasks `taskIds` may not start over `sources`, one refusal per Task, or null when they may. */
export function reshapeStartRefusals(graph: TaskGraph, taskIds: readonly string[], sources: RemovalSources): NonEmpty<string> | null {
  return nonEmpty(judgedTasks(graph, taskIds).flatMap((task) => refusalOf(graph, task, sources)));
}
