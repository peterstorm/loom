/**
 * The Request Attempt Claim's policy (loom#258): one issued request attempt is
 * spawned once and answered by one child. A first spawn is admitted, the same
 * child seen again is a re-observation, and any other spawn of a live,
 * captured or terminally rejected attempt is refused, naming the state it
 * met. A withdrawn attempt admits a re-spawn, which supersedes the child that
 * withdrew: from then on only the new holder's result answers the attempt.
 */
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import {
  decideClaimWithdrawal,
  decideSpawnAttempt,
  describeDuplicateSpawn,
  describeSupersededChild,
  judgeAttemptChild,
  observedSpawn,
  parseAttemptSpawn,
  PARENT_HARNESS,
  PROSPECTIVE_SPAWN,
  recordedChild,
  sameSpawn,
  type AttemptSpawn,
  type RequestAttemptState,
  type SpawnObservation,
} from "../../src/core/request-attempt";
import type { RequestId } from "../../src/core/orchestration-contract";

const request = { requestId: "wave-request:91ed0068:1" as RequestId, attempt: 1 as const };

const child = (harness: "pi" | "claude" | "agy", nativeId: string): AttemptSpawn => {
  const parsed = parseAttemptSpawn(harness, nativeId);
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.value;
};

/** Children minted through the one parser production uses. */
const spawnArb: fc.Arbitrary<AttemptSpawn> = fc.tuple(
  fc.constantFrom("pi" as const, "claude" as const, "agy" as const),
  fc.stringMatching(/^[a-z0-9-]{1,12}$/),
).map(([harness, nativeId]) => child(harness, nativeId));

/** Every state an attempt can be in, with any (or no) recorded child. */
const stateArb: fc.Arbitrary<RequestAttemptState> = fc.oneof(
  fc.constant({ kind: "unspawned" as const }),
  spawnArb.map((spawn) => ({ kind: "live" as const, spawn })),
  spawnArb.map((spawn) => ({ kind: "withdrawn" as const, spawn })),
  fc.option(spawnArb, { nil: null }).map((spawn) => ({ kind: "captured" as const, spawn })),
  fc.tuple(fc.option(spawnArb, { nil: null }), fc.string({ minLength: 1, maxLength: 20 }))
    .map(([spawn, diagnostic]) => ({ kind: "rejected" as const, spawn, diagnostic })),
);

const observationArb: fc.Arbitrary<SpawnObservation> = fc.oneof(
  fc.constant(PROSPECTIVE_SPAWN),
  spawnArb.map(observedSpawn),
);

const takesSpawns = (state: RequestAttemptState): boolean => state.kind === "unspawned" || state.kind === "withdrawn";

describe("parseAttemptSpawn: the one way a child is minted", () => {
  it("accepts any supported child spelling with a non-empty id, and nothing else", () => {
    expect(parseAttemptSpawn("pi", "roster-1")).toEqual({ ok: true, value: { harness: "pi", nativeId: "roster-1" } });
    expect(parseAttemptSpawn("claude", "agent-1")).toEqual({ ok: true, value: { harness: "claude", nativeId: "agent-1" } });
    expect(parseAttemptSpawn("agy", "child-1")).toEqual({ ok: true, value: { harness: "agy", nativeId: "child-1" } });
    expect(parseAttemptSpawn("claude", "")).toEqual({ ok: false, error: "attempt child native id must be a non-empty string" });
    expect(parseAttemptSpawn("claude-code", "agent-1"))
      .toEqual({ ok: false, error: 'attempt child harness "claude-code" is not one of pi, claude, or agy' });
    expect(parseAttemptSpawn("pi", 7)).toMatchObject({ ok: false });
    expect(parseAttemptSpawn("toString", "agent-1")).toMatchObject({ ok: false });
  });

  it("maps every child spelling to its parent harness, totally", () => {
    expect(PARENT_HARNESS).toEqual({ pi: "pi", claude: "claude-code", agy: "agy" });
  });
});

