/**
 * Reclaim Reason (loom#301, ADR-0123): why a reservation was released without
 * its agent's settled SubagentStop, and how a reclaim receipt records it.
 *
 * A leaf of the core: the settlement receipts (`implementation-completion.ts`)
 * mint it and the retro facts read it, so it imports nothing that imports them.
 *
 * Pure.
 */

import { GONE_REASONS, type GoneReason } from "./roster-liveness";
import { environmentFault, environmentFaultFailureKind } from "./attempt-fault";

/**
 * Why Reservation Liveness judged a reservation reclaimable: nobody claimed it
 * within its start window and no agent may be serving it, or its claimant is
 * gone for the named reason.
 */
export type JudgedReclaim = "unclaimed" | `agent-${GoneReason}`;

/**
 * Why a reservation was released: judged reclaimable, or its own spawn was
 * withdrawn before launch (a rollback by the harness that admitted it, which
 * no liveness judgment produces).
 */
export type ReclaimReason = JudgedReclaim | "spawn-withdrawn";

/** The reclaim reason of a claimant gone for `reason`. */
export const claimantGone = (reason: GoneReason): JudgedReclaim => `agent-${reason}`;

/** Every Reclaim Reason, closed. */
export const RECLAIM_REASONS: readonly ReclaimReason[] = Object.freeze([
  "unclaimed",
  "spawn-withdrawn",
  ...GONE_REASONS.map(claimantGone),
]);

/** The failure kind every reclaim receipt carries, beside its reason. */
export const RESERVATION_RECLAIMED = "reservation-reclaimed";

const REASON_PREFIX = "reclaim-reason:";

/**
 * The sorted, distinct failure kinds of a reclaim receipt: the environment
 * fault it is (ADR-0130), so it counts toward the Environment Block Cap; its
 * reason; and the reclaim itself.
 */
export const reclaimFailureKinds = (reason: ReclaimReason): readonly [string, string, string] =>
  Object.freeze([
    environmentFaultFailureKind(environmentFault("reservation-reclaimed", `reservation reclaimed: ${reason}`)),
    `${REASON_PREFIX}${reason}`,
    RESERVATION_RECLAIMED,
  ] as const);

/** A reclaim as a receipt recorded it; receipts from before ADR-0123 recorded no reason. */
export type RecordedReclaim = ReclaimReason | "unrecorded";

const isReclaimReason = (text: string): text is ReclaimReason => (RECLAIM_REASONS as readonly string[]).includes(text);

/** The reclaim a receipt's failure kinds record, or null when they record none. */
export function recordedReclaimOf(failureKinds: readonly string[]): RecordedReclaim | null {
  if (!failureKinds.includes(RESERVATION_RECLAIMED)) return null;
  const reason = failureKinds.flatMap((kind) => kind.startsWith(REASON_PREFIX) ? [kind.slice(REASON_PREFIX.length)] : []).at(0);
  return reason !== undefined && isReclaimReason(reason) ? reason : "unrecorded";
}

/** The reclaims of a reservation under which no agent took a turn. */
const WITHOUT_A_RUN: readonly ReclaimReason[] = ["spawn-withdrawn", "unclaimed", "agent-never-started"];

/** Whether a receipt's failure kinds record an attempt no agent ever ran, so it changed nothing. */
export function recordsNoRun(failureKinds: readonly string[]): boolean {
  const reclaim = recordedReclaimOf(failureKinds);
  return WITHOUT_A_RUN.some((reason) => reason === reclaim);
}
