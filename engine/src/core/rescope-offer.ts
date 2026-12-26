/**
 * The `rescope-task` command that gives a Task files it does not list yet
 * (ADR-0193), so that work handed to a Task comes with the files it needs. It
 * is an offer: nothing here changes a file list, and only a command the
 * operation admits now is printed.
 *
 * Pure.
 */

import { match } from "ts-pattern";
import type { TaskGraph } from "../types";
import { quoteShellArgument } from "./shell-quoting";
import { pathAdmission, RESCOPE_FLAGS, rescopableTask } from "./task-rescope";

export type RescopeOffer = Readonly<{
  /** The command that adds every admissible file, or null when there is none to add. */
  command: string | null;
  /** Why each of the others cannot be added. */
  barred: readonly string[];
}>;

/** What it takes for Task `taskId` to list `files`, each a path it does not list. */
export function rescopeOffer(graph: TaskGraph, taskId: string, files: readonly string[]): RescopeOffer {
  const offer = (flags: readonly string[], barred: readonly string[]): RescopeOffer => Object.freeze({
    command: flags.length === 0 ? null : `helper orchestration rescope-task --task ${taskId} ${flags.join(" ")} --reason '<why>'`,
    barred: Object.freeze(barred),
  });
  const task = graph.tasks.find(({ id }) => id === taskId);
  if (task === undefined) return offer([], [`the TaskGraph holds no Task ${taskId}`]);
  const standing = rescopableTask(graph, task);
  if (!standing.ok) return offer([], [standing.error.message]);
  const judged = files.map((file) => match(pathAdmission(graph, task, file))
    .with({ kind: "plain" }, () => ({ flag: `${RESCOPE_FLAGS.plain} ${quoteShellArgument(file)}` }))
    .with({ kind: "sealed" }, () => ({ flag: `${RESCOPE_FLAGS.sealed} ${quoteShellArgument(file)}` }))
    .with({ kind: "barred" }, ({ why }) => ({ why }))
    .exhaustive());
  return offer(judged.flatMap((path) => "flag" in path ? [path.flag] : []), judged.flatMap((path) => "why" in path ? [path.why] : []));
}
