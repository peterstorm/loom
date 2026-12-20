/**
 * Lock wait test fixtures (ADR-0155): a policy fast enough to assert a give-up
 * in a quarter second against a real lock, a real pause, and a scripted clock
 * that drives the shared wait driver with no real time passing.
 */

import { lockWaitPolicy } from "../../src/core/lock-wait";
import type { LockWaitClock } from "../../src/utils/lock-contention";

/** A wait that gives up on a stalled holder in a quarter second. */
export const FAST_LOCK_WAIT = lockWaitPolicy({ stallMs: 250, ceilingMs: 2_000, minPollMs: 5, maxPollMs: 15 });

/** A wait whose ceiling a lock that keeps changing hands reaches in under a second, before any one holder stalls. */
export const SHORT_CEILING_LOCK_WAIT = lockWaitPolicy({ stallMs: 400, ceilingMs: 800, minPollMs: 5, maxPollMs: 15 });

export const pause = (milliseconds: number): Promise<void> =>
  new Promise((resolvePause) => setTimeout(resolvePause, milliseconds));

/** A clock that only moves when the driver sleeps, recording every sleep. */
export type ScriptedLockClock = LockWaitClock & Readonly<{ sleeps: readonly number[]; elapsed: () => number }>;

export function scriptedLockClock(): ScriptedLockClock {
  let now = 0;
  const sleeps: number[] = [];
  const advance = (milliseconds: number): void => {
    sleeps.push(milliseconds);
    now += milliseconds;
  };
  return {
    now: () => now,
    jitter: () => 0.5,
    sleep: async (milliseconds) => advance(milliseconds),
    sleepSync: advance,
    sleeps,
    elapsed: () => now,
  };
}
