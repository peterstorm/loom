/**
 * The shell side of the lock wait (ADR-0155): one driver that both
 * cross-process locks (`lock.ts`, and the anchored lock in `no-follow-fs.ts`)
 * wait through, and the typed refusal it throws when `stepLockWait` gives up.
 *
 * A lock supplies only its attempt: acquired, retry at once (it just retired a
 * stale holder), or held by an observed holder. The driver owns everything
 * else: judging each held attempt, sleeping the jittered delay, and throwing
 * `LockContentionError` before the protected operation runs, so a caller can
 * tell contention, which reserved and changed nothing, from every other
 * failure. The clock, jitter and sleep come through `LockWaitClock`, so a test
 * drives a stall or a ceiling deterministically.
 */

import {
  beginLockWait,
  describeLockContention,
  stepLockWait,
  type LockContention,
  type LockHolder,
  type LockWait,
  type LockWaitPolicy,
} from "../core/lock-wait";

/** Which lock a contention names: a `lock.ts` lock file by its path, or an anchored lock by its leaf. */
export type LockIdentity =
  | Readonly<{ kind: "lock-file"; path: string }>
  | Readonly<{ kind: "anchored"; leaf: string }>;

const describeLockIdentity = (lock: LockIdentity): string =>
  lock.kind === "lock-file" ? `lock ${lock.path}` : `anchored lock ${lock.leaf}`;

/** A lock that stayed contended: thrown before the protected operation ran, so it changed nothing. */
export class LockContentionError extends Error {
  override readonly name = "LockContentionError";

  constructor(
    readonly lock: LockIdentity,
    readonly contention: LockContention,
  ) {
    super(`Could not acquire ${describeLockIdentity(lock)}: ${describeLockContention(contention)}`);
  }
}

/** One acquisition attempt, as a lock reports it. */
export type LockAttempt<T> =
  | Readonly<{ kind: "acquired"; value: T }>
  | Readonly<{ kind: "retry-now" }>
  | Readonly<{ kind: "held"; holder: LockHolder }>;

/** The wait's effects: a monotonic clock reading, one jitter draw in [0, 1), and the two ways to sleep. */
export type LockWaitClock = Readonly<{
  now: () => number;
  jitter: () => number;
  sleep: (milliseconds: number) => Promise<void>;
  sleepSync: (milliseconds: number) => void;
}>;

/** Elapsed time, never wall-clock time, and a real sleep. */
export const SYSTEM_LOCK_WAIT_CLOCK: LockWaitClock = Object.freeze({
  now: () => performance.now(),
  jitter: () => Math.random(),
  sleep: (milliseconds: number) => new Promise<void>((resolveSleep) => setTimeout(resolveSleep, milliseconds)),
  sleepSync: (milliseconds: number) => {
    const signal = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
    Atomics.wait(signal, 0, 0, milliseconds);
  },
});

type LockProgress<T> =
  | Readonly<{ kind: "acquired"; value: T }>
  | Readonly<{ kind: "sleep"; waiting: LockWait; delayMs: number }>;

/** Attempt until the lock is ours or a holder blocks it, then judge that attempt; a give-up throws. */
function advance<T>(
  lock: LockIdentity,
  attempt: () => LockAttempt<T>,
  waiting: LockWait,
  policy: LockWaitPolicy,
  clock: LockWaitClock,
): LockProgress<T> {
  for (;;) {
    const outcome = attempt();
    if (outcome.kind === "acquired") return outcome;
    if (outcome.kind === "retry-now") continue;
    const step = stepLockWait(policy, waiting, outcome.holder, clock.now(), clock.jitter());
    if (step.kind === "give-up") throw new LockContentionError(lock, step.contention);
    return { kind: "sleep", waiting: step.wait, delayMs: step.delayMs };
  }
}

/** Wait for `lock` through `attempt` (ADR-0155), returning what the acquiring attempt returned. */
export async function waitForLock<T>(
  lock: LockIdentity,
  attempt: () => LockAttempt<T>,
  policy: LockWaitPolicy,
  clock: LockWaitClock = SYSTEM_LOCK_WAIT_CLOCK,
): Promise<T> {
  let progress = advance(lock, attempt, beginLockWait(clock.now()), policy, clock);
  while (progress.kind === "sleep") {
    await clock.sleep(progress.delayMs);
    progress = advance(lock, attempt, progress.waiting, policy, clock);
  }
  return progress.value;
}

/** The same wait for a synchronous shell boundary. */
export function waitForLockSync<T>(
  lock: LockIdentity,
  attempt: () => LockAttempt<T>,
  policy: LockWaitPolicy,
  clock: LockWaitClock = SYSTEM_LOCK_WAIT_CLOCK,
): T {
  let progress = advance(lock, attempt, beginLockWait(clock.now()), policy, clock);
  while (progress.kind === "sleep") {
    clock.sleepSync(progress.delayMs);
    progress = advance(lock, attempt, progress.waiting, policy, clock);
  }
  return progress.value;
}
