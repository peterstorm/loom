/**
 * The Problem Report (ADR-0178): what the agent of a live implementation
 * attempt found and may not repair itself, as a typed statement. The one
 * parser of its content, and the receipt `helper report-problem` prints, from
 * which the evidence recorder mints a `ProblemReport` ledger fact the way it
 * mints an engine run from `helper run-tests` (`engine-test-run.ts`).
 *
 * A Problem Report is the agent's word, never evidence: no Proof, test verdict
 * or settlement outcome reads one.
 *
 * The receipt names the Task and the attempt's authority digest. The digest
 * identifies one attempt of one TaskGraph, so a report counts for that attempt
 * alone and needs no binding to a repository root or a manifest.
 *
 * Pure, and free of Node: the ledger's own types import it.
 */

import { match } from "ts-pattern";
import { parseAuthorityDigest, type ImplementationAuthorityDigest } from "./authority-digest";
import { parseErr, parseOk, toParseResult, type LineParseResult } from "./parse-result";
import { hasExactKeys, isRecord, isTrimmedText, type UnknownRecord } from "./plain-record";
import { readReceiptLine } from "./receipt-line";
import { parseReviewPath, type ReviewPath } from "./review-path";
import { parseTaskId, type TaskId } from "./task-id";

/** The longest statement a report holds: a claim with its reason, not a transcript. */
export const MAX_PROBLEM_STATEMENT_LENGTH = 1_000;
/** The longest testcase name a report holds. */
const MAX_TESTCASE_NAME_LENGTH = 500;

type ProblemReportContent =
  | Readonly<{ kind: "bug"; file: ReviewPath; line: number | null; statement: string }>
  | Readonly<{ kind: "scope-need"; file: ReviewPath; statement: string }>
  | Readonly<{ kind: "contract-wrong"; file: ReviewPath; testcase: string | null; statement: string }>;

declare const PROBLEM_REPORT: unique symbol;

/**
 * What the agent reports, minted by `parseProblemReport` alone:
 * - `bug`: behaviour at `file` that looks wrong and that this Task may not fix;
 * - `scope-need`: `file`, outside the Task's file list, must change, and how;
 * - `contract-wrong`: the frozen acceptance test `file`, or its one
 *   `testcase`, asserts the wrong thing.
 */
export type ProblemReport = ProblemReportContent & Readonly<{ [PROBLEM_REPORT]: true }>;

export type ProblemReportKind = ProblemReportContent["kind"];

/** Every kind with its fields on the wire, in the one order they are written: the one list of either. */
const REPORT_FIELDS = Object.freeze({
  bug: ["kind", "file", "line", "statement"],
  "scope-need": ["kind", "file", "statement"],
  "contract-wrong": ["kind", "file", "testcase", "statement"],
}) satisfies { readonly [Kind in ProblemReportKind]: readonly (keyof Extract<ProblemReportContent, { kind: Kind }>)[] };

const isProblemReportKind = (raw: unknown): raw is ProblemReportKind => typeof raw === "string" && Object.hasOwn(REPORT_FIELDS, raw);

export const PROBLEM_REPORT_KINDS: readonly ProblemReportKind[] = Object.freeze(Object.keys(REPORT_FIELDS).filter(isProblemReportKind));

const fieldsOf = (kind: ProblemReportKind): readonly string[] => REPORT_FIELDS[kind];

const parseKind = (raw: unknown): LineParseResult<ProblemReportKind> =>
  isProblemReportKind(raw) ? parseOk(raw) : parseErr(`kind must be one of ${PROBLEM_REPORT_KINDS.join(", ")}`);

const CONTROL_CHARACTER = /[\u0000-\u001f\u007f\u2028\u2029]/u;

/** One line of trimmed text of at most `max` characters: a status line, a receipt line and a refusal all print it. */
export function parseReportText(raw: unknown, label: string, max: number): LineParseResult<string> {
  if (!isTrimmedText(raw)) return parseErr(`${label} must be non-empty text without surrounding whitespace`);
  if (CONTROL_CHARACTER.test(raw)) return parseErr(`${label} must be a single line without control characters`);
  return raw.length > max ? parseErr(`${label} is at most ${max} characters, got ${raw.length}`) : parseOk(raw);
}

function parseLine(raw: unknown): LineParseResult<number | null> {
  return raw === null || (typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 1)
    ? parseOk(raw)
    : parseErr("line must be a positive integer");
}

const parseTestcase = (raw: unknown): LineParseResult<string | null> =>
  raw === null ? parseOk(null) : parseReportText(raw, "testcase", MAX_TESTCASE_NAME_LENGTH);

/** The brand's one minting point, reached only from `parseProblemReport`. */
const mintReport = (content: ProblemReportContent): LineParseResult<ProblemReport> => parseOk(Object.freeze(content) as ProblemReport);

/** The one parser of a report's content: an exact record of its kind, or the first reason it is none. */
export function parseProblemReport(raw: unknown): LineParseResult<ProblemReport> {
  if (!isRecord(raw)) return parseErr("a problem report must be an object");
  const kind = parseKind(raw.kind);
  if (!kind.ok) return kind;
  const fields = fieldsOf(kind.value);
  if (!hasExactKeys(raw, fields)) return parseErr(`a ${kind.value} report has exactly ${fields.join(", ")}`);
  const path = toParseResult(parseReviewPath(raw.file, "file"));
  if (!path.ok) return path;
  const said = parseReportText(raw.statement, "statement", MAX_PROBLEM_STATEMENT_LENGTH);
  if (!said.ok) return said;
  const file = path.value;
  const statement = said.value;
  return match(kind.value)
    .returnType<LineParseResult<ProblemReport>>()
    .with("bug", () => {
      const line = parseLine(raw.line);
      return line.ok ? mintReport({ kind: "bug", file, line: line.value, statement }) : line;
    })
    .with("scope-need", () => mintReport({ kind: "scope-need", file, statement }))
    .with("contract-wrong", () => {
      const testcase = parseTestcase(raw.testcase);
      return testcase.ok ? mintReport({ kind: "contract-wrong", file, testcase: testcase.value, statement }) : testcase;
    })
    .exhaustive();
}

