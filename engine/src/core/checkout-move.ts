/**
 * One run, one revision, at child dispatch (loom#226, ADR-0121).
 *
 * A Pi spawn batch is admitted once, by the parent's `tool_call` guard, at the
 * Runtime Revision the parent loaded: its **Admission Revision**. The launcher
 * then starts the batch's children over minutes, and each child loads the
 * Loom extension from the plugin checkout as it stands at that moment. A
 * checkout that moved in between would hand the child another engine than
 * the batch was admitted under, and the child would die at its readiness
 * handshake or run mixed-revision.
 *
 * So the parent judges every child again at dispatch, against the batch's
 * Admission Revision: the child is admitted only while the checkout still
 * hashes to it. Otherwise the child is refused with one named cause, a
 * **Checkout Move**, and the batch becomes refused: it keeps that first cause
 * for every child it has left, and records each slot it refused. One batch,
 * one cause, never one diagnosis per killed child.
 *
 * Pure: the checkout observation arrives as a thunk the shell implements, and
 * it is not called once the batch is refused.
 */

import type { EngineRevision } from "../types";
import { sameLaunchSlot, type PiSubagentLaunchSlot } from "./pi-launch-slot";

const freeze = Object.freeze;

/** What the parent observed of the checkout when one child was dispatched. */
export type CheckoutObservation =
  | Readonly<{ kind: "observed"; revision: EngineRevision }>
  /** The checkout could not be hashed: a file missing or unreadable mid-move. */
  | Readonly<{ kind: "unreadable"; cause: string }>;

declare const CHECKOUT_MOVED: unique symbol;

/** The checkout hashes to `now`, which is not the batch's Admission Revision. */
export type CheckoutMoved = Readonly<{
  /** Nominal constructor-origin witness: only `checkoutMoveBetween` mints this
   *  variant, so its two revisions always differ. */
  readonly [CHECKOUT_MOVED]: true;
  kind: "checkout-moved";
  admittedAt: EngineRevision;
  now: EngineRevision;
}>;

/** Why no child of a batch admitted at `admittedAt` may be dispatched. */
export type CheckoutMove =
  | CheckoutMoved
  | Readonly<{ kind: "checkout-unreadable"; admittedAt: EngineRevision; cause: string }>;

/**
 * The move from `admittedAt` to `now`, or `null` when the checkout still
 * hashes to the revision its batch was admitted at: the one constructor of a
 * `checkout-moved`, so one naming the same revision twice cannot exist.
 */
export function checkoutMoveBetween(admittedAt: EngineRevision, now: EngineRevision): CheckoutMoved | null {
  if (admittedAt === now) return null;
  return freeze({ kind: "checkout-moved" as const, admittedAt, now }) as CheckoutMoved;
}

/** A batch's refused slots: never empty, each slot once, in refusal order. */
export type RefusedSlots = readonly [PiSubagentLaunchSlot, ...PiSubagentLaunchSlot[]];

/** A batch whose dispatch guard has refused no child yet. */
export type OpenBatchDispatch = Readonly<{ kind: "open"; admittedAt: EngineRevision }>;

/** A batch whose dispatch guard refused a child: its one Checkout Move, which
 *  names the Admission Revision, and every slot refused for it. */
export type BatchDispatchRefusal = Readonly<{ kind: "refused"; move: CheckoutMove; slots: RefusedSlots }>;

/** What the dispatch guard knows of one batch. The Admission Revision has one
 *  copy: an open batch's own, or its refusal's move's. */
export type BatchDispatchRevision = OpenBatchDispatch | BatchDispatchRefusal;

export const openBatchDispatch = (admittedAt: EngineRevision): OpenBatchDispatch =>
  freeze({ kind: "open" as const, admittedAt });

/** The revision the batch was admitted at, whether or not it refused a child. */
export function admissionRevisionOf(batch: BatchDispatchRevision): EngineRevision {
  switch (batch.kind) {
    case "open":
      return batch.admittedAt;
    case "refused":
      return batch.move.admittedAt;
    default:
      return assertNever(batch);
  }
}

/** A child's verdict. A refused child carries the batch's refusal with its
 *  slot recorded, which is the batch's state from then on. */
export type ChildDispatchVerdict =
  | Readonly<{ kind: "admitted" }>
  | Readonly<{ kind: "refused"; refusal: BatchDispatchRefusal }>;

const ADMITTED: ChildDispatchVerdict = freeze({ kind: "admitted" as const });

const refusedWith = (move: CheckoutMove, slots: RefusedSlots): ChildDispatchVerdict =>
  freeze({ kind: "refused" as const, refusal: freeze({ kind: "refused" as const, move, slots }) });

/**
 * Judge the child at `slot` of `batch` at its dispatch. A refused batch
 * refuses every remaining child with its one cause, recording the slot once,
 * without observing the checkout again. An open batch admits the child
 * exactly when the checkout hashes to its Admission Revision, and refuses it
 * on any other revision or an unreadable checkout (fail closed).
 */
export function judgeChildDispatch(
  batch: BatchDispatchRevision,
  slot: PiSubagentLaunchSlot,
  observeCheckout: () => CheckoutObservation,
): ChildDispatchVerdict {
  if (batch.kind === "refused") {
    return batch.slots.some((refused) => sameLaunchSlot(refused, slot))
      ? freeze({ kind: "refused" as const, refusal: batch })
      : refusedWith(batch.move, freeze<RefusedSlots>([...batch.slots, slot]));
  }
  const observed = observeCheckout();
  const move: CheckoutMove | null = observed.kind === "unreadable"
    ? freeze({ kind: "checkout-unreadable" as const, admittedAt: batch.admittedAt, cause: observed.cause })
    : checkoutMoveBetween(batch.admittedAt, observed.revision);
  return move === null ? ADMITTED : refusedWith(move, freeze<RefusedSlots>([slot]));
}

/**
 * The one named cause, as the launcher, the operator and the orchestrating
 * model read it: the headline, then the recovery ADR-0115 gives for a moved
 * checkout. `adoptCommand` is the exact `adopt-engine-revision` command of the
 * package the parent was entered from.
 */
export function renderCheckoutMove(move: CheckoutMove, adoptCommand: string): string {
  const headline = move.kind === "checkout-moved"
    ? `checkout moved: admitted at ${move.admittedAt}, now ${move.now} — /reload and resume`
    : `checkout unreadable: admitted at ${move.admittedAt}, the checkout could not be hashed (${move.cause}) — /reload and resume`;
  return [
    `${headline}.`,
    "Loom refused this child before launch rather than start it on another engine than its batch was admitted under;",
    "its attempt and issued request were left retriable.",
    `After /reload, run \`${adoptCommand}\` if the TaskGraph is pinned to the old revision, then dispatch the refused children again.`,
  ].join(" ");
}

function assertNever(value: never): never {
  throw new Error(`unreachable batch dispatch state: ${JSON.stringify(value)}`);
}
