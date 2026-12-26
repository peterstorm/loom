/**
 * The Problem Reports of a TaskGraph (ADR-0178): whether one can be made, what
 * answers one, what repairs one, and how the Wave Gate, status and a settlement
 * show them. Which are open and which Wave each holds is
 * `problem-report-holds.ts`.
 *
 * A report is open until the operator answers it. The lists it reads are
 * append-only: nothing here removes a report or changes an answer.
 *
 * Pure.
 */

import { match } from "ts-pattern";
import type { Task, TaskGraph } from "../types";
import { frozenPaths } from "./acceptance-contract";
import { dispatchHoldOf } from "./dispatch-holds";
import { isDistillTask } from "./distill-task";
import type { ImplementationAuthorityDigest } from "./implementation-completion";
import { failure, isNonEmpty, success, type DomainResult, type NonEmpty } from "./orchestration-contract/identity";
import { problemReportPlace, type ProblemReport, type ReportedProblem } from "./problem-report";
import type { CollectedReports } from "./problem-report-collection";
import { listsFile } from "./plan-path-match";
import { repairObstacle } from "./problem-report-handover";
import { handedTo, openProblemReports, reportsHolding, type ProblemReportLog } from "./problem-report-holds";
import { problemKeyOf, type ProblemReportAnswer, type ProblemReportDecision, type ProblemReportRecord } from "./problem-report-record";
import { offeredCommand, rescopeOffer } from "./rescope-offer";
import { quoteShellArgument } from "./shell-quoting";
import type { TaskId } from "./task-id";
import { deriveTaskImplementationDispatch } from "./task-implementation-dispatch";
import { pathAdmission } from "./task-rescope";

// --- Making one ---

