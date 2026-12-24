/**
 * The Problem Reports of a TaskGraph (ADR-0178): whether one can be made,
 * which are open, what answers one, which hold a Wave Gate, and how status and
 * a settlement show them.
 *
 * A report is open until the operator answers it. Both lists it reads are
 * append-only: nothing here removes a report or changes an answer.
 *
 * Pure.
 */

import { match } from "ts-pattern";
import type { TaskGraph } from "../types";
import { frozenPaths } from "./acceptance-contract";
import { isDistillTask } from "./distill-task";
import type { ImplementationAuthorityDigest } from "./implementation-completion";
import { failure, isNonEmpty, success, type DomainResult, type NonEmpty } from "./orchestration-contract/identity";
import { samePlanPath } from "./plan-path-match";
import { problemReportPlace, type ProblemReport, type ReportedProblem } from "./problem-report";
import { problemKeyOf, type ProblemReportAnswer, type ProblemReportDecision, type ProblemReportRecord } from "./problem-report-record";
import { quoteShellArgument } from "./shell-quoting";
import type { TaskId } from "./task-id";

/** The two append-only lists of a TaskGraph. */
export type ProblemReportLog = Pick<TaskGraph, "problem_reports" | "problem_report_answers">;

// --- Making one ---

/** Why `report` is not one of its kind for a Task whose files are `fileList`, or null. Each refusal names what to send instead. */
function misplacedReport(graph: Pick<TaskGraph, "acceptance_contracts">, fileList: readonly string[], report: ProblemReport): string | null {
  return match(report)
    .with({ kind: "bug" }, () => null)
    .with({ kind: "scope-need" }, ({ file }) => fileList.some((listed) => samePlanPath(listed, file))
      ? `${file} is in the Task's own file list, so the Task may change it; a scope-need names a file outside the list`
      : null)
    .with({ kind: "contract-wrong" }, ({ file }) => {
      const frozen = (graph.acceptance_contracts ?? []).flatMap(({ acceptance }) => acceptance.map(({ path }) => path));
      if (frozen.some((path) => samePlanPath(path, file))) return null;
      return `no Acceptance Contract freezes ${file} as an acceptance test ` +
        `(${frozen.length === 0 ? "the TaskGraph has none" : `frozen: ${frozen.join(", ")}`}); report any other file with --kind bug or --kind scope-need`;
    })
    .exhaustive();
}

/** `report`, bound to Task `taskId`'s live implementation attempt, or why it cannot be made. */
export function reportFromLiveAttempt(
  graph: Pick<TaskGraph, "tasks" | "acceptance_contracts">,
  taskId: TaskId,
  report: ProblemReport,
): DomainResult<ReportedProblem, string> {
  const task = graph.tasks.find(({ id }) => id === taskId);
  if (task === undefined) return failure(`the TaskGraph holds no Task ${taskId}; name the Task your brief binds`);
  const attempt = task.active_implementation_attempt;
  if (attempt === undefined) return failure(`${taskId} has no live implementation attempt; only the agent of one reports a problem`);
  const misplaced = misplacedReport(graph, task.file_list ?? [], report);
  return misplaced === null ? success(Object.freeze({ taskId, attempt: attempt.authorityDigest, report })) : failure(misplaced);
}

/** Every report no answer names, oldest first. */
export function openProblemReports({ problem_reports: records = [], problem_report_answers: answers = [] }: ProblemReportLog): readonly ProblemReportRecord[] {
  const answered = new Set<string>(answers.map(({ reportId }) => reportId));
  return Object.freeze(records.filter(({ id }) => !answered.has(id)));
}

// --- The answer ---

const describeAnswer = ({ answer, reason, reference }: ProblemReportDecision): string =>
  `${answer}${reference === null ? "" : ` as ${reference}`}: ${reason}`;

const sameDecision = (left: ProblemReportDecision, right: ProblemReportDecision): boolean =>
  left.answer === right.answer && left.reason === right.reason && left.reference === right.reference;

/** `unchanged` is a repeat of the answer the report already holds. */
export type AnswerProblemReport =
  | Readonly<{ kind: "answered"; graph: TaskGraph; answer: ProblemReportAnswer }>
  | Readonly<{ kind: "unchanged"; answer: ProblemReportAnswer }>;

