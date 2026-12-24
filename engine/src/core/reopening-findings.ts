/**
 * The Findings a Task reopening is for (ADR-0176, loom#331): named by id,
 * checked against what is open on the Task, recorded in the reopening's audit
 * and handed on by the engine, so no one retypes what a reviewer wrote.
 *
 * - `reopen-task` says for each Task with open Findings which of them it is
 *   for, or that it is for none of them (`judgeFindingGrounds`).
 * - The Task's brief carries each named Finding as its reviewer reported it
 *   (`core/reopening-findings-section`).
 * - Its next review is issued each named Finding, a decided advisory
 *   included, so every reviewer owes a verdict on it (`reopenedFindings`,
 *   read by `issuedPriorFindings`).
 *
 * Pure.
 */

import { parseFindingId } from "./findings";
import type { DomainResult } from "./orchestration-contract/identity";
import { parseTaskId, type TaskId } from "./task-id";
import type { Finding, ReopenedFinding, Task, TaskReopeningAudit } from "../types";

// Declared beside the audit that records it, so the schema root imports nothing from here.
export type { ReopenedFinding } from "../types";

/** What the operator answered for one reopened Task: one Finding it is for, or that it is for no open one. */
export type FindingGround =
  | (Readonly<{ kind: "finding" }> & ReopenedFinding)
  | Readonly<{ kind: "no-finding"; taskId: TaskId }>;

/** A Finding as commands, audits and briefs name it. */
export const reopenedFindingName = ({ taskId, findingId }: Readonly<{ taskId: string; findingId: string }>): string => `${taskId}:${findingId}`;

/** `<task-id>:<finding-id>`, as Loom prints a Finding of a Task, or null. */
export function parseReopenedFinding(raw: string): ReopenedFinding | null {
  const separator = raw.indexOf(":");
  const taskId = parseTaskId(raw.slice(0, Math.max(0, separator)));
  const findingId = parseFindingId(raw.slice(separator + 1));
  return taskId.ok && findingId !== null ? Object.freeze({ taskId: taskId.value, findingId }) : null;
}

/** The operator's `--finding` and `--no-finding` values over the reopened `taskIds`, each Task answered one way, or what is wrong with them. */
export function parseFindingGrounds(
  taskIds: readonly TaskId[],
  findings: readonly string[],
  noFindings: readonly string[],
): DomainResult<readonly FindingGround[], string> {
  const fail = (error: string) => Object.freeze({ ok: false as const, error });
  const grounds: FindingGround[] = [];
  for (const raw of findings) {
    const named = parseReopenedFinding(raw);
    if (named === null) return fail(`--finding must be <task-id>:<finding-id>, not '${raw}'`);
    if (!taskIds.includes(named.taskId)) return fail(`--finding ${raw} is of a Task no --task names`);
    if (findings.indexOf(raw) !== findings.lastIndexOf(raw)) return fail(`--finding ${raw} is given twice`);
    grounds.push(Object.freeze({ kind: "finding", ...named }));
  }
  for (const raw of noFindings) {
    const taskId = taskIds.find((id) => id === raw);
    if (taskId === undefined) return fail(`--no-finding ${raw} is not a Task a --task names`);
    if (noFindings.indexOf(raw) !== noFindings.lastIndexOf(raw)) return fail(`--no-finding ${raw} is given twice`);
    if (grounds.some((ground) => ground.taskId === taskId)) return fail(`${raw} is given both --finding and --no-finding`);
    grounds.push(Object.freeze({ kind: "no-finding", taskId }));
  }
  return Object.freeze({ ok: true, value: Object.freeze(grounds) });
}

/** The Findings `grounds` names, in the order given. */
export const namedFindings = (grounds: readonly FindingGround[]): readonly ReopenedFinding[] =>
  grounds.flatMap((ground) => (ground.kind === "finding" ? [Object.freeze({ taskId: ground.taskId, findingId: ground.findingId })] : []));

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
  grounds: readonly FindingGround[],
): DomainResult<readonly ReopenedFinding[], FindingGroundRefusal> {
  const refuse = (kind: FindingGroundRefusal["kind"], message: string) => Object.freeze({ ok: false as const, error: Object.freeze({ kind, message }) });
  const named: ReopenedFinding[] = [];
  for (const task of tasks) {
    const open = task.findings ?? [];
    const findings = namedFindings(grounds).filter(({ taskId }) => taskId === task.id);
    const closed = findings.find(({ findingId }) => !open.some(({ id }) => id === findingId));
    if (closed !== undefined) {
      return refuse("finding-not-open", `${reopenedFindingName(closed)} is not an open Finding of ${task.id}; ` +
        (open.length === 0 ? "it has none" : `its open Findings are ${openNames(task)}`));
    }
    if (open.length > 0 && !grounds.some(({ taskId }) => taskId === task.id)) {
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
 * The Findings the last reopening of `task` was for that are still open on it.
 * A reopening that returned the Task and named none of its Findings ends what
 * an earlier one named.
 */
export function reopenedFindings(
  task: Pick<Task, "id" | "findings">,
  reopenings: readonly TaskReopeningAudit[] | undefined,
): readonly Finding[] {
  const last = (reopenings ?? []).findLast(({ reopenedTaskIds }) => reopenedTaskIds.some((id) => id === task.id));
  const named = (last?.findings ?? []).filter(({ taskId }) => taskId === task.id);
  return Object.freeze((task.findings ?? []).filter(({ id }) => named.some(({ findingId }) => findingId === id)));
}
