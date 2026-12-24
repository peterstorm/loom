/**
 * The lock wait policy (loom#399, ADR-0155): a contender keeps waiting while
 * the lock changes hands, and gives up only when one holder stalls or the wait
 * reaches its ceiling. Driven here as the shell drives it: one observation per
 * failed attempt, at increasing clock readings.
 */

import { describe, expect, it } from "vitest";
import fc from "fast-check";
import {
  beginLockWait,
  describeLockContention,
  LOCK_WAIT_POLICY,
  PREPARATION_LOCK_WAIT,
  lockPollDelay,
  lockWaitPolicy,
  parseLockWaitPolicy,
  stepLockWait,
  type LockContention,
  type LockHolder,
  type LockWait,
  type LockWaitPolicy,
} from "../../src/core/lock-wait";

/** Valid policies only, admitted by the same parser production literals go through. */
const policies: fc.Arbitrary<LockWaitPolicy> = fc
  .record({
    stallMs: fc.integer({ min: 1, max: 20_000 }),
    ceilingBeyondStallMs: fc.integer({ min: 0, max: 40_000 }),
    minPollMs: fc.integer({ min: 0, max: 200 }),
    pollSpanMs: fc.integer({ min: 0, max: 200 }),
  })
  .map(({ stallMs, ceilingBeyondStallMs, minPollMs, pollSpanMs }) =>
    lockWaitPolicy({ stallMs, ceilingMs: stallMs + ceilingBeyondStallMs, minPollMs, maxPollMs: minPollMs + pollSpanMs }));

const holders: fc.Arbitrary<LockHolder> = fc.option(fc.constantFrom("101:1:a", "102:1:b", "103:1:c"), { nil: null });

type Run = Readonly<{ steps: number; finalWait: LockWait; contention: LockContention | null }>;

/** Drive one wait over `attempts` ([gap since the last attempt, holder observed]), stopping at the first give-up. */
function drive(policy: LockWaitPolicy, attempts: readonly (readonly [number, LockHolder])[], jitter = 0.5): Run {
  let wait = beginLockWait(0);
  let now = 0;
  let steps = 0;
  for (const [gap, holder] of attempts) {
    now += gap;
    steps += 1;
    const step = stepLockWait(policy, wait, holder, now, jitter);
    if (step.kind === "give-up") return { steps, finalWait: wait, contention: step.contention };
    wait = step.wait;
  }
  return { steps, finalWait: wait, contention: null };
}

describe("parseLockWaitPolicy", () => {
  it("admits the production policy", () => {
    expect(parseLockWaitPolicy({ stallMs: 10_000, ceilingMs: 30_000, minPollMs: 10, maxPollMs: 60 })).toEqual({ ok: true, value: LOCK_WAIT_POLICY });
  });

  it("refuses a fractional, negative or unsafe duration, naming the field", () => {
    expect(parseLockWaitPolicy({ stallMs: 1.5, ceilingMs: 10, minPollMs: 0, maxPollMs: 0 }))
      .toEqual({ ok: false, error: { kind: "not-whole-ms", field: "stallMs", value: 1.5 } });
    expect(parseLockWaitPolicy({ stallMs: 1, ceilingMs: 10, minPollMs: -1, maxPollMs: 0 }))
      .toEqual({ ok: false, error: { kind: "not-whole-ms", field: "minPollMs", value: -1 } });
    expect(parseLockWaitPolicy({ stallMs: 1, ceilingMs: Number.POSITIVE_INFINITY, minPollMs: 0, maxPollMs: 0 }))
      .toMatchObject({ ok: false, error: { kind: "not-whole-ms", field: "ceilingMs" } });
  });

  it("refuses a zero stall, a stall past the ceiling and an inverted poll window", () => {
    expect(parseLockWaitPolicy({ stallMs: 0, ceilingMs: 10, minPollMs: 0, maxPollMs: 0 }))
      .toEqual({ ok: false, error: { kind: "stall-not-positive" } });
    expect(parseLockWaitPolicy({ stallMs: 11, ceilingMs: 10, minPollMs: 0, maxPollMs: 0 }))
      .toEqual({ ok: false, error: { kind: "stall-exceeds-ceiling", stallMs: 11, ceilingMs: 10 } });
    expect(parseLockWaitPolicy({ stallMs: 1, ceilingMs: 10, minPollMs: 5, maxPollMs: 4 }))
      .toEqual({ ok: false, error: { kind: "poll-window-inverted", minPollMs: 5, maxPollMs: 4 } });
  });

  it("round trips every admitted policy's fields", () => {
    fc.assert(fc.property(policies, (policy) => {
      expect(parseLockWaitPolicy({ ...policy })).toEqual({ ok: true, value: policy });
    }));
  });

  it("a source literal the parser refuses throws at construction", () => {
    expect(() => lockWaitPolicy({ stallMs: 11, ceilingMs: 10, minPollMs: 0, maxPollMs: 0 })).toThrow("stall-exceeds-ceiling");
  });
});

