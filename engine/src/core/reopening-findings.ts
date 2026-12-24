/**
 * The Findings a Task reopening is for (ADR-0176, loom#331): named by id,
 * checked against what is open on the Task, recorded in the reopening's audit
 * and handed on by the engine, so no one retypes what a reviewer wrote.
 *
 * - `reopen-task` says for each Task with open Findings which of them it is
 *   for, or that it is for none of them (`judgeFindingGrounds`).
 * - The Task's brief carries each named Finding as its reviewer reported it
 *   (`core/reopening-findings-section`).
 * - It ends a deferral or dismissal of a named Finding recorded before it
 *   (`standingDispositions`), so the Task's next review is issued each one and
 *   every reviewer owes a verdict on it.
 *
 * Pure.
 */

import { effectiveDisposition, standingDispositions, type DecisionRecords } from "./advisory-disposition";
import { parseFindingId } from "./findings";
import type { DomainResult, NonEmpty } from "./orchestration-contract/identity";
import { parseTaskId, type TaskId } from "./task-id";
import type { Finding, ReopenedFinding, Task } from "../types";

/** What the operator answered for one reopened Task: the Findings it is for, or that it is for no open one. */
export type FindingGround =
  | Readonly<{ kind: "findings"; findings: NonEmpty<ReopenedFinding> }>
  | Readonly<{ kind: "no-finding" }>;

/** The operator's answers, one per Task id; a Task without one was not answered. */
export type FindingGrounds = ReadonlyMap<string, FindingGround>;

/** A Finding as commands, audits and briefs name it. */
export const reopenedFindingName = ({ taskId, findingId }: Readonly<{ taskId: string; findingId: string }>): string => `${taskId}:${findingId}`;

/** `<task-id>:<finding-id>`, as Loom prints a Finding of a Task, or null. */
export function parseReopenedFinding(raw: string): ReopenedFinding | null {
  const separator = raw.indexOf(":");
  const taskId = parseTaskId(raw.slice(0, Math.max(0, separator)));
  const findingId = parseFindingId(raw.slice(separator + 1));
  return taskId.ok && findingId !== null ? Object.freeze({ taskId: taskId.value, findingId }) : null;
}

/**
 * The operator's `--finding` and `--no-finding` values over the reopened
 * `taskIds`, at most one answer per Task, or what is wrong with them. Whether
 * a Task still owes an answer is `judgeFindingGrounds`' to say.
 */
export function parseFindingGrounds(
  taskIds: readonly TaskId[],
  findings: readonly string[],
  noFindings: readonly string[],
): DomainResult<FindingGrounds, string> {
  const fail = (error: string) => Object.freeze({ ok: false as const, error });
  const named = new Map<TaskId, NonEmpty<ReopenedFinding>>();
  for (const raw of findings) {
    const finding = parseReopenedFinding(raw);
    if (finding === null) return fail(`--finding must be <task-id>:<finding-id>, not '${raw}'`);
    if (!taskIds.includes(finding.taskId)) return fail(`--finding ${raw} is of a Task no --task names`);
    if (findings.indexOf(raw) !== findings.lastIndexOf(raw)) return fail(`--finding ${raw} is given twice`);
    const earlier = named.get(finding.taskId);
    named.set(finding.taskId, earlier === undefined ? [finding] : [...earlier, finding]);
  }
  const grounds = new Map<string, FindingGround>([...named].map(([taskId, of]) => [taskId, Object.freeze({ kind: "findings", findings: Object.freeze(of) })]));
  for (const raw of noFindings) {
    const taskId = taskIds.find((id) => id === raw);
    if (taskId === undefined) return fail(`--no-finding ${raw} is not a Task a --task names`);
    if (noFindings.indexOf(raw) !== noFindings.lastIndexOf(raw)) return fail(`--no-finding ${raw} is given twice`);
    if (grounds.has(taskId)) return fail(`${raw} is given both --finding and --no-finding`);
    grounds.set(taskId, Object.freeze({ kind: "no-finding" }));
  }
  return Object.freeze({ ok: true, value: grounds });
}

