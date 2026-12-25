/**
 * How a settlement collects the Problem Reports of its attempt (ADR-0178):
 * from the ledger epoch the settlement read, into the graph it settled, and
 * what of that epoch reached no record.
 *
 * It runs after the settlement is decided and changes nothing but
 * `problem_reports`, so a report can never move a Proof or an outcome. What is
 * recorded is `appendProblemRecords`' to say.
 *
 * Pure. `implementation-application.ts` applies it to every settlement, so it
 * works on the graph and never names an application.
 */

import type { TaskGraph } from "../types";
import type { ImplementationAttemptAuthority } from "./implementation-completion";
import type { ReportedProblem } from "./problem-report";
import { appendProblemRecords, problemKeyOf, problemReportIdOf, type ProblemReportRecord } from "./problem-report-record";
import type { LedgerObservation } from "./red-then-green-types";

/**
 * What became of the reports in one attempt's ledger, beside the records:
 * - `collected`: the attempt's own reports are recorded. `misbound` are the
 *   others the ledger holds, made for another Task or attempt and recorded
 *   nowhere, each once;
 * - `unread`: the ledger could not be read, so whether the attempt reported
 *   anything is unknown.
 */
export type CollectedReports =
  | Readonly<{ kind: "collected"; misbound: readonly ReportedProblem[] }>
  | Readonly<{ kind: "unread"; reason: string }>;

/** One `reported` per report identity, the ones whose problem `records` already states left out. */
function unrecorded(reported: readonly ReportedProblem[], records: readonly ProblemReportRecord[]): readonly ReportedProblem[] {
  const recorded = new Set(records.map(problemKeyOf));
  const missing = reported.filter((problem) => !recorded.has(problemKeyOf(problem)));
  return Object.freeze([...new Map(missing.map((problem) => [problemReportIdOf(problem), problem])).values()]);
}

/** `graph` with the reports of `authority`'s attempt appended; `graph` itself when they add nothing. */
export function collectProblemReports(
  graph: TaskGraph,
  authority: Pick<ImplementationAttemptAuthority, "taskId" | "authorityDigest" | "wave">,
  ledger: LedgerObservation,
): Readonly<{ graph: TaskGraph; reports: CollectedReports }> {
  if (ledger.kind === "unreadable") return { graph, reports: Object.freeze({ kind: "unread", reason: ledger.reason }) };
  const reported = ledger.events.flatMap((event) => (event.kind === "ProblemReport" ? [event.reported] : []));
  const isOwn = ({ taskId, attempt }: ReportedProblem): boolean => taskId === authority.taskId && attempt === authority.authorityDigest;
  const before = graph.problem_reports ?? [];
  const records = appendProblemRecords(before, graph.problem_report_answers ?? [], reported.filter(isOwn), authority.wave);
  return {
    graph: records === before ? graph : { ...graph, problem_reports: records },
    reports: Object.freeze({ kind: "collected", misbound: unrecorded(reported.filter((problem) => !isOwn(problem)), records) }),
  };
}