describe("lockPollDelay", () => {
  it("is a whole number of ms inside the policy's poll window for any draw, finite or not", () => {
    fc.assert(fc.property(policies, fc.double(), (policy, jitter) => {
      const delay = lockPollDelay(policy, jitter);
      expect(Number.isInteger(delay)).toBe(true);
      expect(delay).toBeGreaterThanOrEqual(policy.minPollMs);
      expect(delay).toBeLessThanOrEqual(policy.maxPollMs);
    }));
  });

  it("reaches both ends of the window, so contenders spread across it", () => {
    expect(lockPollDelay(LOCK_WAIT_POLICY, 0)).toBe(LOCK_WAIT_POLICY.minPollMs);
    expect(lockPollDelay(LOCK_WAIT_POLICY, 0.999_999)).toBe(LOCK_WAIT_POLICY.maxPollMs);
  });
});

describe("stepLockWait", () => {
  it("never gives up while the lock changes hands at every attempt, short of the ceiling", () => {
    fc.assert(fc.property(policies, fc.array(fc.integer({ min: 0, max: 5_000 }), { minLength: 1, maxLength: 60 }), (policy, gaps) => {
      // Each attempt sees a holder the previous one did not, within the stall window.
      const attempts = gaps.map((gap, index) => [Math.min(gap, policy.stallMs - 1), `${index}:hand-off`] as const);
      const run = drive(policy, attempts);
      const reachedCeilingAt = attempts.reduce((now, [gap]) => now + gap, 0) >= policy.ceilingMs;
      if (run.contention === null) expect(reachedCeilingAt).toBe(false);
      else expect(run.contention.kind).toBe("ceiling");
    }));
  });

  it("gives up as stalled at the first attempt a single holder has kept the lock for stallMs, never before", () => {
    fc.assert(fc.property(fc.integer({ min: 1, max: 5_000 }), fc.array(fc.integer({ min: 1, max: 400 }), { minLength: 1, maxLength: 100 }), (stallMs, gaps) => {
      const policy = lockWaitPolicy({ stallMs, ceilingMs: Number.MAX_SAFE_INTEGER, minPollMs: 1, maxPollMs: 1 });
      const run = drive(policy, gaps.map((gap) => [gap, "stuck"] as const));
      // The holder is first seen at the first attempt; it stalls from there.
      const firstSeen = gaps[0] ?? 0;
      let now = 0;
      const expectedStep = gaps.findIndex((gap) => (now += gap) - firstSeen >= stallMs);
      if (expectedStep === -1) {
        expect(run.contention).toBeNull();
      } else {
        expect(run.steps).toBe(expectedStep + 1);
        expect(run.contention).toMatchObject({ kind: "stalled", holder: "stuck" });
        expect(run.contention?.kind === "stalled" && run.contention.stalledMs).toBeGreaterThanOrEqual(stallMs);
      }
    }));
  });

  it("keeps its start, never moves progress backwards, and never past the latest attempt", () => {
    fc.assert(fc.property(policies, fc.array(fc.tuple(fc.integer({ min: 0, max: 3_000 }), holders), { maxLength: 80 }), (policy, attempts) => {
      let wait = beginLockWait(0);
      let now = 0;
      for (const [gap, holder] of attempts) {
        now += gap;
        const step = stepLockWait(policy, wait, holder, now, 0.25);
        if (step.kind === "give-up") return;
        expect(step.wait.startedAtMs).toBe(0);
        expect(step.wait.progressAtMs).toBeGreaterThanOrEqual(wait.progressAtMs);
        expect(step.wait.progressAtMs).toBeLessThanOrEqual(now);
        expect(step.wait.holder).toBe(holder);
        wait = step.wait;
      }
    }));
  });

  it("never retries at or past the ceiling, however the lock moved before", () => {
    fc.assert(fc.property(
      policies,
      fc.array(fc.tuple(fc.integer({ min: 0, max: 3_000 }), holders), { maxLength: 40 }),
      holders,
      fc.integer({ min: 0, max: 10_000 }),
      (policy, before, holder, beyond) => {
        const run = drive(policy, before);
        if (run.contention !== null) return;
        expect(stepLockWait(policy, run.finalWait, holder, policy.ceilingMs + beyond, 0.5).kind).toBe("give-up");
      },
    ));
  });

  it("names a ceiling only for a lock still changing hands: a stalled holder is reported as stalled", () => {
    fc.assert(fc.property(policies, fc.integer({ min: 0, max: 10_000 }), (policy, beyond) => {
      const at = policy.ceilingMs + beyond;
      // Unchanged since the wait began (null, as the start state records), so it stalled first.
      expect(stepLockWait(policy, beginLockWait(0), null, at, 0.5))
        .toMatchObject({ kind: "give-up", contention: { kind: "stalled", holder: null } });
      // A hand-off at this very attempt: the lock is moving, so the wait reached its ceiling.
      expect(stepLockWait(policy, beginLockWait(0), "fresh", at, 0.5))
        .toMatchObject({ kind: "give-up", contention: { kind: "ceiling", holder: "fresh" } });
    }));
  });

  it("counts a lock seen free after a holder as a hand-off", () => {
    const held = stepLockWait(LOCK_WAIT_POLICY, beginLockWait(0), "101:1:a", 9_000, 0);
    if (held.kind !== "retry") throw new Error("expected a retry");
    expect(stepLockWait(LOCK_WAIT_POLICY, held.wait, null, 18_000, 0)).toMatchObject({ kind: "retry", wait: { progressAtMs: 18_000 } });
  });
});