const findingsOf = (ground: FindingGround | undefined): readonly ReopenedFinding[] => (ground?.kind === "findings" ? ground.findings : []);

/** Every Finding `grounds` names. */
export const namedFindings = (grounds: FindingGrounds): readonly ReopenedFinding[] => [...grounds.values()].flatMap(findingsOf);

export type FindingGroundRefusal = Readonly<{ kind: "finding-not-open" | "findings-unnamed"; message: string }>;

const openNames = (task: Pick<Task, "id" | "findings">): string =>
  (task.findings ?? []).map(({ id }) => reopenedFindingName({ taskId: task.id, findingId: id })).join(", ");

/**
 * The Findings `grounds` names on the reopened `tasks`, in Task then Finding
 * order, so one reopening has one audit however it was typed. Refused: a
 * Finding that is not open on its Task, and a Task with open Findings that
 * neither names one nor says the reopening is for none.
 */
export function judgeFindingGrounds(
  tasks: readonly Pick<Task, "id" | "findings">[],
  grounds: FindingGrounds,
): DomainResult<readonly ReopenedFinding[], FindingGroundRefusal> {
  const refuse = (kind: FindingGroundRefusal["kind"], message: string) => Object.freeze({ ok: false as const, error: Object.freeze({ kind, message }) });
  const named: ReopenedFinding[] = [];
  for (const task of tasks) {
    const open = task.findings ?? [];
    const findings = findingsOf(grounds.get(task.id));
    const closed = findings.find(({ findingId }) => !open.some(({ id }) => id === findingId));
    if (closed !== undefined) {
      return refuse("finding-not-open", `${reopenedFindingName(closed)} is not an open Finding of ${task.id}; ` +
        (open.length === 0 ? "it has none" : `its open Findings are ${openNames(task)}`));
    }
    if (open.length > 0 && !grounds.has(task.id)) {
      return refuse("findings-unnamed", `${task.id} has open Findings (${openNames(task)}): name each one this reopening is for with ` +
        `--finding <task-id>:<finding-id>, or say it is for none of them with --no-finding ${task.id}`);
    }
    named.push(...open.flatMap(({ id }) => findings.filter(({ findingId }) => findingId === id)));
  }
  return Object.freeze({ ok: true, value: Object.freeze(named) });
}

/** Whether two reopenings are for the same Findings. */
export function sameReopenedFindings(left: readonly ReopenedFinding[], right: readonly ReopenedFinding[]): boolean {
  const names = new Set(left.map(reopenedFindingName));
  return names.size === right.length && right.every((finding) => names.has(reopenedFindingName(finding)));
}

/**
 * The Findings the operator last reopened `task` for that still ask for a fix:
 * open on it, and not deferred or dismissed since. A reopening that named the
 * Task but none of its Findings ends what an earlier one named; one that only
 * swept it back, as a Distill Task (ADR-0068), does not.
 */
export function reopenedFindings(graph: DecisionRecords, task: Pick<Task, "id" | "findings">): readonly Finding[] {
  const last = (graph.task_reopening_history ?? []).findLast(({ reopenedTaskIds, sweptDistillTaskIds }) =>
    reopenedTaskIds.some((id) => id === task.id) && sweptDistillTaskIds?.some((id) => id === task.id) !== true);
  const named = (last?.findings ?? []).filter(({ taskId }) => taskId === task.id);
  const standing = standingDispositions(graph);
  const asksForFix = (finding: Finding): boolean => (effectiveDisposition(task, finding, standing)?.decision ?? "fixed") === "fixed";
  return Object.freeze((task.findings ?? []).filter((finding) =>
    named.some(({ findingId }) => findingId === finding.id) && asksForFix(finding)));
}
