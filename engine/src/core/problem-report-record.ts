/**
 * Problem Reports as the TaskGraph stores them (ADR-0178): the record a
 * settlement writes, the operator's answer to one, and the State File parsers
 * that re-prove both lists.
 *
 * A record's id is derived from its Task, its attempt and its content. Records
 * of one Task with equal content state the same problem (`problemKeyOf`), and
 * each of them but the last is answered `fixed`: only a problem that came back
 * after a fix is recorded again.
 *
 * `types.ts` imports these types, so nothing here may import it. Pure.
 */

import { canonicalDigest } from "./digest";
import { parseImplementationAuthorityDigest, type ImplementationAuthorityDigest } from "./implementation-completion";
import { parseErr, parseOk, toParseResult, type LineParseResult } from "./parse-result";
import { hasExactKeys, isRecord } from "./plain-record";
import { parseProblemReport, parseReportText, type ProblemReport, type ReportedProblem } from "./problem-report";
import { parseTaskId, type TaskId } from "./task-id";

declare const PROBLEM_REPORT_ID: unique symbol;
/** `problem-<16 hex>`: the identity of one report of one attempt. Minted by `problemReportIdOf`, re-proven by the State File parser. */
export type ProblemReportId = string & { readonly [PROBLEM_REPORT_ID]: true };

/** One collected report. `attempt` is the attempt that made it, the first one since the problem was last answered `fixed`. */
export type ProblemReportRecord = Readonly<{
  schemaVersion: 1;
  id: ProblemReportId;
  taskId: TaskId;
  wave: number;
  attempt: ImplementationAuthorityDigest;
  report: ProblemReport;
}>;

const PROBLEM_REPORT_ANSWERS = ["fixed", "dismissed", "filed"] as const;
type ProblemReportAnswerKind = (typeof PROBLEM_REPORT_ANSWERS)[number];

/** What the operator decided: a `filed` report names where it was filed, the others name nothing. */
export type ProblemReportDecision =
  | Readonly<{ answer: "fixed" | "dismissed"; reason: string; reference: null }>
  | Readonly<{ answer: "filed"; reason: string; reference: string }>;

/** The one answer a report holds. */
export type ProblemReportAnswer = Readonly<{ schemaVersion: 1; reportId: ProblemReportId }> & ProblemReportDecision;

/** The longest reason or reference an answer holds. */
export const MAX_ANSWER_TEXT_LENGTH = 500;

/** The report's identity. `ProblemReport` is built in one field order by its one parser, so equal content digests equally. */
export const problemReportIdOf = ({ taskId, attempt, report }: ReportedProblem): ProblemReportId =>
  `problem-${canonicalDigest([taskId, attempt, report]).slice(0, 16)}` as ProblemReportId;

/** The problem a report states, whichever attempt states it: equal for two reports of one Task with equal content. */
export const problemKeyOf = ({ taskId, report }: Pick<ReportedProblem, "taskId" | "report">): string => canonicalDigest([taskId, report]);

/** The reports answered `fixed`: the only answer under which a repeat of the report is news. */
export const fixedReportIds = (answers: readonly ProblemReportAnswer[]): ReadonlySet<ProblemReportId> =>
  new Set(answers.filter(({ answer }) => answer === "fixed").map(({ reportId }) => reportId));

const isAnswerKind = (raw: unknown): raw is ProblemReportAnswerKind => PROBLEM_REPORT_ANSWERS.some((answer) => answer === raw);

/** An issue id, alone or behind its repository's owner and name. */
const ISSUE_REFERENCE = /^(?:[\w.-]+\/[\w.-]+)?#[1-9]\d*$/;
const HTTPS_REFERENCE = /^https:\/\/[^\s/]+\/\S+$/;

