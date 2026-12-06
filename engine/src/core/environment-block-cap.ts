/**
 * Environment Block Cap (loom#332 C3, ADR-0130): how many consecutive
 * environment blocks one semantic attempt may settle before its lineage
 * escalates.
 *
 * An environment fault (`attempt-fault.ts`) consumes no semantic attempt, so
 * without a cap a broken environment re-dispatches the same attempt for ever.
 * The count is derived from the settlement receipts alone, by one pure step
 * that the lineage projection (`implementation-retry.ts`), the settlement
 * oracle and the retro facts all fold: there is no stored counter.
 *
 * - An `infrastructure-blocked` receipt that records an environment fault
 *   counts one block.
 * - An `infrastructure-blocked` receipt minted before ADR-0130 records none and
 *   counts nothing, and resets nothing: old blocks count from the point the
 *   rule was introduced.
 * - Every other receipt ends the semantic attempt it settles (`implemented`,
 *   `retry-required`, `escalation-required`) or reopens a fresh one
 *   (`escalation-remediated`), so the count starts again from zero.
 *
 * Reaching the cap is a terminal escalation of the lineage, retired only by
 * `escalation-remediated`.
 *
 * Pure.
 */

import { recordedEnvironmentFaults } from "./attempt-fault";

/**
 * The consecutive environment blocks one semantic attempt may settle; the
 * block that reaches it escalates. Three: one block may be a transient (a lock
 * held a moment, a harness hiccup), and a second confirms whether it was; a
 * third consecutive block with nothing observed in between shows an
 * environment that re-dispatching does not repair, while every dispatch costs
 * a whole agent run. ADR-0130 records the choice.
 */
export const ENVIRONMENT_BLOCK_CAP = 3;

/** The counted blocks of a semantic attempt that has not reached the cap. */
export type EnvironmentBlocksBelowCap = 0 | 1 | 2;

/** Where the current semantic attempt stands against the cap. */
export type EnvironmentBlockStanding =
  | Readonly<{ kind: "below-cap"; blocks: EnvironmentBlocksBelowCap }>
  | Readonly<{ kind: "cap-reached" }>;

/** Each count below the cap and what one more counted block makes it. */
const AFTER_ONE_MORE_BLOCK: Readonly<Record<EnvironmentBlocksBelowCap, EnvironmentBlockStanding>> = Object.freeze({
  0: Object.freeze({ kind: "below-cap", blocks: 1 }),
  1: Object.freeze({ kind: "below-cap", blocks: 2 }),
  2: Object.freeze({ kind: "cap-reached" }),
});

/** A fresh semantic attempt: no block counted. */
export const NO_ENVIRONMENT_BLOCKS: EnvironmentBlockStanding = Object.freeze({ kind: "below-cap", blocks: 0 });

/** Every transition a settlement receipt records. Declared here so this module imports no settlement module. */
type SettlementTransition =
  | "implemented"
  | "retry-required"
  | "escalation-required"
  | "infrastructure-blocked"
  | "escalation-remediated";

/** What the count reads of one receipt. */
export type CountedReceipt = Readonly<{ transition: SettlementTransition; failureKinds: readonly string[] }>;

/** Whether a receipt counts one block: an `infrastructure-blocked` receipt that records an environment fault. */
export const countsTowardEnvironmentCap = (receipt: CountedReceipt): boolean =>
  receipt.transition === "infrastructure-blocked" && recordedEnvironmentFaults(receipt.failureKinds).length > 0;

/**
 * The standing after one more receipt. An uncounted `infrastructure-blocked`
 * receipt leaves it as it was; any other non-block receipt starts the count
 * again. A counted block after the cap was reached stays at the cap: the
 * lineage projection refuses such a history before it reads the standing.
 */
export function stepEnvironmentBlocks(standing: EnvironmentBlockStanding, receipt: CountedReceipt): EnvironmentBlockStanding {
  if (receipt.transition !== "infrastructure-blocked") return NO_ENVIRONMENT_BLOCKS;
  if (!countsTowardEnvironmentCap(receipt)) return standing;
  return standing.kind === "cap-reached" ? standing : AFTER_ONE_MORE_BLOCK[standing.blocks];
}

/** The standing of the semantic attempt a history ends in. */
export const environmentBlockStanding = (history: readonly CountedReceipt[]): EnvironmentBlockStanding =>
  history.reduce(stepEnvironmentBlocks, NO_ENVIRONMENT_BLOCKS);

/** How many of a history's receipts reached the cap: each one escalated its lineage. */
export function environmentEscalationCount(history: readonly CountedReceipt[]): number {
  let standing = NO_ENVIRONMENT_BLOCKS;
  let escalations = 0;
  for (const receipt of history) {
    const next = stepEnvironmentBlocks(standing, receipt);
    if (next.kind === "cap-reached" && standing.kind === "below-cap") escalations += 1;
    standing = next;
  }
  return escalations;
}