/** Append `decision` to report `reportId`; refused for an unknown report and for one that holds another answer. */
export function answerProblemReport(state: TaskGraph, reportId: string, decision: ProblemReportDecision): DomainResult<AnswerProblemReport, string> {
  const record = state.problem_reports?.find(({ id }) => id === reportId);
  if (record === undefined) {
    const open = openProblemReports(state).map(({ id }) => id);
    return failure(`no Problem Report ${reportId}; ${open.length === 0 ? "none is open" : `open: ${open.join(", ")}`}`);
  }
  const standing = state.problem_report_answers?.find((answer) => answer.reportId === record.id);
  if (standing !== undefined) {
    return sameDecision(standing, decision)
      ? success({ kind: "unchanged", answer: standing })
      : failure(`${record.id} is already answered ${describeAnswer(standing)}. An answer is never replaced`);
  }
  const answer: ProblemReportAnswer = Object.freeze({ schemaVersion: 1, reportId: record.id, ...decision });
  return success({ kind: "answered", graph: { ...state, problem_report_answers: [...(state.problem_report_answers ?? []), answer] }, answer });
}

// --- What the operator is shown ---

const answerCommand = ({ id }: ProblemReportRecord): string =>
  `helper orchestration answer-report --report ${id} --as fixed --reason '<what was done>' ` +
  "(or --as dismissed, or --as filed --reference '<issue id or URL>')";

const REPORT_NOUN: Readonly<Record<ProblemReport["kind"], string>> = Object.freeze({
  bug: "a bug",
  "scope-need": "a file it must not change",
  "contract-wrong": "a wrong acceptance test",
});

/** The reason of the last `fixed` answer to the problem `record` states again, or null when it is stated for the first time. */
function earlierFix({ problem_reports: records = [], problem_report_answers: answers = [] }: ProblemReportLog, record: ProblemReportRecord): string | null {
  const problem = problemKeyOf(record);
  const before = records.slice(0, records.findIndex(({ id }) => id === record.id)).filter((earlier) => problemKeyOf(earlier) === problem).at(-1);
  const answer = answers.find(({ reportId }) => reportId === before?.id);
  return answer?.answer === "fixed" ? answer.reason : null;
}

const describeReport = ({ id, taskId, report }: ProblemReportRecord, fixedBefore: string | null): string =>
  `${id}, ${taskId} reports ${REPORT_NOUN[report.kind]} at ${problemReportPlace(report)}: ${report.statement}` +
  (fixedBefore === null ? "" : ` (reported again: it was answered fixed before, with "${fixedBefore}")`);

/** The graph fields a recovery is chosen from. */
export type RecoveryGraph = ProblemReportLog & Pick<TaskGraph, "tasks" | "current_wave" | "acceptance_contracts">;

const lists = ({ file_list }: RecoveryGraph["tasks"][number], file: string): boolean =>
  (file_list ?? []).some((listed) => samePlanPath(listed, file));

/** How `file` gets changed when the reporting Task cannot: by the Task that lists it, or by an added one. A Distill Task lists its Wave's files and owns none. */
function repairOf({ tasks, current_wave: wave }: RecoveryGraph, file: string): string {
  const owners = tasks.filter((task) => !isDistillTask(task) && lists(task, file));
  const settled = owners.find((task) => task.status === "implemented" && task.wave === wave);
  if (settled !== undefined) {
    return `helper orchestration reopen-task --wave ${settled.wave} --task ${settled.id} --reason ${quoteShellArgument(`<what is wrong in ${file}>`)}`;
  }
  const outstanding = owners.find(({ status }) => status !== "implemented" && status !== "completed");
  if (outstanding !== undefined) {
    return `${outstanding.id} lists the file and is not implemented yet: helper orchestration brief --task ${outstanding.id} ` +
      `--note ${quoteShellArgument(`<what to change in ${file}>`)}`;
  }
  const flag = owners.some(({ status }) => status === "completed") ? "--sealed-file" : "--file";
  return `helper orchestration add-task ${flag} ${quoteShellArgument(file)} --description '<the change>' --reason '<why>'`;
}

/**
 * The operation that repairs the file a report names (ADR-0178). A file an
 * Acceptance Freeze covers changes only through a Contract Revision, whatever
 * the report's kind. A Task still pending can take the file it needs; every
 * other file is changed by the Task that owns it.
 */