describe("decideSpawnAttempt", () => {
  it("admits a spawn of an unspawned or withdrawn attempt, observed or prospective", () => {
    fc.assert(fc.property(stateArb, observationArb, (state, observation) => {
      fc.pre(takesSpawns(state));
      expect(decideSpawnAttempt(request, state, observation)).toEqual({ kind: "admit" });
    }));
  });

  it("refuses every second spawn of a live, captured or rejected attempt that is not its own child", () => {
    fc.assert(fc.property(stateArb, observationArb, (state, observation) => {
      fc.pre(!takesSpawns(state));
      const holder = recordedChild(state);
      fc.pre(observation.kind === "prospective" || holder === null || !sameSpawn(holder, observation.spawn));
      const decision = decideSpawnAttempt(request, state, observation);
      expect(decision.kind).toBe("refused");
      if (decision.kind !== "refused") return;
      // The refusal is exactly the state the spawn met, in its own words.
      expect(decision.duplicate).toEqual(state);
      expect(decision.message).toBe(describeDuplicateSpawn(request, decision.duplicate));
    }));
  });

  it("is idempotent: the child a live or settled attempt records, seen again, is a re-observation", () => {
    fc.assert(fc.property(stateArb, (state) => {
      fc.pre(!takesSpawns(state));
      const holder = recordedChild(state);
      fc.pre(holder !== null);
      expect(decideSpawnAttempt(request, state, observedSpawn(holder))).toEqual({ kind: "re-observed" });
    }));
  });

  it("a prospective spawn is never a re-observation: no child exists for it to be", () => {
    fc.assert(fc.property(stateArb, (state) => {
      expect(decideSpawnAttempt(request, state, PROSPECTIVE_SPAWN).kind).not.toBe("re-observed");
    }));
  });
});

describe("judgeAttemptChild", () => {
  it("lets the recorded child answer, in every state that records one", () => {
    fc.assert(fc.property(stateArb, (state) => {
      const holder = recordedChild(state);
      fc.pre(holder !== null);
      expect(judgeAttemptChild(state, holder)).toEqual({ kind: "holder" });
    }));
  });

  it("lets any correlated child answer an attempt that records none: its correlator predates claims", () => {
    fc.assert(fc.property(stateArb, spawnArb, (state, spawn) => {
      fc.pre(recordedChild(state) === null);
      expect(judgeAttemptChild(state, spawn)).toEqual({ kind: "pre-claim" });
    }));
  });

  it("refuses every other child as superseded, naming the attempt's state and holder", () => {
    fc.assert(fc.property(stateArb, spawnArb, (state, spawn) => {
      const holder = recordedChild(state);
      fc.pre(holder !== null && !sameSpawn(holder, spawn));
      expect(judgeAttemptChild(state, spawn)).toEqual({ kind: "superseded", state, holder });
    }));
  });

  it("describes a superseded child with both children and the attempt's state", () => {
    const stale = child("claude", "agent-44");
    const fresh = child("claude", "agent-45");
    const standing = judgeAttemptChild({ kind: "live", spawn: fresh }, stale);
    if (standing.kind !== "superseded") throw new Error("expected a superseded child");
    expect(describeSupersededChild(request, stale, standing)).toBe(
      "Claude Code child agent-44 no longer answers issued request wave-request:91ed0068:1 attempt 1: " +
      "the attempt is live under Claude Code child agent-45, which claimed it after this child withdrew; " +
      "a superseded child's result is never captured");
  });
});

