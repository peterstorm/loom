/**
 * Settlement Remedy (loom#332 C3, ADR-0130): what follows one settled
 * implementation attempt, as both harnesses print it beside the settlement.
 *
 * Running out of attempts always names its remedy: a terminal escalation
 * names the fix for each environment fault its receipt records and the exact
 * `helper orchestration remediate` command; a block below the Environment
 * Block Cap says how many more blocks escalate the Task; an agent fault says
 * the retry names it.
 *
 * Pure.
 */

import { match } from "ts-pattern";
import { describeEnvironmentFixes, receiptFaultOf } from "./attempt-fault";
import { ENVIRONMENT_BLOCK_CAP } from "./environment-block-cap";
import { describeSettlement } from "./implementation-application";
import type { ImplementationCompletionTransition } from "./implementation-completion";
import { escalationRemedy } from "./implementation-window";
import { isAttestationDriftFailureKind } from "./proof-obligations";

/** A settled transition: every Oracle outcome but an ignored delivery. */
export type SettledTransition = Exclude<ImplementationCompletionTransition, { kind: "ignored" }>;

/**
 * The next step after `transition` settled Task `taskId`'s attempt, or null
 * when the lineage simply goes on (implemented, or a judged retry whose
 * appendix already names its failures). A judged retry that records
 * attestation drift is terminal (the lineage projection escalates it), so it
 * names the remedy like every other escalation.
 */
export function settlementRemedy(taskId: string, transition: SettledTransition): string | null {
  const escalated = ({ receipt }: SettledTransition): string =>
    `${taskId} is escalated: ${escalationRemedy({ taskId, receiptId: receipt.receiptId, fault: receiptFaultOf(receipt) })}`;
  return match(transition)
    .with({ kind: "implemented" }, () => null)
    .with({ kind: "retry-required", basis: "judged" }, (retry) =>
      retry.receipt.failureKinds.some(isAttestationDriftFailureKind) ? escalated(retry) : null)
    .with({ kind: "retry-required", basis: "agent-fault" }, () =>
      `the agent's own fault consumed semantic attempt 1 of ${taskId}; its retry's appendix names the fault`)
    .with({ kind: "escalation-required" }, escalated)
    .with({ kind: "infrastructure-blocked" }, (blocked) => match(blocked.environmentBlocks)
      .with({ kind: "cap-reached" }, () => escalated(blocked))
      .with({ kind: "below-cap" }, ({ blocks }) => {
        const fixes = describeEnvironmentFixes(receiptFaultOf(blocked.receipt));
        const remaining = ENVIRONMENT_BLOCK_CAP - blocks;
        return `${taskId} may be dispatched again; ${remaining} more consecutive environment block(s) escalate it` +
          (fixes === "" ? "" : `. If the block persists, fix ${fixes}`);
      })
      .exhaustive())
    .exhaustive();
}

/** A settlement as a harness reports it: what settled, then its remedy when one follows. */
export function reportSettlement(taskId: string, transition: SettledTransition): string {
  const remedy = settlementRemedy(taskId, transition);
  return `${describeSettlement(transition)}${remedy === null ? "" : `. ${remedy}`}`;
}
