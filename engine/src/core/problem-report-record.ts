/**
 * Problem Reports as the TaskGraph stores them (ADR-0178): the record a
 * settlement writes, the operator's handover of one to a Task (ADR-0193) and
 * answer to one, and the State File parsers that re-prove the three lists.
 *
 * A record's id is derived from its Task, its attempt and its content. Records
 * of one Task with equal content state the same problem (`problemKeyOf`), and
 * each of them but the last is answered `fixed`: only a problem that came back
 * after a fix is recorded again.
 *
 * `types.ts` imports these types, so nothing here may import it. Pure.
 */

import { canonicalDigest } from "./digest";
import { parseErr, parseOk, toParseResult, type LineParseResult } from "./parse-result";
import { hasExactKeys, isRecord } from "./plain-record";
import { parseReportedFields, parseReportText, type ReportedProblem } from "./problem-report";
import { parseTaskId, type TaskId } from "./task-id";

declare const PROBLEM_REPORT_ID: unique symbol;
/** `problem-<16 hex>`: the identity of one report of one attempt. Minted by `problemReportIdOf`, re-proven by the State File parser. */
export type ProblemReportId = string & { readonly [PROBLEM_REPORT_ID]: true };

/** One collected report. `attempt` is the attempt that made it, the first one since the problem was last answered `fixed`. */
export type ProblemReportRecord = Readonly<{ schemaVersion: 1; id: ProblemReportId; wave: number }> & ReportedProblem;

const PROBLEM_REPORT_ANSWERS = ["fixed", "dismissed", "filed"] as const;
type ProblemReportAnswerKind = (typeof PROBLEM_REPORT_ANSWERS)[number];

type DecisionContent =
  | Readonly<{ answer: "fixed" | "dismissed"; reason: string; reference: null }>
  | Readonly<{ answer: "filed"; reason: string; reference: string }>;

declare const PROBLEM_REPORT_DECISION: unique symbol;

/** What the operator decided: a `filed` report names where it was filed, the others name nothing. Minted by `parseProblemReportDecision` alone. */
export type ProblemReportDecision = DecisionContent & Readonly<{ [PROBLEM_REPORT_DECISION]: true }>;

/** The one answer a report holds. */
export type ProblemReportAnswer = Readonly<{ schemaVersion: 1; reportId: ProblemReportId }> & ProblemReportDecision;

declare const HANDOVER_DECISION: unique symbol;

/** The Task the operator hands a report to, and why. Minted by `parseHandoverDecision` alone. */
export type HandoverDecision = Readonly<{ taskId: TaskId; reason: string; [HANDOVER_DECISION]: true }>;

/** One handover of a report; the latest one of a report stands. */
export type ProblemReportHandover = Readonly<{ schemaVersion: 1; reportId: ProblemReportId }> & HandoverDecision;

/** The longest reason or reference an answer or a handover holds. */
export const MAX_ANSWER_TEXT_LENGTH = 500;

/** The report's identity. `ProblemReport` is built in one field order by its one parser, so equal content digests equally. */
export const problemReportIdOf = ({ taskId, attempt, report }: ReportedProblem): ProblemReportId =>
  `problem-${canonicalDigest([taskId, attempt, report]).slice(0, 16)}` as ProblemReportId;

/** The problem a report states, whichever attempt states it: equal for two reports of one Task with equal content. */
export const problemKeyOf = ({ taskId, report }: Pick<ReportedProblem, "taskId" | "report">): string => canonicalDigest([taskId, report]);

/** The reports answered `fixed`: the only answer under which a repeat of the report is news. */
const fixedReportIds = (answers: readonly ProblemReportAnswer[]): ReadonlySet<ProblemReportId> =>
  new Set(answers.filter(({ answer }) => answer === "fixed").map(({ reportId }) => reportId));

/**
 * `records` with the news in `reported`, in order; `records` itself when there
 * is none. A report is no news when a record of the same problem is open,
 * dismissed or filed, or was made by the same attempt. After every record of
 * it was answered `fixed`, a later attempt's report is news again: the fix did
 * not hold. `unfixedRepeatError` is the same rule read back from a State File.
 */
export function appendProblemRecords(
  records: readonly ProblemReportRecord[],
  answers: readonly ProblemReportAnswer[],
  reported: readonly ReportedProblem[],
  wave: number,
): readonly ProblemReportRecord[] {
  const fixed = fixedReportIds(answers);
  return reported.reduce((known, problem) => {
    const key = problemKeyOf(problem);
    const stands = known.some((record) => problemKeyOf(record) === key && (record.attempt === problem.attempt || !fixed.has(record.id)));
    return stands ? known : Object.freeze([...known, recordOf(problem, wave)]);
  }, records);
}

