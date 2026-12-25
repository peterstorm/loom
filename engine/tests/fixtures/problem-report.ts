/**
 * Problem Reports for tests (ADR-0178), each minted through its production
 * parser: contents, the ledger epoch of an attempt that made some, the records
 * a settlement writes, and the arbitrary the property suites share.
 */

import fc from "fast-check";
import type { ImplementationAttemptAuthority } from "../../src/core/implementation-completion";
import { formatProblemReportReceipt, parseProblemReport, parseReportedProblem, type ProblemReport } from "../../src/core/problem-report";
import type { CollectedReports } from "../../src/core/problem-report-collection";
import {
  parseProblemReportDecision,
  parseProblemReportRecord,
  problemReportIdOf,
  type ProblemReportDecision,
  type ProblemReportRecord,
} from "../../src/core/problem-report-record";
import type { LedgerObservation } from "../../src/core/red-then-green-types";
import { heldAuthority } from "./graph-agents";
import { labelledValue } from "./parse-result";

export const reportOf = (raw: unknown): ProblemReport => labelledValue("problem report", parseProblemReport(raw));

export const BUG = reportOf({ kind: "bug", file: "src/ledger.ts", line: 12, statement: "debit accepts a negative amount" });
export const SCOPE_NEED = reportOf({ kind: "scope-need", file: "src/router.ts", statement: "the new route must be registered here" });
export const CONTRACT_WRONG = reportOf({
  kind: "contract-wrong", file: "tests/ledger.acceptance.test.ts", testcase: "AS-001: rejects", statement: "it expects 200 where the spec says 409",
});

/** The authority of Task `taskId`'s attempt in `wave`, held since `at`. */
export const reportingAttempt = (taskId = "T1", wave = 1, at = "2026-12-24T00:00:00.000Z"): ImplementationAttemptAuthority =>
  heldAuthority(taskId, at, { wave });

/** The epoch of an attempt whose agent ran `helper report-problem` once for each of `reports`. */
export const ledgerReporting = (authority: Pick<ImplementationAttemptAuthority, "taskId" | "authorityDigest">, ...reports: readonly ProblemReport[]): LedgerObservation => ({
  kind: "read",
  events: reports.map((report) => ({
    kind: "ProblemReport",
    reported: labelledValue("reported problem", parseReportedProblem({ taskId: authority.taskId, attempt: authority.authorityDigest, report })),
  })),
});

/** The epoch of an attempt whose agent ran no command the ledger records. */
export const EMPTY_EPOCH: LedgerObservation = { kind: "read", events: [] };

/** What a settlement collected from an attempt that made no report. */
export const NO_REPORTS: CollectedReports = { kind: "collected", misbound: [] };

/** The receipt line `helper report-problem` prints for `report`. */
export const receiptLine = (authority: Pick<ImplementationAttemptAuthority, "taskId" | "authorityDigest">, report: ProblemReport): string =>
  formatProblemReportReceipt({ taskId: authority.taskId, attempt: authority.authorityDigest, report });

/** The stored record of `report`, made by `authority`'s attempt. */
export const recordOf = (report: ProblemReport, authority = reportingAttempt()): ProblemReportRecord =>
  labelledValue("problem report record", parseProblemReportRecord({
    schemaVersion: 1, id: problemReportIdOf({ taskId: authority.taskId, attempt: authority.authorityDigest, report }), taskId: authority.taskId,
    wave: authority.wave, attempt: authority.authorityDigest, report,
  }, []));

export const decisionOf = (answer: string, reason = "done in abc123", reference: string | null = null): ProblemReportDecision =>
  labelledValue("problem report decision", parseProblemReportDecision({ answer, reason, reference }));

/** Text an agent may write: any one-line text, and the shell's own characters often. */
const oneLine = (maxLength: number): fc.Arbitrary<string> =>
  fc.oneof(fc.string({ maxLength }), fc.string({ unit: fc.constantFrom("'", "\"", "`", "$", "(", ")", "#", ">", "|", ";", "&", "\\", " ", "a", "é"), maxLength }))
    .map((text) => text.trim())
    .filter((text) => text !== "" && !/[\u0000-\u001f\u007f\u2028\u2029]/u.test(text));

const file = fc.constantFrom("src/a.ts", "src/b/c d.ts", "tests/a.acceptance.test.ts", "README.md");

/** Every kind of report, through the production parser. */
export const problemReportArbitrary: fc.Arbitrary<ProblemReport> = fc.oneof(
  fc.record({ kind: fc.constant("bug"), file, line: fc.option(fc.integer({ min: 1, max: 9_999 })), statement: oneLine(80) }),
  fc.record({ kind: fc.constant("scope-need"), file, statement: oneLine(80) }),
  fc.record({ kind: fc.constant("contract-wrong"), file, testcase: fc.option(oneLine(40)), statement: oneLine(80) }),
).map(reportOf);