/** The one constructor of a decision, for the operation and the State File parser alike. `reference` is null when none was given. */
export function parseProblemReportDecision(raw: Readonly<{ answer: unknown; reason: unknown; reference: unknown }>): LineParseResult<ProblemReportDecision> {
  const { answer } = raw;
  if (!isAnswerKind(answer)) return parseErr(`the answer must be one of ${PROBLEM_REPORT_ANSWERS.join(", ")}`);
  const reason = parseReportText(raw.reason, "reason", MAX_ANSWER_TEXT_LENGTH);
  if (!reason.ok) return reason;
  if (answer !== "filed") {
    return raw.reference === null
      ? parseOk(Object.freeze({ answer, reason: reason.value, reference: null }))
      : parseErr(`a reference belongs to a filed report, not to a ${answer} one`);
  }
  if (raw.reference === null) return parseErr("a filed report names its reference: an issue id (#12, owner/repo#12) or an https URL");
  const reference = parseReportText(raw.reference, "reference", MAX_ANSWER_TEXT_LENGTH);
  if (!reference.ok) return reference;
  return ISSUE_REFERENCE.test(reference.value) || HTTPS_REFERENCE.test(reference.value)
    ? parseOk(Object.freeze({ answer, reason: reason.value, reference: reference.value }))
    : parseErr("reference must be an issue id (#12, owner/repo#12) or an https URL");
}

const RECORD_FIELDS = ["schemaVersion", "id", "taskId", "wave", "attempt", "report"] as const;
const ANSWER_FIELDS = ["schemaVersion", "reportId", "answer", "reason", "reference"] as const;

/** One stored record, its id derived again from its Task, attempt and content. `earlier` are the records before it. */
export function parseProblemReportRecord(raw: unknown, earlier: readonly ProblemReportRecord[]): LineParseResult<ProblemReportRecord> {
  if (!isRecord(raw) || !hasExactKeys(raw, RECORD_FIELDS)) return parseErr(`must have exactly ${RECORD_FIELDS.join(", ")}`);
  if (raw.schemaVersion !== 1) return parseErr("has an unsupported schemaVersion");
  const { wave } = raw;
  if (typeof wave !== "number" || !Number.isSafeInteger(wave) || wave < 1) return parseErr("wave must be a positive integer");
  const taskId = toParseResult(parseTaskId(raw.taskId));
  if (!taskId.ok) return taskId;
  const attempt = toParseResult(parseImplementationAuthorityDigest(raw.attempt, "attempt"));
  if (!attempt.ok) return attempt;
  const report = parseProblemReport(raw.report);
  if (!report.ok) return report;
  const id = problemReportIdOf({ taskId: taskId.value, attempt: attempt.value, report: report.value });
  if (raw.id !== id) return parseErr(`id must be ${id}, the identity of its Task, attempt and content`);
  if (earlier.some((record) => record.id === id)) return parseErr(`repeats report ${id}`);
  return parseOk(Object.freeze({ schemaVersion: 1, id, taskId: taskId.value, wave, attempt: attempt.value, report: report.value }));
}

/** One stored answer: it names a recorded report no earlier answer names. */
export function parseProblemReportAnswer(
  raw: unknown,
  earlier: readonly ProblemReportAnswer[],
  records: readonly ProblemReportRecord[],
): LineParseResult<ProblemReportAnswer> {
  if (!isRecord(raw) || !hasExactKeys(raw, ANSWER_FIELDS)) return parseErr(`must have exactly ${ANSWER_FIELDS.join(", ")}`);
  if (raw.schemaVersion !== 1) return parseErr("has an unsupported schemaVersion");
  const record = records.find(({ id }) => id === raw.reportId);
  if (record === undefined) return parseErr("reportId names no entry of problem_reports");
  if (earlier.some(({ reportId }) => reportId === record.id)) return parseErr(`answers report ${record.id} a second time`);
  const decision = parseProblemReportDecision({ answer: raw.answer, reason: raw.reason, reference: raw.reference });
  return decision.ok ? parseOk(Object.freeze({ schemaVersion: 1, reportId: record.id, ...decision.value })) : decision;
}

/**
 * Why the two parsed lists do not belong together, or null: a later record
 * states the problem of one that is not answered `fixed`. Both lists only grow
 * and an answer never changes, so this holds of every pair collection wrote.
 * The lists carry no times: that the `fixed` came before the later record
 * cannot be proven here.
 */
export function unfixedRepeatError(records: readonly ProblemReportRecord[], answers: readonly ProblemReportAnswer[]): string | null {
  const fixed = fixedReportIds(answers);
  const keys = records.map(problemKeyOf);
  const repeated = records.find(({ id }, index) => !fixed.has(id) && keys.lastIndexOf(keys[index]) !== index);
  return repeated === undefined ? null : `problem_reports states the problem of ${repeated.id} again, which is not answered fixed`;
}
