/**
 * What a run reports about itself: its status, whether its coverage settled and
 * is complete, and what stands between it and publication (ADR-0203). `status`,
 * `findings` and `publish` all read this one projection.
 *
 * An OPEN run is judged by its ledger now, because `run.json`'s copy of the
 * status is only as current as the `start` that wrote it. A PUBLISHED run is
 * closed: it reports the status `publish` committed, and a rule added since does
 * not reopen it. What such a rule would have held back is disclosed as a fact,
 * without a remedy, because every operation that could act on it refuses the run.
 *
 * Pure module: no I/O, no clock, no randomness.
 */

import type { SecurityRunMetadata } from "./security-audit-contract";
import {
  coverageBlockers,
  coverageComplete,
  coverageSettled,
  publicationGaps,
  reportedRunStatus,
  type CoverageLedger,
} from "./security-coverage";

/** Where publication stands. Only an open run has blockers, and only a published
 *  one has disclosures. */
export type PublicationStanding =
  | Readonly<{ state: "open"; blockers: readonly string[] }>
  | Readonly<{ state: "published"; disclosures: readonly string[] }>;

export type RunReport = Readonly<{
  status: Pick<SecurityRunMetadata, "runStatus" | "incompleteReason">;
  settled: boolean;
  complete: boolean;
  publication: PublicationStanding;
}>;

/** `claimBlockers` are adjudication's: the confirmed claims no counted ballot carries. */
export function reportRun(
  run: Pick<SecurityRunMetadata, "published" | "runStatus" | "incompleteReason">,
  ledger: CoverageLedger,
  claimBlockers: readonly string[],
): RunReport {
  if (run.published) {
    return {
      status: { runStatus: run.runStatus, incompleteReason: run.incompleteReason },
      settled: true,
      complete: run.runStatus === "complete",
      publication: { state: "published", disclosures: [...claimBlockers, ...publicationGaps(ledger).map(({ fact }) => fact)] },
    };
  }
  return {
    status: reportedRunStatus(ledger),
    settled: coverageSettled(ledger),
    complete: coverageComplete(ledger),
    publication: { state: "open", blockers: [...claimBlockers, ...coverageBlockers(ledger)] },
  };
}
