/**
 * Which Problem Reports are open, and which Wave's gate each one holds
 * (ADR-0178, ADR-0193). An open report holds the gate of the Wave it was made
 * in, until the operator hands it to a pending Task that lists its file. From
 * then on it holds that Task's Wave: the Task's brief and its reviewers' packets
 * carry it, and its gate waits for the operator's answer.
 *
 * Handovers are append-only and the latest one of a report stands. A handover
 * answers nothing.
 *
 * Pure.
 */

import type { Task, TaskGraph } from "../types";
import { problemReportPlace } from "./problem-report";
import type { ProblemReportHandover, ProblemReportRecord } from "./problem-report-record";

/** The three append-only lists of a TaskGraph that say what was reported, handed on and answered. */
export type ProblemReportLog = Pick<TaskGraph, "problem_reports" | "problem_report_handovers" | "problem_report_answers">;

/** Every report no answer names, oldest first. */
export function openProblemReports({ problem_reports: records = [], problem_report_answers: answers = [] }: ProblemReportLog): readonly ProblemReportRecord[] {
  const answered = new Set<string>(answers.map(({ reportId }) => reportId));
  return Object.freeze(records.filter(({ id }) => !answered.has(id)));
}

/** The latest handover of a report, or undefined when it was never handed on. */
export const standingHandover = ({ problem_report_handovers: handovers = [] }: ProblemReportLog, { id }: ProblemReportRecord): ProblemReportHandover | undefined =>
  handovers.findLast(({ reportId }) => reportId === id);

/** A report's standing handover, with the Task it names. */
export type HandedTo = Readonly<{ task: Task; handover: ProblemReportHandover }>;

/** The Task `record` is handed to, or null when it is handed to none. */
export function handedTo(graph: ProblemReportLog & Pick<TaskGraph, "tasks">, record: ProblemReportRecord): HandedTo | null {
  const handover = standingHandover(graph, record);
  if (handover === undefined) return null;
  const task = graph.tasks.find(({ id }) => id === handover.taskId);
  return task === undefined ? null : Object.freeze({ task, handover });
}

/** The open reports that hold Wave `wave`'s gate. */
export const reportsHolding = (graph: ProblemReportLog & Pick<TaskGraph, "tasks">, wave: number): readonly ProblemReportRecord[] =>
  openProblemReports(graph).filter((record) => (handedTo(graph, record)?.task.wave ?? record.wave) === wave);

/**
 * Why an open report would hold no gate, or null: its standing handover names a
 * Task that is not on the roster `taskIds`. A handover that was replaced, or
 * whose report is answered, may name a Task withdrawn since.
 */
export function strandedReportError(log: ProblemReportLog, taskIds: readonly string[]): string | null {
  const stranded = openProblemReports(log).flatMap((record) => standingHandover(log, record) ?? []).find(({ taskId }) => !taskIds.includes(taskId));
  return stranded === undefined ? null
    : `problem_report_handovers hands open report ${stranded.reportId} to ${stranded.taskId}, which is no Task of the TaskGraph`;
}

// --- What the Task's agent and its reviewers read ---

/** A report handed to one Task, and why. */
export type HandedReport = Readonly<{ record: ProblemReportRecord; reason: string }>;

/** The open reports handed to Task `taskId`: what its brief carries. */
export const openReportsHandedTo = (graph: ProblemReportLog & Pick<TaskGraph, "tasks">, taskId: string): readonly HandedReport[] =>
  Object.freeze(openProblemReports(graph).flatMap((record) => {
    const handed = handedTo(graph, record);
    return handed?.task.id === taskId ? [Object.freeze({ record, reason: handed.handover.reason })] : [];
  }));

/**
 * The reports Task `taskId` was to repair: what its reviewers' packets carry.
 * They are the ones handed to it last, less those the operator answered
 * `dismissed` or `filed`, which are no longer its to repair.
 *
 * A packet of a review in flight reads the same each time. The Wave Gate
 * starts once every report that holds the Wave is answered or handed on, an
 * answer is final, and a Task under review is not pending, so none is handed
 * to it.
 */
export function reportsToJudge(log: ProblemReportLog, taskId: string): readonly HandedReport[] {
  const elsewhere = new Set<string>((log.problem_report_answers ?? []).filter(({ answer }) => answer !== "fixed").map(({ reportId }) => reportId));
  return Object.freeze((log.problem_reports ?? []).filter(({ id }) => !elsewhere.has(id)).flatMap((record) => {
    const standing = standingHandover(log, record);
    return standing?.taskId === taskId ? [Object.freeze({ record, reason: standing.reason })] : [];
  }));
}

/** One handed report, as the Task's brief and its reviewers read it. */
export const handedReportLine = ({ record: { id, taskId, wave, report }, reason }: HandedReport): string =>
  `- ${id} (${taskId}, Wave ${wave}) at ${problemReportPlace(report)}: ${report.statement}\n  Handed on because: ${reason}`;

