/**
 * How a settlement collects the Problem Reports of its attempt (ADR-0178):
 * from the ledger epoch the settlement read, into the graph it settled.
 *
 * It runs after the settlement is decided and changes nothing but
 * `problem_reports`, so a report can never move a Proof or an outcome.
 *
 * Pure.
 */

import type { TaskGraph } from "../types";
import type { AttemptFault } from "./attempt-fault";
import { settleAttemptFault, type ImplementationSettlementApplicationResult } from "./implementation-application";
import type { ImplementationAttemptAuthority, IsoInstant } from "./implementation-completion";
import { fixedReportIds, problemKeyOf, problemReportIdOf, type ProblemReportRecord } from "./problem-report-record";
import type { ProblemReportLog } from "./problem-report-state";
import type { LedgerObservation } from "./red-then-green-types";

/**
 * The problems a report of `attempt` adds nothing to: those `attempt` itself
 * recorded, and those with a record that is open, dismissed or filed. A problem
 * whose every record is answered `fixed` is not among them for a later attempt:
 * the fix did not hold, so the report is news.
 */
function standingProblems({ problem_reports: records = [], problem_report_answers: answers = [] }: ProblemReportLog, attempt: string): Set<string> {
  const fixed = fixedReportIds(answers);
  return new Set(records.filter((record) => record.attempt === attempt || !fixed.has(record.id)).map(problemKeyOf));
}

/** The records `authority`'s own reports in `ledger` add to `log`, in ledger order. */
function newRecords(
  log: ProblemReportLog,
  authority: ImplementationAttemptAuthority,
  ledger: LedgerObservation,
): readonly ProblemReportRecord[] {
  if (ledger.kind === "unreadable") return [];
  const standing = standingProblems(log, authority.authorityDigest);
  return ledger.events.flatMap((event): readonly ProblemReportRecord[] => {
    if (event.kind !== "ProblemReport") return [];
    const { taskId, attempt, report } = event.reported;
    if (taskId !== authority.taskId || attempt !== authority.authorityDigest) return [];
    const problem = problemKeyOf(event.reported);
    if (standing.has(problem)) return [];
    standing.add(problem);
    const id = problemReportIdOf(event.reported);
    return [Object.freeze({ schemaVersion: 1, id, taskId, wave: authority.wave, attempt: authority.authorityDigest, report })];
  });
}

/** `application` with the attempt's new reports appended. An application that settled nothing, or an attempt that reported nothing new, is returned as it is. */
export function withProblemReports(
  application: ImplementationSettlementApplicationResult,
  authority: ImplementationAttemptAuthority,
  ledger: LedgerObservation,
): ImplementationSettlementApplicationResult {
  if (application.kind !== "applied") return application;
  const { state } = application;
  const added = newRecords(state, authority, ledger);
  return added.length === 0
    ? application
    : Object.freeze({ ...application, state: { ...state, problem_reports: Object.freeze([...(state.problem_reports ?? []), ...added]) } });
}

/**
 * Settle an attempt on the fault that ended it (`settleAttemptFault`) and
 * collect what it reported: the one entry both harnesses settle a fault
 * through, so an attempt that could not be judged still says what it found.
 */
export const settleReportedFault = (
  state: TaskGraph,
  authority: ImplementationAttemptAuthority,
  observedAt: IsoInstant,
  fault: AttemptFault,
  ledger: LedgerObservation,
): ImplementationSettlementApplicationResult => withProblemReports(settleAttemptFault(state, authority, observedAt, fault), authority, ledger);