export function problemReportRecovery(graph: RecoveryGraph, { taskId, report: { kind, file } }: ProblemReportRecord): string {
  const contract = (graph.acceptance_contracts ?? []).find((candidate) =>
    candidate.freeze.state !== "awaiting-red" && frozenPaths(candidate).some((path) => samePlanPath(path, file)));
  if (contract !== undefined) return `correct the frozen file, then: helper revise-contract --contract ${contract.id} --reason '<why>'`;
  const reporter = graph.tasks.find(({ id }) => id === taskId);
  if (kind !== "scope-need" || reporter?.status !== "pending" || isDistillTask(reporter)) return repairOf(graph, file);
  const sealed = graph.tasks.some((task) => task.status === "completed" && lists(task, file));
  return `helper orchestration rescope-task --task ${taskId} ${sealed ? "--add-sealed-file" : "--add-file"} ${quoteShellArgument(file)} --reason '<why>'`;
}

/** What a settlement adds to its message for the open reports `attempt` added, or null when it added none. */
export function newProblemReportsNotice(log: ProblemReportLog, attempt: ImplementationAuthorityDigest): string | null {
  const reports = openProblemReports(log).filter((record) => record.attempt === attempt);
  return reports.length === 0 ? null : `Problem Reports recorded, which hold the Wave Gate until answered: ${reports
    .map((record) => `${describeReport(record, earlierFix(log, record))} [answer: ${answerCommand(record)}]`).join("; ")}`;
}

/** Why Wave `wave`'s gate may not start: its open reports, each with its command. Null when it has none. */
export function openProblemReportsReason(log: ProblemReportLog, wave: number): string | null {
  const open = openProblemReports(log).filter((record) => record.wave === wave);
  return open.length === 0 ? null : [
    `FAILED: Wave ${wave} has ${open.length} open Problem Report(s). Act on each, then answer it:`,
    ...open.flatMap((record) => [`  ${describeReport(record, earlierFix(log, record))}`, `    answer: ${answerCommand(record)}`]),
  ].join("\n");
}

/** One open report as status shows it. `fixedBefore` is the reason of the `fixed` answer the problem came back after, null when it is new. */
export type ShownProblemReport = ProblemReportRecord & Readonly<{ fixedBefore: string | null; recovery: string; answerCommand: string }>;

export type ProblemReportsStatus =
  | Readonly<{ kind: "not-observed"; reason: string }>
  | Readonly<{ kind: "none-open" }>
  | Readonly<{ kind: "open"; reports: NonEmpty<ShownProblemReport> }>;

/** The open reports of a parsed graph, of every Wave: one of an earlier Wave or a removed Task still wants its answer. */
export function problemReportsStatus(
  parsed: Readonly<{ ok: true; value: RecoveryGraph }> | Readonly<{ ok: false; error: string }>,
): ProblemReportsStatus {
  if (!parsed.ok) return Object.freeze({ kind: "not-observed", reason: `the TaskGraph did not parse: ${parsed.error.slice(0, 300)}` });
  const graph = parsed.value;
  const reports = openProblemReports(graph).map((record): ShownProblemReport =>
    Object.freeze({ ...record, fixedBefore: earlierFix(graph, record), recovery: problemReportRecovery(graph, record), answerCommand: answerCommand(record) }));
  return isNonEmpty(reports) ? Object.freeze({ kind: "open", reports }) : Object.freeze({ kind: "none-open" });
}

/** The human status lines for the open reports. */
export const renderProblemReports = (status: ProblemReportsStatus): readonly string[] =>
  match(status)
    .with({ kind: "not-observed" }, ({ reason }) => [`- problemReports: not observed (${reason})`])
    .with({ kind: "none-open" }, () => ["- problemReports: none open"])
    .with({ kind: "open" }, ({ reports }) => [
      "- problemReports (each holds its Wave's gate until answered):",
      ...reports.flatMap((shown) => [
        `  - Wave ${shown.wave}, ${describeReport(shown, shown.fixedBefore)}`,
        `    recover: ${shown.recovery}`,
        `    answer: ${shown.answerCommand}`,
      ]),
    ])
    .exhaustive();