describe("describeLockContention", () => {
  it("names the stalled holder and both durations", () => {
    expect(describeLockContention({ kind: "stalled", holder: "4242:1:x", stalledMs: 10_000, waitedMs: 12_500 }))
      .toBe('holder "4242:1:x" kept it for 10.0s without handing it on (waited 12.5s)');
  });

  it("says a ceiling was reached while the lock kept moving", () => {
    expect(describeLockContention({ kind: "ceiling", holder: null, waitedMs: 30_000 }))
      .toBe("it kept changing hands but stayed contended for the whole 30.0s wait ceiling (last no readable holder)");
  });
});

describe("the wait for another hook to prepare an attempt's worktree", () => {
  it("outlasts a holder that would exhaust the ordinary stall, and ends inside a hook's 60 seconds", () => {
    const after = (policy: LockWaitPolicy, waitedMs: number) => {
      const first = stepLockWait(policy, beginLockWait(0), "101:1:a", 0, 0);
      if (first.kind !== "retry") throw new Error("expected a retry");
      return stepLockWait(policy, first.wait, "101:1:a", waitedMs, 0).kind;
    };
    expect([after(LOCK_WAIT_POLICY, 20_000), after(PREPARATION_LOCK_WAIT, 20_000), after(PREPARATION_LOCK_WAIT, 55_000)]).toEqual(["give-up", "retry", "give-up"]);
  });
});
