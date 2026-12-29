/**
 * What a run reports about itself: its status, whether its coverage settled and
 * is complete, and what stands between it and publication (ADR-0203, ADR-0218).
 * `start`, `status`, `findings` and `publish` all read the one state derived
 * here (`runStateOf`).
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

import { match } from "ts-pattern";
import { concatNonEmpty, isNonEmpty, nonEmpty, nonEmptyOf, type NonEmpty } from "./orchestration-contract/identity";
import type { SecurityIncompleteReason, SecurityRunMetadata } from "./security-audit-contract";
import {
  blockerText,
  causedDeferrals,
  coverageSettled,
  publicationGaps,
  uncausedDeferrals,
  type CoverageGap,
  type CoverageLedger,
} from "./security-coverage";
import { criticHoldOf, type ClearedStanding, type CriticStanding } from "./security-critic-standing";

/** The status `publish` commits, in the fields `run.json` records. An incomplete
 *  run always names its reason. */
export type SettledStatus =
  | Readonly<{ runStatus: "complete"; incompleteReason: null }>
  | Readonly<{ runStatus: "incomplete"; incompleteReason: SecurityIncompleteReason }>;

/** What a run is worth now: what holds it back, or the status it can be
 *  published with. There is no third case, so a run nothing holds back always
 *  has a status to commit. */
export type RunState =
  /** Work is open, or the critic's standing holds the run back. */
  | Readonly<{ kind: "in-progress"; gaps: NonEmpty<CoverageGap> }>
  /** Every unit is settled or deferred, but not every deferral names a cause, so
   *  there is no incomplete reason to record (ADR-0131): the units, in ledger order. */
  | Readonly<{ kind: "unattributed-deferrals"; gaps: NonEmpty<CoverageGap>; coverageIds: NonEmpty<string> }>
  | Readonly<{ kind: "ready"; status: SettledStatus }>;

export type UnattributedDeferrals = Extract<RunState, Readonly<{ kind: "unattributed-deferrals" }>>;

/** The status a run without a gap has under its critic's standing. Such a run
 *  holds no open work and no uncaused deferral, so without a deferral every unit
 *  is settled. The reason is the waiver's cause when the critic was waived, else
 *  the first deferred unit's, in ledger order (ADR-0131). */
const settledStatusOf = (ledger: CoverageLedger, critic: ClearedStanding): SettledStatus =>
  match(critic)
    .returnType<SettledStatus>()
    .with({ kind: "waived" }, { kind: "work-deferred" }, ({ cause }) => ({ runStatus: "incomplete", incompleteReason: cause }))
    .with({ kind: "no-work-remains" }, () => {
      const [deferral] = causedDeferrals(ledger);
      return deferral === undefined
        ? { runStatus: "complete", incompleteReason: null }
        : { runStatus: "incomplete", incompleteReason: deferral.cause };
    })
    .exhaustive();

/**
 * The state of an open run, derived in ONE place from its ledger and its
 * critic's standing.
 *
 * A run is in progress while a unit awaits a hunt, is being hunted or awaits a
 * critic's decision (a `blocked` hunt, an unconfirmed exclusion), and while the
 * critic's standing holds it back (`criticHoldOf`): no answer was merged, a hunt
 * settled after the last one, or that answer named work that is not yet
 * deferred. A waived critic holds nothing back.
 */
export function runStateOf(ledger: CoverageLedger, critic: CriticStanding): RunState {
  const hold = criticHoldOf(critic);
  const ledgerGaps = publicationGaps(ledger);
  if (hold.kind === "held") return heldBack(ledger, concatNonEmpty(ledgerGaps, nonEmptyOf(hold.gap)));
  return isNonEmpty(ledgerGaps) ? heldBack(ledger, ledgerGaps) : { kind: "ready", status: settledStatusOf(ledger, hold.standing) };
}

const heldBack = (ledger: CoverageLedger, gaps: NonEmpty<CoverageGap>): RunState => {
  const coverageIds = coverageSettled(ledger) ? nonEmpty(uncausedDeferrals(ledger)) : null;
  return coverageIds === null ? { kind: "in-progress", gaps } : { kind: "unattributed-deferrals", gaps, coverageIds };
};

/** The status an open run reports. One whose deferral names no cause is shown
 *  incomplete with no reason yet (ADR-0131); `start` and `publish` refuse it. */
export type ReportedRunStatus =
  | SettledStatus
  | Readonly<{ runStatus: "in_progress"; incompleteReason: null }>
  | Readonly<{ runStatus: "incomplete"; incompleteReason: null }>;

export const reportedStatusOf = (state: RunState): ReportedRunStatus =>
  match(state)
    .returnType<ReportedRunStatus>()
    .with({ kind: "in-progress" }, () => ({ runStatus: "in_progress", incompleteReason: null }))
    .with({ kind: "unattributed-deferrals" }, () => ({ runStatus: "incomplete", incompleteReason: null }))
    .with({ kind: "ready" }, ({ status }) => status)
    .exhaustive();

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
  const state = runStateOf(ledger, critic);
  const gaps = state.kind === "ready" ? [] : state.gaps;
  if (run.published) {
    return {
      status: { runStatus: run.runStatus, incompleteReason: run.incompleteReason },
      settled: true,
      complete: run.runStatus === "complete",
      publication: { state: "published", disclosures: [...claimBlockers, ...gaps.map(({ fact }) => fact)] },
    };
  }
  const status = reportedStatusOf(state);
  return {
    status,
    settled: coverageSettled(ledger),
    complete: status.runStatus === "complete",
    publication: { state: "open", blockers: [...claimBlockers, ...gaps.map(blockerText)] },
  };
}
