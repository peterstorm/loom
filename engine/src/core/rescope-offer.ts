/**
 * The `rescope-task` command that gives a Task files it does not list yet
 * (ADR-0193), so that work handed to a Task comes with the files it needs. It
 * is an offer: nothing here changes a file list. It judges whether the Task may
 * be re-scoped, how each file may join it and whether the Wave admits a
 * re-scope now. `rescope-task` can still refuse it, for a split coupled file
 * set for example.
 *
 * Pure.
 */

import { match } from "ts-pattern";
import type { TaskGraph } from "../types";
import { isNonEmpty, type NonEmpty } from "./orchestration-contract/identity";
import { quoteShellArgument } from "./shell-quoting";
import { pathAdmission, RESCOPE_FLAGS, rescopableTask, waveRefusal } from "./task-rescope";

/** What it takes for a Task to list some files: one command for those that can be added, and why each of the others cannot. */
export type RescopeOffer =
  | Readonly<{
    kind: "addable";
    command: string;
    /** Why the command is refused for now, or null when the Wave admits it. */
    waitsFor: string | null;
    barred: readonly string[];
  }>
  | Readonly<{ kind: "barred"; barred: NonEmpty<string> }>;

/** The offer for Task `taskId` to list `files`, each a path it does not list. */
export function rescopeOffer(graph: TaskGraph, taskId: string, files: NonEmpty<string>): RescopeOffer {
  const barredBy = (why: string): RescopeOffer => Object.freeze({ kind: "barred", barred: Object.freeze([why] as const) });
  const task = graph.tasks.find(({ id }) => id === taskId);
  if (task === undefined) return barredBy(`the TaskGraph holds no Task ${taskId}`);
  const standing = rescopableTask(graph, task);
  if (!standing.ok) return barredBy(standing.error.message);
  const judged = files.map((file) => match(pathAdmission(graph, task, file))
    .with({ kind: "plain" }, () => ({ flag: `${RESCOPE_FLAGS.plain} ${quoteShellArgument(file)}` }))
    .with({ kind: "sealed" }, () => ({ flag: `${RESCOPE_FLAGS.sealed} ${quoteShellArgument(file)}` }))
    .with({ kind: "barred" }, ({ why }) => ({ why }))
    .exhaustive());
  const flags = judged.flatMap((path) => "flag" in path ? [path.flag] : []);
  const barred = Object.freeze(judged.flatMap((path) => "why" in path ? [path.why] : []));
  if (flags.length === 0 && isNonEmpty(barred)) return Object.freeze({ kind: "barred", barred });
  return Object.freeze({
    kind: "addable",
    command: `helper orchestration rescope-task --task ${taskId} ${flags.join(" ")} --reason '<why>'`,
    waitsFor: waveRefusal(graph)?.message ?? null,
    barred,
  });
}

/** The command of an offer as a person reads it, with what it waits for. */
export const offeredCommand = ({ command, waitsFor }: Extract<RescopeOffer, { kind: "addable" }>): string =>
  waitsFor === null ? command : `${command} (refused for now: ${waitsFor})`;
