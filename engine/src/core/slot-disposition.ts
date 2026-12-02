/**
 * What settlement does with each slot of a finished Pi batch (loom#226,
 * ADR-0121): the one place the rule "refused before launch means retriable"
 * is decided.
 *
 * A slot the batch's dispatch guard refused never ran. Nothing at its result
 * index is evidence, so it is never captured, applied, rejected or reconciled
 * as missing, and it is left out of the shared-fault guess; its issued request
 * keeps its authority, and an implementation slot settles as unavailable
 * under the batch's one cause, which spends no retry budget. Every other slot
 * is settled from its result, or reconciled as missing when no result answers
 * for it. The settlement shell switches on these dispositions; it never
 * consults the refusal itself.
 *
 * Pure.
 */

import { renderCheckoutMove, type BatchDispatchRefusal } from "./checkout-move";
import type { PiSubagentLaunchSlot } from "./pi-launch-slot";

const freeze = Object.freeze;

/** One slot's disposition, at its result index. */
export type SlotDisposition =
  /** The dispatch guard refused the child: `cause` is the batch's one rendered
   *  Checkout Move. */
  | Readonly<{ kind: "refused-before-launch"; slot: PiSubagentLaunchSlot; cause: string }>
  /** A result answers for the slot: it is settled from that result. */
  | Readonly<{ kind: "settle" }>
  /** No result answers for the slot: none came back, or the one that did names
   *  another agent or Task. Such a present result is still processed, which
   *  names its mismatch. */
  | Readonly<{ kind: "missing" }>;

/** The batch-level fact the operator reads first: the one cause, and how many
 *  of the batch's slots it refused. */
export type BatchRefusalSummary = Readonly<{ cause: string; refused: number; slotCount: number }>;

export type BatchSlotDispositions = Readonly<{
  /** One disposition per slot of the batch, by result index. */
  slots: readonly SlotDisposition[];
  /** `null` when the dispatch guard refused no child. */
  refusal: BatchRefusalSummary | null;
}>;

const SETTLE: SlotDisposition = freeze({ kind: "settle" as const });
const MISSING: SlotDisposition = freeze({ kind: "missing" as const });

/**
 * Each slot's disposition. `answered` holds, per expected slot (the reserved
 * slots, or the returned results when nothing was reserved), whether a result
 * answers for it. A refused slot is refused-before-launch whatever came back;
 * the batch covers every expected slot and every refused one, so no slot the
 * guard refused can fall outside it. The cause is rendered once, here.
 */
export function disposeBatchSlots(
  answered: readonly boolean[],
  refusal: BatchDispatchRefusal | null,
  adoptCommand: string,
): BatchSlotDispositions {
  if (refusal === null) {
    return freeze({ slots: freeze(answered.map((ok) => (ok ? SETTLE : MISSING))), refusal: null });
  }
  const cause = renderCheckoutMove(refusal.move, adoptCommand);
  const refusedAt = new Map(refusal.slots.map((slot) => [slot.index, slot] as const));
  const slotCount = Math.max(answered.length, ...refusal.slots.map(({ index }) => index + 1));
  const slots = Array.from({ length: slotCount }, (_unused, index): SlotDisposition => {
    const slot = refusedAt.get(index);
    if (slot !== undefined) return freeze({ kind: "refused-before-launch" as const, slot, cause });
    return answered[index] === true ? SETTLE : MISSING;
  });
  return freeze({
    slots: freeze(slots),
    refusal: freeze({ cause, refused: refusedAt.size, slotCount }),
  });
}