/** A report as `helper report-problem` is given it: each flag's text, undefined when the flag was left out. */
export type ProblemReportFlags = Readonly<{
  kind: string;
  file: string;
  statement: string;
  line?: string | undefined;
  testcase?: string | undefined;
}>;

/** The flags only some kinds take, each named as the report's field is. */
const KIND_FLAGS = ["line", "testcase"] as const;

/** The report the flags state. The kind is read first, so an unknown one is named before any flag is judged against it. */
export function parseProblemReportFlags(flags: ProblemReportFlags): LineParseResult<ProblemReport> {
  const kind = parseKind(flags.kind);
  if (!kind.ok) return kind;
  const stray = KIND_FLAGS.find((flag) => flags[flag] !== undefined && !fieldsOf(kind.value).includes(flag));
  if (stray !== undefined) {
    const owners = PROBLEM_REPORT_KINDS.filter((candidate) => fieldsOf(candidate).includes(stray));
    return parseErr(`--${stray} belongs to --kind ${owners.join(" or ")}; leave it out`);
  }
  const { file, statement, line, testcase = null } = flags;
  return parseProblemReport(match(kind.value)
    // Text that is no whole number stays text, which `parseLine` refuses.
    .with("bug", (bug) => ({ kind: bug, file, line: line !== undefined && /^\d+$/.test(line) ? Number(line) : line ?? null, statement }))
    .with("scope-need", (scopeNeed) => ({ kind: scopeNeed, file, statement }))
    .with("contract-wrong", (contractWrong) => ({ kind: contractWrong, file, testcase, statement }))
    .exhaustive());
}

/** A report with the Task and the attempt it was made in: what the receipt and the ledger fact both carry. */
export type ReportedProblem = Readonly<{
  taskId: TaskId;
  /** The reporting attempt's authority digest. Settlement collects a report only when it is its own attempt's. */
  attempt: ImplementationAuthorityDigest;
  report: ProblemReport;
}>;

const REPORTED_FIELDS: readonly string[] = Object.freeze(["taskId", "attempt", "report"]);

/** The reported fields of a record whose own key set the caller has checked. */
export function parseReportedFields(raw: Readonly<UnknownRecord>): LineParseResult<ReportedProblem> {
  const taskId = toParseResult(parseTaskId(raw.taskId));
  if (!taskId.ok) return taskId;
  const attempt = parseAuthorityDigest(raw.attempt, "attempt");
  if (!attempt.ok) return attempt;
  const report = parseProblemReport(raw.report);
  return report.ok ? parseOk(Object.freeze({ taskId: taskId.value, attempt: attempt.value, report: report.value })) : report;
}

/** The reported problem a ledger line carries, re-minted exactly. */
export const parseReportedProblem = (raw: unknown): LineParseResult<ReportedProblem> =>
  isRecord(raw) && hasExactKeys(raw, REPORTED_FIELDS)
    ? parseReportedFields(raw)
    : parseErr(`a reported problem has exactly ${REPORTED_FIELDS.join(", ")}`);

/** The receipt line's fixed prefix; the JSON receipt follows it on the same line. */
const PROBLEM_REPORT_RECEIPT_PREFIX = "LOOM_PROBLEM_REPORT_RECEIPT " as const;
const RECEIPT_KIND = "loom-problem-report" as const;
const RECEIPT_SCHEMA_VERSION = 1 as const;
const RECEIPT_FIELDS: readonly string[] = Object.freeze(["schemaVersion", "kind", ...REPORTED_FIELDS]);

/** The receipt line of one report: the prefix, then the receipt as compact JSON. */
export const formatProblemReportReceipt = ({ taskId, attempt, report }: ReportedProblem): string =>
  `${PROBLEM_REPORT_RECEIPT_PREFIX}${JSON.stringify({ schemaVersion: RECEIPT_SCHEMA_VERSION, kind: RECEIPT_KIND, taskId, attempt, report })}`;

/** The receipt on the LAST non-empty line of `stdout`, or why there is none. */
export function parseProblemReportReceipt(stdout: string): LineParseResult<ReportedProblem> {
  const line = readReceiptLine(stdout, PROBLEM_REPORT_RECEIPT_PREFIX, "a problem-report receipt");
  if (!line.ok) return line;
  const raw = line.value;
  if (raw.schemaVersion !== RECEIPT_SCHEMA_VERSION || raw.kind !== RECEIPT_KIND) return parseErr("the receipt tag is not recognized");
  return hasExactKeys(raw, RECEIPT_FIELDS) ? parseReportedFields(raw) : parseErr(`the receipt has exactly ${RECEIPT_FIELDS.join(", ")}`);
}

/** Where a report points: its file, with the line or testcase when it names one. */
export const problemReportPlace = (report: ProblemReport): string =>
  match(report)
    .with({ kind: "bug" }, ({ file, line }) => (line === null ? file : `${file}:${line}`))
    .with({ kind: "scope-need" }, ({ file }) => file)
    .with({ kind: "contract-wrong" }, ({ file, testcase }) => (testcase === null ? file : `${file} "${testcase}"`))
    .exhaustive();