describe("decideClaimWithdrawal", () => {
  it("withdraws only the live holder's own claim", () => {
    fc.assert(fc.property(spawnArb, spawnArb, (holder, other) => {
      expect(decideClaimWithdrawal({ kind: "live", spawn: holder }, holder)).toEqual({ kind: "withdraw" });
      fc.pre(!sameSpawn(holder, other));
      expect(decideClaimWithdrawal({ kind: "live", spawn: holder }, other)).toEqual({ kind: "held-by-other", holder });
    }));
  });

  it("has nothing to withdraw from an attempt that already admits a spawn, and leaves a settled one alone", () => {
    fc.assert(fc.property(stateArb, spawnArb, (state, spawn) => {
      fc.pre(state.kind !== "live");
      expect(decideClaimWithdrawal(state, spawn)).toEqual({ kind: takesSpawns(state) ? "already-open" : "settled" });
    }));
  });
});

/**
 * Model-based: replay any sequence of spawns, withdrawals, captures and
 * rejections on one attempt the way the run directory applies them — a claim
 * lands only on `admit`, a withdrawal only on `withdraw`, and a result settles
 * the attempt only from a child `judgeAttemptChild` does not call superseded.
 * However the events interleave, a live attempt refuses every other child, and
 * the attempt is settled only by the child that claimed it last.
 */
describe("the attempt lifecycle", () => {
  const event = fc.oneof(
    spawnArb.map((spawn) => ({ kind: "spawn" as const, spawn })),
    spawnArb.map((spawn) => ({ kind: "withdraw" as const, spawn })),
    spawnArb.map((spawn) => ({ kind: "capture" as const, spawn })),
    spawnArb.map((spawn) => ({ kind: "reject" as const, spawn })),
  );

  it("never lets a superseded child answer the attempt", () => {
    fc.assert(fc.property(fc.array(event, { maxLength: 40 }), (events) => {
      let state: RequestAttemptState = { kind: "unspawned" };
      let lastClaimed: AttemptSpawn | null = null;
      for (const next of events) {
        if (next.kind === "spawn") {
          const before = state;
          const decision = decideSpawnAttempt(request, state, observedSpawn(next.spawn));
          if (decision.kind === "admit") {
            state = { kind: "live", spawn: next.spawn };
            lastClaimed = next.spawn;
          }
          if (before.kind === "live" && !sameSpawn(before.spawn, next.spawn)) expect(decision.kind).toBe("refused");
        } else if (next.kind === "withdraw") {
          if (decideClaimWithdrawal(state, next.spawn).kind === "withdraw") state = { kind: "withdrawn", spawn: next.spawn };
        } else if (state.kind !== "unspawned" && state.kind !== "captured" && state.kind !== "rejected") {
          // Only a correlated child captures, and every correlator since claims took one.
          if (judgeAttemptChild(state, next.spawn).kind === "superseded") continue;
          expect(next.spawn).toEqual(lastClaimed);
          state = next.kind === "capture"
            ? { kind: "captured", spawn: next.spawn }
            : { kind: "rejected", spawn: next.spawn, diagnostic: "refused" };
        }
      }
    }));
  });
});

describe("describeDuplicateSpawn", () => {
  it("names the request, the state it met and the child that holds it", () => {
    expect(describeDuplicateSpawn(request, { kind: "live", spawn: child("claude", "agent-44") }))
      .toBe("duplicate spawn refused: issued request wave-request:91ed0068:1 attempt 1 already has a live attempt " +
        "(Claude Code child agent-44); wait for that child to finish — a request is spawned once");
    expect(describeDuplicateSpawn(request, { kind: "captured", spawn: null }))
      .toContain("is already captured (no recorded child)");
    expect(describeDuplicateSpawn(request, { kind: "rejected", spawn: child("pi", "p-1"), diagnostic: "no payload" }))
      .toContain("is terminally rejected (Pi child p-1: no payload); resume issues attempt 2 as a new request id");
    expect(describeDuplicateSpawn({ ...request, attempt: 2 }, { kind: "rejected", spawn: null, diagnostic: "no payload" }))
      .toContain("attempt 2 is terminal; no further issuance is permitted in this slot. `orchestration restart` gives an exhausted review slot a fresh one");
  });
});
