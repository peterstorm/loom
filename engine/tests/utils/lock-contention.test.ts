/**
 * The shared lock wait driver (ADR-0155), driven through a scripted clock: the
 * attempt a lock reports decides whether the driver returns, retries at once,
 * or sleeps and judges, and a give-up names the lock and why.
 */

import { describe, expect, it } from "vitest";
import { lockWaitPolicy, type LockHolder } from "../../src/core/lock-wait";
import {
  LockContentionError,
  waitForLock,
  waitForLockSync,
  type LockAttempt,
  type LockIdentity,
} from "../../src/utils/lock-contention";
import { scriptedLockClock } from "../fixtures/lock-wait";

const POLICY = lockWaitPolicy({ stallMs: 100, ceilingMs: 300, minPollMs: 10, maxPollMs: 10 });
const ANCHORED: LockIdentity = { kind: "anchored", leaf: ".task_graph" };
const LOCK_FILE: LockIdentity = { kind: "lock-file", path: "/state/session.cleanup" };

/** Attempts from a script, then forever the last one. */
function scripted<T>(...outcomes: readonly LockAttempt<T>[]): () => LockAttempt<T> {
  let next = 0;
  return () => outcomes[Math.min(next++, outcomes.length - 1)] as LockAttempt<T>;
}

const held = (holder: LockHolder): LockAttempt<never> => ({ kind: "held", holder });

/** A holder that hands the lock on at every attempt. */
function handingOff(): () => LockAttempt<never> {
  let generation = 0;
  return () => held(`holder-${generation++}`);
}

const refusal = (run: () => unknown): unknown => {
  try {
    run();
    return null;
  } catch (error) {
    return error;
  }
};

describe("waitForLock / waitForLockSync", () => {
  it("returns what the acquiring attempt returned, without sleeping", async () => {
    const clock = scriptedLockClock();
    expect(await waitForLock(ANCHORED, scripted({ kind: "acquired", value: "token" }), POLICY, clock)).toBe("token");
    expect(waitForLockSync(ANCHORED, scripted({ kind: "acquired", value: 7 }), POLICY, clock)).toBe(7);
    expect(clock.sleeps).toEqual([]);
  });

  it("retries at once after a reclaimed holder: no sleep, no judgement", async () => {
    const clock = scriptedLockClock();
    const attempt = scripted<string>({ kind: "retry-now" }, { kind: "retry-now" }, { kind: "acquired", value: "after-reclaim" });
    expect(await waitForLock(ANCHORED, attempt, POLICY, clock)).toBe("after-reclaim");
    expect(clock.sleeps).toEqual([]);
  });

  it("sleeps the policy's delay between held attempts until the lock is free", async () => {
    const clock = scriptedLockClock();
    const attempt = scripted<string>(held("a"), held("b"), { kind: "acquired", value: "won" });
    expect(await waitForLock(ANCHORED, attempt, POLICY, clock)).toBe("won");
    expect(clock.sleeps).toEqual([10, 10]);
  });

  it("gives up as stalled once one holder kept the lock for stallMs, naming the lock and the holder", async () => {
    const clock = scriptedLockClock();
    const refused = await waitForLock(ANCHORED, scripted(held("4242:1:stuck")), POLICY, clock).then(() => null, (error: unknown) => error);
    expect(refused).toBeInstanceOf(LockContentionError);
    expect(refused).toMatchObject({ lock: ANCHORED, contention: { kind: "stalled", holder: "4242:1:stuck", stalledMs: 100 } });
    expect(String(refused)).toContain('Could not acquire anchored lock .task_graph: holder "4242:1:stuck" kept it for 0.1s');
    expect(clock.elapsed()).toBe(100);
  });

  it("gives up at the ceiling while the lock keeps changing hands, never as stalled", async () => {
    const clock = scriptedLockClock();
    const refused = await waitForLock(LOCK_FILE, handingOff(), POLICY, clock).then(() => null, (error: unknown) => error);
    expect(refused).toMatchObject({ lock: LOCK_FILE, contention: { kind: "ceiling", waitedMs: 300 } });
    expect(String(refused)).toContain("Could not acquire lock /state/session.cleanup: it kept changing hands");
  });

  it("the sync driver judges the same way", () => {
    const stalled = refusal(() => waitForLockSync(LOCK_FILE, scripted(held("stuck")), POLICY, scriptedLockClock()));
    expect(stalled).toMatchObject({ lock: LOCK_FILE, contention: { kind: "stalled", holder: "stuck" } });
    const ceiling = refusal(() => waitForLockSync(LOCK_FILE, handingOff(), POLICY, scriptedLockClock()));
    expect(ceiling).toMatchObject({ contention: { kind: "ceiling" } });
  });

  it("a failing attempt is no contention: its error passes through unchanged", async () => {
    const damage = new Error("EIO reading the lock");
    const failing = (): LockAttempt<never> => { throw damage; };
    await expect(waitForLock(ANCHORED, failing, POLICY, scriptedLockClock())).rejects.toBe(damage);
    expect(refusal(() => waitForLockSync(ANCHORED, failing, POLICY, scriptedLockClock()))).toBe(damage);
  });
});
