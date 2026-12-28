/**
 * What a run reports about itself: its status, whether its coverage settled and
 * is complete, and what stands between it and publication (ADR-0203, ADR-0218).
 * `status`, `findings` and `publish` all read this one projection.
 *
 * An OPEN run is judged by its ledger and its critic's standing now, because
 * `run.json`'s copy of the status is only as current as the `start` that wrote
 * it. A PUBLISHED run is closed: it reports the status `publish` committed, and a
 * rule added since does not reopen it. What such a rule would have held back is
 * disclosed as a fact, without a remedy, because every operation that could act
 * on it refuses the run.
 *
 * Pure module: no I/O, no clock, no randomness.
 */

import { failure, success, type DomainResult } from "./orchestration-contract/identity";
import type { SecurityIncompleteReason, SecurityRunMetadata } from "./security-audit-contract";
import {
  blockerText,
  coverageComplete,
  coverageSettled,
  firstDeferralCause,
  publicationGaps,
  uncausedDeferrals,
  type CoverageLedger,
} from "./security-coverage";
import { criticGaps, type CriticStanding } from "./security-critic-standing";

/** The status of a run, derived in ONE place, in the fields `run.json` records.
 *  `start`, `status` and `publish` all ask this question, and answering it twice
 *  produced two predicates that disagreed about the same ledger. An incomplete
 *  run always names its reason. */
export type RunStatus =
  | Readonly<{ runStatus: "in_progress" | "complete"; incompleteReason: null }>
  | Readonly<{ runStatus: "incomplete"; incompleteReason: SecurityIncompleteReason }>;

/** Settled coverage whose deferred units do not all name a cause, so the run
 *  has no incomplete reason (ADR-0131): the units, in ledger order. */
export type UnattributedDeferrals = Readonly<{ kind: "unattributed-deferrals"; coverageIds: readonly [string, ...string[]] }>;

const IN_PROGRESS: RunStatus = { runStatus: "in_progress", incompleteReason: null };

/**
 * A run is `in_progress` while any unit awaits a hunt, is being hunted, or
 * awaits a critic's decision (a `blocked` hunt, an unconfirmed exclusion), and
 * while its critic has not judged the coverage as it stands or named work that
 * is not a disclosed gap. It is `complete` only when every unit is settled, none
 * is a disclosed gap and the critic's current answer is that no work remains.
 * Otherwise it is `incomplete`.
 *
 * An incomplete run's reason is the waiver's cause when its critic was waived,
 * else the cause its first deferred unit recorded, in ledger order (ADR-0131).
 * Nothing is inferred: while any deferred unit names no cause, there is no
 * status to record, and the refusal names those units.
 */
export function runStatusOf(ledger: CoverageLedger, critic: CriticStanding): DomainResult<RunStatus, UnattributedDeferrals> {
  if (!coverageSettled(ledger)) return success(IN_PROGRESS);
  const [unattributed, ...more] = uncausedDeferrals(ledger);
  if (unattributed !== undefined) return failure({ kind: "unattributed-deferrals", coverageIds: [unattributed, ...more] });
  if (criticGaps(critic).length > 0) return success(IN_PROGRESS);
  if (critic.kind === "no-work-remains" && coverageComplete(ledger)) return success({ runStatus: "complete", incompleteReason: null });
  const cause = critic.kind === "waived" ? critic.cause : firstDeferralCause(ledger);
  // A critic without a gap that neither stopped nor was waived named only
  // deferred units, so a cause exists; without one the run claims nothing.
  return success(cause === null ? IN_PROGRESS : { runStatus: "incomplete", incompleteReason: cause });
}

/** What `status` reports: the run's status, or, while a deferred unit names no
 *  cause, the run incomplete with no reason yet (ADR-0131). Only `status` and
 *  `findings` show this state; `start` and `publish` record `RunStatus` and
 *  refuse it. */
export type ReportedRunStatus = RunStatus | Readonly<{ runStatus: "incomplete"; incompleteReason: null }>;

export function reportedRunStatus(ledger: CoverageLedger, critic: CriticStanding): ReportedRunStatus {
  const status = runStatusOf(ledger, critic);
  return status.ok ? status.value : { runStatus: "incomplete", incompleteReason: null };
}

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
  critic: CriticStanding,
  claimBlockers: readonly string[],
): RunReport {
  const gaps = [...publicationGaps(ledger), ...criticGaps(critic)];
  if (run.published) {
    return {
      status: { runStatus: run.runStatus, incompleteReason: run.incompleteReason },
      settled: true,
      complete: run.runStatus === "complete",
      publication: { state: "published", disclosures: [...claimBlockers, ...gaps.map(({ fact }) => fact)] },
    };
  }
  const status = reportedRunStatus(ledger, critic);
  return {
    status,
    settled: coverageSettled(ledger),
    complete: status.runStatus === "complete",
    publication: { state: "open", blockers: [...claimBlockers, ...gaps.map(blockerText)] },
  };
}
