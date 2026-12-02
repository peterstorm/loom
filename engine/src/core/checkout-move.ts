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
 * **Checkout Move**, and the batch keeps that first cause for every child it
 * has left: one batch, one cause, never one diagnosis per killed child.
 *
 * Pure: the checkout observation arrives as a thunk the shell implements, and
 * it is not called once the batch already holds its refusal.
 */

import type { EngineRevision } from "../types";

const freeze = Object.freeze;

/** What the parent observed of the checkout when one child was dispatched. */
export type CheckoutObservation =
  | Readonly<{ kind: "observed"; revision: EngineRevision }>
  /** The checkout could not be hashed: a file missing or unreadable mid-move. */
  | Readonly<{ kind: "unreadable"; cause: string }>;

/**
 * Why no child of a batch admitted at `admittedAt` may be dispatched. A
 * `checkout-moved` always names two different revisions: `judgeChildDispatch`
 * mints one only then.
 */
export type CheckoutMove =
  | Readonly<{ kind: "checkout-moved"; admittedAt: EngineRevision; now: EngineRevision }>
  | Readonly<{ kind: "checkout-unreadable"; admittedAt: EngineRevision; cause: string }>;

/** What the dispatch guard knows of one batch: its Admission Revision and the
 *  refusal it already gave, if any. */
export type BatchDispatchRevision = Readonly<{
  admittedAt: EngineRevision;
  refusal: CheckoutMove | null;
}>;

export type ChildDispatchVerdict =
  | Readonly<{ kind: "admitted"; revision: EngineRevision }>
  | Readonly<{ kind: "refused"; move: CheckoutMove }>;

/**
 * Judge one child of `batch` at its dispatch. A batch that already refused a
 * child refuses every remaining one with the same cause, without observing the
 * checkout again; otherwise the child is admitted exactly when the checkout
 * hashes to the Admission Revision, and an unreadable checkout is refused
 * (fail closed).
 */
export function judgeChildDispatch(
  batch: BatchDispatchRevision,
  observeCheckout: () => CheckoutObservation,
): ChildDispatchVerdict {
  if (batch.refusal !== null) return freeze({ kind: "refused" as const, move: batch.refusal });
  const observed = observeCheckout();
  if (observed.kind === "unreadable") {
    return freeze({
      kind: "refused" as const,
      move: freeze({ kind: "checkout-unreadable" as const, admittedAt: batch.admittedAt, cause: observed.cause }),
    });
  }
  return observed.revision === batch.admittedAt
    ? freeze({ kind: "admitted" as const, revision: observed.revision })
    : freeze({
        kind: "refused" as const,
        move: freeze({ kind: "checkout-moved" as const, admittedAt: batch.admittedAt, now: observed.revision }),
      });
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
