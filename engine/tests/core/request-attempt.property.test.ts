/**
 * The duplicate-spawn decision (loom#258): one issued request attempt is
 * spawned once. A first spawn is admitted, the same child seen again is a
 * re-observation, and any other spawn of a live, captured or terminally
 * rejected attempt is refused, naming the state it met.
 */
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import {
  decideSpawnAttempt,
  describeDuplicateSpawn,
  observedSpawn,
  PROSPECTIVE_SPAWN,
  sameSpawn,
  type AttemptSpawn,
  type RequestAttemptState,
  type SpawnObservation,
} from "../../src/core/request-attempt";
import type { RequestId } from "../../src/core/orchestration-contract";

const spawnArb: fc.Arbitrary<AttemptSpawn> = fc.record({
  harness: fc.constantFrom("pi" as const, "claude" as const),
  nativeId: fc.stringMatching(/^[a-z0-9-]{1,12}$/),
});

/** Every state an attempt can be in, with any (or no) recorded child. */
const stateArb: fc.Arbitrary<RequestAttemptState> = fc.oneof(
  fc.constant({ kind: "unspawned" as const }),
  spawnArb.map((spawn) => ({ kind: "live" as const, spawn })),
  fc.option(spawnArb, { nil: null }).map((spawn) => ({ kind: "captured" as const, spawn })),
  fc.tuple(fc.option(spawnArb, { nil: null }), fc.string({ minLength: 1, maxLength: 20 }))
    .map(([spawn, diagnostic]) => ({ kind: "rejected" as const, spawn, diagnostic })),
);

const observationArb: fc.Arbitrary<SpawnObservation> = fc.oneof(
  fc.constant(PROSPECTIVE_SPAWN),
  spawnArb.map(observedSpawn),
);

const holderOf = (state: RequestAttemptState): AttemptSpawn | null => state.kind === "unspawned" ? null : state.spawn;

describe("decideSpawnAttempt", () => {
  it("admits the first spawn of an unspawned attempt, observed or prospective", () => {
    fc.assert(fc.property(observationArb, (observation) => {
      expect(decideSpawnAttempt({ kind: "unspawned" }, observation)).toEqual({ kind: "admit" });
    }));
  });

  it("refuses every second spawn of a live, captured or rejected attempt that is not its own child", () => {
    fc.assert(fc.property(stateArb, observationArb, (state, observation) => {
      fc.pre(state.kind !== "unspawned");
      const holder = holderOf(state);
      fc.pre(observation.kind === "prospective" || holder === null || !sameSpawn(holder, observation.spawn));
      const decision = decideSpawnAttempt(state, observation);
      expect(decision.kind).toBe("refused");
      if (decision.kind !== "refused") return;
      // The refusal names exactly the state the spawn met.
      expect(decision.duplicate.kind).toBe(state.kind);
      expect(decision.duplicate.holder).toEqual(holder);
    }));
  });

  it("is idempotent: the child an attempt already records, seen again, is a re-observation", () => {
    fc.assert(fc.property(stateArb, (state) => {
      const holder = holderOf(state);
      fc.pre(holder !== null);
      expect(decideSpawnAttempt(state, observedSpawn(holder))).toEqual({ kind: "re-observed" });
    }));
  });

  it("a prospective spawn is never a re-observation: no child exists for it to be", () => {
    fc.assert(fc.property(stateArb, (state) => {
      expect(decideSpawnAttempt(state, PROSPECTIVE_SPAWN).kind).not.toBe("re-observed");
    }));
  });

  /**
   * Model-based: replay any sequence of spawns, captures and rejections on one
   * attempt the way the run directory applies them (a claim lands only on
   * `admit`). However the events interleave, at most one distinct child is ever
   * admitted, and every later sighting of that child is a re-observation.
   */
  it("admits at most one child over any sequence of spawns, captures and rejections", () => {
    const event = fc.oneof(
      spawnArb.map((spawn) => ({ kind: "spawn" as const, spawn })),
      fc.constant({ kind: "capture" as const }),
      fc.constant({ kind: "reject" as const }),
    );
    fc.assert(fc.property(fc.array(event, { maxLength: 30 }), (events) => {
      let state: RequestAttemptState = { kind: "unspawned" };
      const admitted: AttemptSpawn[] = [];
      for (const next of events) {
        if (next.kind === "capture" && state.kind !== "captured" && state.kind !== "rejected") {
          state = { kind: "captured", spawn: holderOf(state) };
        } else if (next.kind === "reject" && state.kind !== "captured" && state.kind !== "rejected") {
          state = { kind: "rejected", spawn: holderOf(state), diagnostic: "refused" };
        } else if (next.kind === "spawn") {
          const decision = decideSpawnAttempt(state, observedSpawn(next.spawn));
          if (decision.kind === "admit") {
            admitted.push(next.spawn);
            state = { kind: "live", spawn: next.spawn };
          }
          if (admitted.length > 0 && sameSpawn(admitted[0], next.spawn)) expect(decision.kind).not.toBe("refused");
        }
      }
      expect(admitted.length).toBeLessThanOrEqual(1);
    }));
  });
});

describe("describeDuplicateSpawn", () => {
  const request = { requestId: "wave-request:91ed0068:1" as RequestId, attempt: 1 as const };

  it("names the request, the state it met and the child that holds it", () => {
    expect(describeDuplicateSpawn(request, { kind: "live", holder: { harness: "claude", nativeId: "agent-44" } }))
      .toBe("duplicate spawn refused: issued request wave-request:91ed0068:1 attempt 1 already has a live attempt " +
        "(Claude Code child agent-44); wait for that child to finish — a request is spawned once");
    expect(describeDuplicateSpawn(request, { kind: "captured", holder: null }))
      .toContain("is already captured (no recorded child)");
    expect(describeDuplicateSpawn(request, { kind: "rejected", holder: { harness: "pi", nativeId: "p-1" }, diagnostic: "no payload" }))
      .toContain("is terminally rejected (Pi child p-1: no payload); resume issues attempt 2 as a new request id");
    expect(describeDuplicateSpawn({ ...request, attempt: 2 }, { kind: "rejected", holder: null, diagnostic: "no payload" }))
      .toContain("attempt 2 is terminal; no further issuance is permitted");
  });
});
