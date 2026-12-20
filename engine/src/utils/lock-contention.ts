/**
 * The shell side of the lock wait (ADR-0155): the typed refusal a lock throws
 * when `stepLockWait` gives up, and the clock and jitter it reads. Both locks
 * (`lock.ts`, and the anchored lock in `no-follow-fs.ts`) share them, so a
 * caller can tell contention, which reserved and changed nothing, from every
 * other failure.
 */

import { describeLockContention, type LockContention } from "../core/lock-wait";

/** A lock that stayed contended: thrown before the protected operation ran, so it changed nothing. */
export class LockContentionError extends Error {
  override readonly name = "LockContentionError";

  constructor(
    readonly lockName: string,
    readonly contention: LockContention,
    kind: "lock" | "anchored lock",
  ) {
    super(`Could not acquire ${kind} ${lockName}: ${describeLockContention(contention)}`);
  }
}

/** A monotonic clock reading: a wait is measured in elapsed time, never in wall-clock time. */
export const lockClock = (): number => performance.now();

/** One jitter draw in [0, 1). */
export const lockJitter = (): number => Math.random();