/** Why `report` is not one of its kind for a Task whose files are `fileList`, or null. Each refusal names what to send instead. */
function misplacedReport(graph: Pick<TaskGraph, "acceptance_contracts">, fileList: readonly string[], report: ProblemReport): string | null {
  return match(report)
    .with({ kind: "bug" }, () => null)
    .with({ kind: "scope-need" }, ({ file }) => listsFile(fileList, file)
      ? `${file} is in the Task's own file list, so the Task may change it; a scope-need names a file outside the list`
      : null)
    .with({ kind: "contract-wrong" }, ({ file }) => {
      const frozen = (graph.acceptance_contracts ?? []).flatMap(({ acceptance }) => acceptance.map(({ path }) => path));
      if (listsFile(frozen, file)) return null;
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

/** The command that answers a report `fixed`, and nothing else: a consumer of the JSON may run it once the reason is filled in. */
const answerCommand = ({ id }: ProblemReportRecord): string =>
  `helper orchestration answer-report --report ${id} --as fixed --reason '<what was done>'`;

/** The answers beside `fixed`, as a person reads them after the command. */
const OTHER_ANSWERS = "(or --as dismissed, or --as filed --reference '<issue id or URL>')";

const REPORT_NOUN: Readonly<Record<ProblemReport["kind"], string>> = Object.freeze({
  bug: "a bug",
  "scope-need": "a file it must not change",
  "contract-wrong": "a wrong acceptance test",
});

/** The reason of the last `fixed` answer to the problem `record` states again, or null when it is stated for the first time. */
function earlierFix({ problem_reports: records = [], problem_report_answers: answers = [] }: ProblemReportLog, record: ProblemReportRecord): string | null {
  const problem = problemKeyOf(record);
  const before = records.slice(0, records.findIndex(({ id }) => id === record.id)).findLast((earlier) => problemKeyOf(earlier) === problem);
  const answer = answers.find(({ reportId }) => reportId === before?.id);
  return answer?.answer === "fixed" ? answer.reason : null;
}

const describeReport = ({ id, taskId, report }: ProblemReportRecord, fixedBefore: string | null): string =>
  `${id}, ${taskId} reports ${REPORT_NOUN[report.kind]} at ${problemReportPlace(report)}: ${report.statement}` +
  (fixedBefore === null ? "" : ` (reported again: it was answered fixed before, with "${fixedBefore}")`);

/** Does status owe `task`, of the current Wave, a dispatch now? Only then does `brief --task` render its brief. */
function dispatchOwed(graph: TaskGraph, task: Task): boolean {
  const reserved = new Set(graph.executing_tasks ?? []);
  return !reserved.has(task.id) && task.active_implementation_attempt === undefined && dispatchHoldOf(graph, reserved, task) === null &&
    deriveTaskImplementationDispatch(task, graph.export_bindings).kind === "dispatch";
}

/** The one owner of `file` in the current Wave changes it: reopened when it is implemented, else told in its brief. */
function repairByOwner(graph: TaskGraph, owner: Task, file: string): string {
  if (owner.status === "implemented") {
    return `helper orchestration reopen-task --wave ${owner.wave} --task ${owner.id} --reason ${quoteShellArgument(`<what is wrong in ${file}>`)}`;
  }
  const brief = `helper orchestration brief --task ${owner.id} --note ${quoteShellArgument(`<what to change in ${file}>`)}`;
  return dispatchOwed(graph, owner)
    ? `${owner.id} lists the file and is not implemented yet: ${brief}`
    : `${owner.id} lists the file and has no dispatch owed now; once status owes it: ${brief}`;
}

/** A Task added to the current Wave `wave` changes `file`, named as `pathAdmission` admits it. */
const repairByAddedTask = (graph: TaskGraph, wave: number, file: string): string => {
  const addWith = (flag: string): string =>
    `helper orchestration add-task ${flag} ${quoteShellArgument(file)} --description '<the change>' --reason '<why>'`;
  return match(pathAdmission(graph, { id: "added-task", wave }, file))
    .with({ kind: "plain" }, () => addWith("--file"))
    .with({ kind: "sealed" }, () => addWith("--sealed-file"))
    .with({ kind: "barred" }, ({ why }) => `no Task can take the file (${why})`)
    .exhaustive();
};

/**
 * How `file` gets changed when the reporting Task cannot: by the Task of the
 * current Wave that lists it, else by the Task of a later Wave that does, which
 * is handed the report, or now by an added one. A Distill Task lists its Wave's
 * files and owns none.
 */
function repairOf(graph: TaskGraph, wave: number, reportId: string, file: string): string {
  const owners = graph.tasks.filter((task) => !isDistillTask(task) && listsFile(task.file_list, file));
  const owner = owners.find((task) => task.wave === wave && task.status !== "completed");
  if (owner !== undefined) return repairByOwner(graph, owner, file);
  const later = owners.find((task) => task.wave > wave);
  const now = repairByAddedTask(graph, wave, file);
  return later === undefined ? now : `${later.id} of Wave ${later.wave} lists the file; to leave it to that Task: ` +
    `helper orchestration hand-report --report ${reportId} --task ${later.id} --reason '<why it can wait>'; to change it now: ${now}`;
}

/**
 * The operation that repairs the file a report names (ADR-0178). A file an
 * Acceptance Freeze covers changes only through a Contract Revision, whatever
 * the report's kind. Else a pending Task the report is handed to repairs it,
 * once it may (ADR-0193). Else a Task that may still be re-scoped can take the
 * file it needs, unless another Task of its Wave lists it; every other file is
 * changed by the Task that owns it, or by an added one.
 */
export function problemReportRecovery(graph: TaskGraph, record: ProblemReportRecord): string {
  const { id, taskId, wave, report: { kind, file } } = record;
  const contract = (graph.acceptance_contracts ?? []).find((candidate) =>
    candidate.freeze.state !== "awaiting-red" && listsFile(frozenPaths(candidate), file));
  if (contract !== undefined) return `correct the frozen file, then: helper revise-contract --contract ${contract.id} --reason '<why>'`;
  const handed = handedTo(graph, record);
  if (handed?.task.status === "pending") {
    return repairObstacle(graph, handed.task, file) ?? `${handed.task.id}'s brief carries it; answer it once ${handed.task.id} is implemented`;
  }
  const offer = kind === "scope-need" ? rescopeOffer(graph, taskId, [file]) : null;
  return offer?.kind === "addable" ? offeredCommand(offer) : repairOf(graph, graph.current_wave ?? wave, id, file);
}

/** What a settlement adds to its message for the open reports `attempt` added, or null when it added none. */
function newProblemReportsNotice(log: ProblemReportLog, attempt: ImplementationAuthorityDigest): string | null {
  const reports = openProblemReports(log).filter((record) => record.attempt === attempt);
  return reports.length === 0 ? null : `Problem Reports recorded, which hold the Wave Gate until answered: ${reports
    .map((record) => `${describeReport(record, earlierFix(log, record))} [answer: ${answerCommand(record)} ${OTHER_ANSWERS}]`).join("; ")}`;
}

/** What a settlement says of the reports in its ledger that no record holds, or null when it holds none. */
const unrecordedReportsNotice = (reports: CollectedReports): string | null =>
  match(reports)
    .with({ kind: "unread" }, ({ reason }) =>
      `This attempt's Problem Reports could not be read, so any it made are not recorded (${reason}); read its final message for them`)
    .with({ kind: "collected" }, ({ misbound }) => misbound.length === 0 ? null : misbound
      .map(({ taskId, attempt, report }) =>
        `A Problem Report in this attempt's ledger names ${taskId}, attempt ${attempt.slice(0, 12)}, not the attempt that settled, and is not recorded: ` +
        `${REPORT_NOUN[report.kind]} at ${problemReportPlace(report)}: ${report.statement}`)
      .join(". "))
    .exhaustive();

/** Everything a settlement says of Problem Reports: the open ones its `attempt` added to `log`, and what reached no record. Null when there is nothing. */
export const settledReportsNotice = (log: ProblemReportLog, attempt: ImplementationAuthorityDigest, reports: CollectedReports): string | null =>
  [newProblemReportsNotice(log, attempt), unrecordedReportsNotice(reports)].filter((notice) => notice !== null).join(". ") || null;

/** The Task an open report is handed to, whose Wave's gate it holds. */
type ShownHandover = Readonly<{ taskId: TaskId; wave: number; reason: string }>;

/** Where `record` is handed to, or null when it holds its own Wave. */
function shownHandover(graph: ProblemReportLog & Pick<TaskGraph, "tasks">, record: ProblemReportRecord): ShownHandover | null {
  const handed = handedTo(graph, record);
  return handed === null ? null : Object.freeze({ taskId: handed.handover.taskId, wave: handed.task.wave, reason: handed.handover.reason });
}

const describeHandover = (handed: ShownHandover | null): string =>
  handed === null ? "" : ` (handed to ${handed.taskId} of Wave ${handed.wave}: ${handed.reason})`;

/** Why Wave `wave`'s gate may not start: the open reports that hold it, each with its command. Null when none does. */
export function openProblemReportsReason(log: ProblemReportLog & Pick<TaskGraph, "tasks">, wave: number): string | null {
  const open = reportsHolding(log, wave);
  return open.length === 0 ? null : [
    `FAILED: Wave ${wave} has ${open.length} open Problem Report(s). Act on each, then answer it:`,
    ...open.flatMap((record) => [`  ${describeReport(record, earlierFix(log, record))}${describeHandover(shownHandover(log, record))}`, `    answer: ${answerCommand(record)} ${OTHER_ANSWERS}`]),
  ].join("\n");
}

/**
 * One open report as status shows it. `fixedBefore` is the reason of the
 * `fixed` answer the problem came back after, null when it is new. `handedTo`
 * is the Task it is handed to, whose Wave's gate it holds, null when it holds
 * its own Wave's.
 */
export type ShownProblemReport = ProblemReportRecord & Readonly<{
  fixedBefore: string | null;
  handedTo: ShownHandover | null;
  recovery: string;
  answerCommand: string;
}>;

export type ProblemReportsStatus =
  | Readonly<{ kind: "not-observed"; reason: string }>
  | Readonly<{ kind: "none-open" }>
  | Readonly<{ kind: "open"; reports: NonEmpty<ShownProblemReport> }>;

/** The open reports of a parsed graph, of every Wave: one of an earlier Wave or a removed Task still wants its answer. */
export function problemReportsStatus(
  parsed: Readonly<{ ok: true; value: TaskGraph }> | Readonly<{ ok: false; error: string }>,
): ProblemReportsStatus {
  if (!parsed.ok) return Object.freeze({ kind: "not-observed", reason: `the TaskGraph did not parse: ${parsed.error.slice(0, 300)}` });
  const graph = parsed.value;
  const reports = openProblemReports(graph).map((record): ShownProblemReport =>
    Object.freeze({ ...record, fixedBefore: earlierFix(graph, record), handedTo: shownHandover(graph, record), recovery: problemReportRecovery(graph, record), answerCommand: answerCommand(record) }));
  return isNonEmpty(reports) ? Object.freeze({ kind: "open", reports }) : Object.freeze({ kind: "none-open" });
}

/** The human status lines for the open reports. */
export const renderProblemReports = (status: ProblemReportsStatus): readonly string[] =>
  match(status)
    .with({ kind: "not-observed" }, ({ reason }) => [`- problemReports: not observed (${reason})`])
    .with({ kind: "none-open" }, () => ["- problemReports: none open"])
    .with({ kind: "open" }, ({ reports }) => [
      "- problemReports (each holds a Wave's gate until answered: its own, or that of the Task it is handed to):",
      ...reports.flatMap((shown) => [
        `  - Wave ${shown.wave}, ${describeReport(shown, shown.fixedBefore)}${describeHandover(shown.handedTo)}`,
        `    recover: ${shown.recovery}`,
        `    answer: ${shown.answerCommand} ${OTHER_ANSWERS}`,
      ]),
    ])
    .exhaustive();
