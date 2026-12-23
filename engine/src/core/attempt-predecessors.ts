/**
 * Which attempts of a Task still matter (ADR-0167): the earlier ones whose
 * unfinished work its next attempt continues ("Retries"), and so the ones whose
 * worktree is kept ("Clean-up"). Pure.
 */
import type { Task } from "../types";
import type { ImplementationAttemptSettlementReceipt, ImplementationAuthorityDigest } from "./implementation-completion";

/** After one of these the Task starts from the main tree: it holds the implemented files, or the operator's fix of an escalated attempt. */
const STARTS_AFRESH: ReadonlySet<ImplementationAttemptSettlementReceipt["transition"]> = new Set(["implemented", "escalation-remediated"]);

/** The attempts of the Task that ended without finishing it, since it last started afresh, the newest first. */
export function unfinishedAttempts(history: readonly ImplementationAttemptSettlementReceipt[]): readonly ImplementationAuthorityDigest[] {
  const start = history.findLastIndex(({ transition }) => STARTS_AFRESH.has(transition)) + 1;
  return history.slice(start).map(({ authorityDigest }) => authorityDigest).reverse();
}

/** The attempts whose worktree is still needed: each live one, and the ones a retry would continue. */
export const attemptsInUse = (tasks: readonly Task[]): ReadonlySet<ImplementationAuthorityDigest> =>
  new Set(tasks.flatMap(({ active_implementation_attempt: live, implementation_attempt_history: history = [] }) =>
    [...(live === undefined ? [] : [live.authorityDigest]), ...unfinishedAttempts(history)]));
