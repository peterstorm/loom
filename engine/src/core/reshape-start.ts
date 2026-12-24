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
 * Only a first attempt is judged. A later one finds the Task's own change in
 * the repository, and files written since for the new shape. A Task another
 * scope reopened (`reopen_scope`) has its change in the repository too.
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
import { pathAdmissionRefusal, type PathFlags } from "./task-rescope";
import { describeUnanswered, reshapedTypes, unansweredReshapes, type ReshapeTaskView } from "./type-reshapes";
import type { Task, TaskGraph } from "../types";

const FLAGS: PathFlags = Object.freeze({ plain: "--add-file", sealed: "--add-sealed-file" });

const reshapeView = (task: Task): ReshapeTaskView => ({
  id: task.id,
  wave: task.wave,
  fileList: task.file_list ?? [],
  deletedFiles: declaredDeletions(task),
  reshapes: reshapedTypes(task),
});

const startsFirstAttempt = (task: Task): boolean =>
  task.reopen_scope === undefined && (task.implementation_attempt_history ?? []).length === 0;

/** The Tasks of `taskIds` whose reshapes a start judges, in roster order. */
const judgedTasks = (graph: TaskGraph, taskIds: readonly string[]): readonly Task[] =>
  graph.tasks.filter((task) => taskIds.includes(task.id) && reshapedTypes(task).length > 0 && startsFirstAttempt(task));

/** The read starting `taskIds` owes: the families of the types they reshape, nothing when none does. */
export const reshapeStartReadScope = (graph: TaskGraph, taskIds: readonly string[]): RemovalReadScope =>
  readScopeWith(removalReadScope([]), judgedTasks(graph, taskIds).flatMap((task) => reshapedTypes(task).map(({ path }) => path)));

/** How `task` can take `path`: the flag that adds it, or why it cannot. */
type Taking = Readonly<{ kind: "takes"; argument: string }> | Readonly<{ kind: "cannot"; why: string }>;

function taking(graph: TaskGraph, task: Task, path: string): Taking {
  const plain = pathAdmissionRefusal(graph, task, path, false, FLAGS);
  if (plain === null) return { kind: "takes", argument: `${FLAGS.plain} ${quoteShellArgument(path)}` };
  return pathAdmissionRefusal(graph, task, path, true, FLAGS) === null
    ? { kind: "takes", argument: `${FLAGS.sealed} ${quoteShellArgument(path)}` }
    : { kind: "cannot", why: plain };
}

/** One Task's refusal, none when its reshapes leave nothing broken: what they do, the command that takes the files, and the ones it cannot take. */
function refusalOf(graph: TaskGraph, task: Task, sources: RemovalSources): readonly string[] {
  const unanswered = unansweredReshapes(reshapeView(task), graph.tasks.map(reshapeView), sources);
  if (unanswered.length === 0) return [];
  const takings = [...new Set(unanswered.flatMap(({ references }) => references))].map((path) => taking(graph, task, path));
  const added = takings.flatMap((entry) => (entry.kind === "takes" ? [entry.argument] : []));
  const barred = takings.flatMap((entry) => (entry.kind === "cannot" ? [entry.why] : []));
  return [[
    `${task.id} ${unanswered.map(describeUnanswered).join("; it also ")}. Nothing in ${task.id}'s file_list or its Wave's deleted_files answers for them, so its attempt could not leave them working.`,
    ...(added.length === 0
      ? []
      : [`Take them: helper orchestration rescope-task --task ${task.id} ${added.join(" ")} --reason "<why>".`]),
    ...(barred.length === 0 ? [] : [`It cannot take these: ${barred.join("; ")}.`]),
    "Waive a file the change cannot break with --waive-file <path> in the same command.",
  ].join(" ")];
}

/** Why the Tasks `taskIds` may not start over `sources`, one refusal per Task, or null when they may. */
export function reshapeStartRefusals(graph: TaskGraph, taskIds: readonly string[], sources: RemovalSources): NonEmpty<string> | null {
  return nonEmpty(judgedTasks(graph, taskIds).flatMap((task) => refusalOf(graph, task, sources)));
}
