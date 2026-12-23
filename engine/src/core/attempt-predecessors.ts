/**
 * The earlier attempts whose unfinished work a Task's next attempt continues
 * (ADR-0167, "Retries"). Pure.
 */
import type { ImplementationAttemptSettlementReceipt, ImplementationAuthorityDigest } from "./implementation-completion";

/** After one of these the Task starts from the main tree: it holds the implemented files, or the operator's fix of an escalated attempt. */
const STARTS_AFRESH: ReadonlySet<ImplementationAttemptSettlementReceipt["transition"]> = new Set(["implemented", "escalation-remediated"]);

/** The attempts of the Task that ended without finishing it, since it last started afresh, the newest first. */
export function unfinishedAttempts(history: readonly ImplementationAttemptSettlementReceipt[]): readonly ImplementationAuthorityDigest[] {
  const start = history.findLastIndex(({ transition }) => STARTS_AFRESH.has(transition)) + 1;
  return history.slice(start).map(({ authorityDigest }) => authorityDigest).reverse();
}
