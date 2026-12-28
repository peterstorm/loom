/**
 * Sub-domain volume of the orchestration shared kernel: a slot or request id
 * across restarts (ADR-0204). A restarted slot is the replaced one's identity
 * with `:restart-<n>` after it, on the slot and on both its requests, `n`
 * counting that slot's restarts.
 *
 * To every id parser the suffix is ordinary text. A parser that compares an id
 * with a derived one accepts a restarted slot only if it reads the id through
 * this codec, so one that does not refuses it.
 * Pure module: no I/O, no clock, no randomness.
 */

const RESTART_SUFFIX = /:restart-([1-9]\d?)$/u;

/** One attempt of a slot, as far as its place among the slot's attempts goes. */
type SlotAttempt = Readonly<{ slotId: string; attempt: number }>;

/** A slot or request id as it was before any restart. */
export const baseIdentity = (id: string): string => id.replace(RESTART_SUFFIX, "");

/** How often the slot `id` names was restarted. */
export const slotRestarts = (id: string): number => Number(RESTART_SUFFIX.exec(id)?.[1] ?? 0);

/** `id` as it is after that many restarts. */
export const restartedIdentity = (id: string, restarts: number): string => `${baseIdentity(id)}:restart-${restarts}`;

/** Where one attempt stands among all attempts of its slot, those of its restarts included: a later one is larger. */
export const slotAttemptOrder = ({ slotId, attempt }: SlotAttempt): number => slotRestarts(slotId) * 2 + attempt;

/** Sorts a slot's attempts first to last, those of its restarts included. */
export const bySlotAttempt = (one: SlotAttempt, other: SlotAttempt): number => slotAttemptOrder(one) - slotAttemptOrder(other);

/** Whether `one` was asked after `other` of the same slot, its restarts included. */
export const isLaterAttempt = (one: SlotAttempt, other: SlotAttempt): boolean =>
  baseIdentity(one.slotId) === baseIdentity(other.slotId) && bySlotAttempt(one, other) > 0;
