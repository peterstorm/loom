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
 * (`recordsNoRun`) is no attempt, whether its receipt is in the history or the
 * start itself is about to reclaim it.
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
import { reclaimFailureKinds, recordsNoRun, type JudgedReclaim } from "./reclaim-reason";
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

/** The Tasks one spawn starts, and the reservations it first reclaims from agents that are gone, whose receipts no history holds yet. */
export type BatchStart = Readonly<{ taskIds: readonly string[]; reclaims: ReadonlyMap<string, JudgedReclaim> }>;

function startsFirstAttempt(task: Task, reclaim: JudgedReclaim | undefined): boolean {
  const ended = [...(task.implementation_attempt_history ?? []).map(({ failureKinds }) => failureKinds), ...(reclaim === undefined ? [] : [reclaimFailureKinds(reclaim)])];
  return task.reopen_scope === undefined && ended.every(recordsNoRun);
}

/** The Tasks whose reshapes `start` judges, in roster order. */
const judgedTasks = (graph: TaskGraph, { taskIds, reclaims }: BatchStart): readonly Task[] =>
  graph.tasks.filter((task) => taskIds.includes(task.id) && reshapedTypes(task).length > 0 && startsFirstAttempt(task, reclaims.get(task.id)));

/** The read `start` owes: the families of the types its Tasks reshape, nothing when none does. */
export const reshapeStartReadScope = (graph: TaskGraph, start: BatchStart): RemovalReadScope =>
  readScopeWith(removalReadScope([]), judgedTasks(graph, start).flatMap((task) => reshapedTypes(task).map(({ path }) => path)));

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

/** Why the Tasks of `start` may not start over `sources`, one refusal per Task, or null when they may. */
export function reshapeStartRefusals(graph: TaskGraph, start: BatchStart, sources: RemovalSources): NonEmpty<string> | null {
  return nonEmpty(judgedTasks(graph, start).flatMap((task) => refusalOf(graph, task, sources)));
}
