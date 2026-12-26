/**
 * Handing an open Problem Report to the Task that will repair it (ADR-0193):
 * the operator's decision, admitted only for a Task whose brief can still carry
 * the report and that may change the file it names. What a handover means for
 * the gates is `problem-report-holds.ts`.
 *
 * Pure.
 */

import type { Task, TaskGraph } from "../types";
import { isDistillTask } from "./distill-task";
import { failure, success, type DomainResult } from "./orchestration-contract/identity";
import { listsFile, openProblemReports, standingHandover } from "./problem-report-holds";
import type { HandoverDecision, ProblemReportHandover } from "./problem-report-record";
import { rescopeOffer } from "./rescope-offer";

/** `unchanged` is a repeat of the handover that stands. */
export type HandReport = Readonly<{ kind: "handed" | "unchanged"; graph: TaskGraph; handover: ProblemReportHandover }>;

/** Why `task` cannot be handed a report on `file`, or null. A refusal for the file names the re-scope that gives it to the Task. */
function handoverRefusal(graph: TaskGraph, task: Task, file: string): string | null {
  if (isDistillTask(task)) return `${task.id} is a Distill Task, which repairs nothing; name a Task that lists ${file}`;
  if (task.status !== "pending") return `${task.id} is ${task.status}; a report is handed to a pending Task, whose brief can still carry it`;
  if (task.active_implementation_attempt !== undefined || (graph.executing_tasks ?? []).includes(task.id)) {
    return `${task.id} is being implemented, and its brief is already out; hand the report on once that attempt has settled`;
  }
  if (listsFile(task.file_list, file)) return null;
  const { command, barred } = rescopeOffer(graph, task.id, [file]);
  return `${task.id} does not list ${file}, so it may not change it; ` +
    (command === null ? `and it cannot take the file (${barred.join("; ")})` : `give it the file first: ${command}`);
}

/** Hand open report `reportId` to the Task `decision` names. */
export function handProblemReport(graph: TaskGraph, reportId: string, decision: HandoverDecision): DomainResult<HandReport, string> {
  const open = openProblemReports(graph);
  const record = open.find(({ id }) => id === reportId);
  if (record === undefined) {
    return failure(`no open Problem Report ${reportId}; ${open.length === 0 ? "none is open" : `open: ${open.map(({ id }) => id).join(", ")}`}`);
  }
  const standing = standingHandover(graph, record);
  if (standing !== undefined && standing.taskId === decision.taskId && standing.reason === decision.reason) {
    return success(Object.freeze({ kind: "unchanged", graph, handover: standing }));
  }
  const task = graph.tasks.find(({ id }) => id === decision.taskId);
  if (task === undefined) return failure(`the TaskGraph holds no Task ${decision.taskId}`);
  const refused = handoverRefusal(graph, task, record.report.file);
  if (refused !== null) return failure(refused);
  const handover: ProblemReportHandover = Object.freeze({ schemaVersion: 1, reportId: record.id, ...decision });
  return success(Object.freeze({
    kind: "handed", handover, graph: { ...graph, problem_report_handovers: [...(graph.problem_report_handovers ?? []), handover] },
  }));
}