const recordOf = ({ taskId, attempt, report }: ReportedProblem, wave: number): ProblemReportRecord =>
  Object.freeze({ schemaVersion: 1, id: problemReportIdOf({ taskId, attempt, report }), taskId, wave, attempt, report });

/** The brand's one minting point, reached only from `parseProblemReportDecision`. */
const mintDecision = (content: DecisionContent): LineParseResult<ProblemReportDecision> => parseOk(Object.freeze(content) as ProblemReportDecision);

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
      ? mintDecision({ answer, reason: reason.value, reference: null })
      : parseErr(`a reference belongs to a filed report, not to a ${answer} one`);
  }
  if (raw.reference === null) return parseErr("a filed report names its reference: an issue id (#12, owner/repo#12) or an https URL");
  const reference = parseReportText(raw.reference, "reference", MAX_ANSWER_TEXT_LENGTH);
  if (!reference.ok) return reference;
  return ISSUE_REFERENCE.test(reference.value) || HTTPS_REFERENCE.test(reference.value)
    ? mintDecision({ answer, reason: reason.value, reference: reference.value })
    : parseErr("reference must be an issue id (#12, owner/repo#12) or an https URL");
}

/** The one constructor of a handover's decision, for the operation and the State File parser alike. */
export function parseHandoverDecision(raw: Readonly<{ taskId: unknown; reason: unknown }>): LineParseResult<HandoverDecision> {
  const taskId = toParseResult(parseTaskId(raw.taskId));
  if (!taskId.ok) return taskId;
  const reason = parseReportText(raw.reason, "reason", MAX_ANSWER_TEXT_LENGTH);
  return reason.ok ? parseOk(Object.freeze({ taskId: taskId.value, reason: reason.value }) as HandoverDecision) : reason;
}

const RECORD_FIELDS = ["schemaVersion", "id", "taskId", "wave", "attempt", "report"] as const;
const HANDOVER_FIELDS = ["schemaVersion", "reportId", "taskId", "reason"] as const;
const ANSWER_FIELDS = ["schemaVersion", "reportId", "answer", "reason", "reference"] as const;

/** One stored record, its id derived again from its Task, attempt and content. `earlier` are the records before it. */
export function parseProblemReportRecord(raw: unknown, earlier: readonly ProblemReportRecord[]): LineParseResult<ProblemReportRecord> {
  if (!isRecord(raw) || !hasExactKeys(raw, RECORD_FIELDS)) return parseErr(`must have exactly ${RECORD_FIELDS.join(", ")}`);
  if (raw.schemaVersion !== 1) return parseErr("has an unsupported schemaVersion");
  const { wave } = raw;
  if (typeof wave !== "number" || !Number.isSafeInteger(wave) || wave < 1) return parseErr("wave must be a positive integer");
  const reported = parseReportedFields(raw);
  if (!reported.ok) return reported;
  const record = recordOf(reported.value, wave);
  if (raw.id !== record.id) return parseErr(`id must be ${record.id}, the identity of its Task, attempt and content`);
  return earlier.some(({ id }) => id === record.id) ? parseErr(`repeats report ${record.id}`) : parseOk(record);
}

/** One stored handover: it names a recorded report. Which Task it may name is `strandedReportError`'s to judge, over all three lists. */
export function parseProblemReportHandover(raw: unknown, records: readonly ProblemReportRecord[]): LineParseResult<ProblemReportHandover> {
  if (!isRecord(raw) || !hasExactKeys(raw, HANDOVER_FIELDS)) return parseErr(`must have exactly ${HANDOVER_FIELDS.join(", ")}`);
  if (raw.schemaVersion !== 1) return parseErr("has an unsupported schemaVersion");
  const record = records.find(({ id }) => id === raw.reportId);
  if (record === undefined) return parseErr("reportId names no entry of problem_reports");
  const decision = parseHandoverDecision({ taskId: raw.taskId, reason: raw.reason });
  return decision.ok ? parseOk(Object.freeze({ schemaVersion: 1, reportId: record.id, ...decision.value })) : decision;
}

/**
 * Why an unanswered report has no gate to hold, or null: its standing handover
 * names a Task that is not on the roster `taskIds`. A handover that was
 * replaced, or whose report is answered, may name a Task withdrawn since.
 */
export function strandedReportError(
  handovers: readonly ProblemReportHandover[],
  answers: readonly ProblemReportAnswer[],
  taskIds: readonly string[],
): string | null {
  const stranded = handovers.find(({ reportId, taskId }, index) =>
    !taskIds.includes(taskId) &&
    !answers.some((answer) => answer.reportId === reportId) &&
    handovers.findLastIndex((later) => later.reportId === reportId) === index);
  return stranded === undefined ? null
    : `problem_report_handovers hands open report ${stranded.reportId} to ${stranded.taskId}, which is no Task of the TaskGraph`;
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
