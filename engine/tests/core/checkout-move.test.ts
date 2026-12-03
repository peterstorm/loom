import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { engineRevisionOf } from "../../src/core/engine-revision-pin";
import {
  admissionRevisionOf,
  checkoutMoveBetween,
  judgeChildDispatch,
  openBatchDispatch,
  renderCheckoutMove,
  type BatchDispatchRefusal,
  type CheckoutMove,
  type CheckoutObservation,
  type RefusedSlots,
} from "../../src/core/checkout-move";
import type { PiSubagentLaunchSlot } from "../../src/core/pi-launch-slot";
import type { EngineRevision } from "../../src/types";

const REV_A = engineRevisionOf(`sha256:${"a".repeat(64)}`);
const REV_B = engineRevisionOf(`sha256:${"b".repeat(64)}`);
const ADOPT = "bun /loom/engine/src/cli.ts helper orchestration adopt-engine-revision --reason \"<why this engine>\"";
const SLOT_0: PiSubagentLaunchSlot = { kind: "parallel", index: 0 };
const SLOT_1: PiSubagentLaunchSlot = { kind: "parallel", index: 1 };

const revisionArb: fc.Arbitrary<EngineRevision> = fc
  .stringMatching(/^[0-9a-f]{64}$/u)
  .map((hex) => engineRevisionOf(`sha256:${hex}`));

const slotArb: fc.Arbitrary<PiSubagentLaunchSlot> = fc.oneof(
  fc.constant<PiSubagentLaunchSlot>({ kind: "single", index: 0 }),
  fc.nat({ max: 15 }).map((index): PiSubagentLaunchSlot => ({ kind: "parallel", index })),
  fc.nat({ max: 15 }).map((index): PiSubagentLaunchSlot => ({ kind: "chain", index })),
);

/** A move built through its constructor, as production builds one. */
const movedArb: fc.Arbitrary<CheckoutMove> = fc.tuple(revisionArb, revisionArb)
  .filter(([admittedAt, now]) => admittedAt !== now)
  .map(([admittedAt, now]) => moved(admittedAt, now));

const moveArb: fc.Arbitrary<CheckoutMove> = fc.oneof(
  movedArb,
  fc.tuple(revisionArb, fc.string({ minLength: 1 }))
    .map(([admittedAt, cause]): CheckoutMove => ({ kind: "checkout-unreadable", admittedAt, cause })),
);

const observed = (revision: EngineRevision): CheckoutObservation => ({ kind: "observed", revision });
const refusedBatch = (move: CheckoutMove, slots: RefusedSlots): BatchDispatchRefusal => ({ kind: "refused", move, slots });

function moved(admittedAt: EngineRevision, now: EngineRevision): CheckoutMove {
  const move = checkoutMoveBetween(admittedAt, now);
  if (move === null) throw new Error("the revisions are equal");
  return move;
}

describe("checkoutMoveBetween (the one constructor of checkout-moved)", () => {
  it("mints a move exactly when the revisions differ, naming both, never the same revision twice", () => {
    fc.assert(fc.property(revisionArb, revisionArb, (admittedAt, now) => {
      const move = checkoutMoveBetween(admittedAt, now);
      if (admittedAt === now) {
        expect(move).toBeNull();
      } else {
        expect(move).toEqual({ kind: "checkout-moved", admittedAt, now });
        expect(move?.admittedAt).not.toBe(move?.now);
      }
    }));
  });

  it("mints no move from a revision to itself", () => {
    expect(checkoutMoveBetween(REV_A, REV_A)).toBeNull();
  });
});

describe("judgeChildDispatch (loom#226: one run, one revision)", () => {
  it("admits a child exactly when the checkout still hashes to the batch's admission revision", () => {
    fc.assert(fc.property(revisionArb, revisionArb, slotArb, (admittedAt, running, slot) => {
      const verdict = judgeChildDispatch(openBatchDispatch(admittedAt), slot, () => observed(running));
      if (admittedAt === running) {
        expect(verdict).toEqual({ kind: "admitted" });
      } else {
        expect(verdict).toEqual({
          kind: "refused",
          refusal: { kind: "refused", move: { kind: "checkout-moved", admittedAt, now: running }, slots: [slot] },
        });
      }
    }));
  });

  it.each([
    ["equal revisions", REV_A, REV_A, { kind: "admitted" }],
    ["the checkout moved", REV_A, REV_B, {
      kind: "refused",
      refusal: { kind: "refused", move: { kind: "checkout-moved", admittedAt: REV_A, now: REV_B }, slots: [SLOT_0] },
    }],
    ["the checkout moved back the other way", REV_B, REV_A, {
      kind: "refused",
      refusal: { kind: "refused", move: { kind: "checkout-moved", admittedAt: REV_B, now: REV_A }, slots: [SLOT_0] },
    }],
  ] as const)("table: %s", (_label, admittedAt, running, expected) => {
    expect(judgeChildDispatch(openBatchDispatch(admittedAt), SLOT_0, () => observed(running))).toEqual(expected);
  });

  it("refuses, fail closed, when the checkout cannot be hashed", () => {
    expect(judgeChildDispatch(openBatchDispatch(REV_A), SLOT_0, () => ({ kind: "unreadable", cause: "ENOENT: engine/src/cli.ts" })))
      .toEqual({
        kind: "refused",
        refusal: {
          kind: "refused",
          move: { kind: "checkout-unreadable", admittedAt: REV_A, cause: "ENOENT: engine/src/cli.ts" },
          slots: [SLOT_0],
        },
      });
  });

  it("keeps a refused batch's one cause for every remaining child, without observing the checkout again", () => {
    fc.assert(fc.property(moveArb, slotArb, slotArb, revisionArb, (move, first, next, running) => {
      let observations = 0;
      const verdict = judgeChildDispatch(refusedBatch(move, [first]), next, () => {
        observations += 1;
        return observed(running);
      });
      expect(observations).toBe(0);
      expect(verdict.kind).toBe("refused");
      if (verdict.kind !== "refused") return;
      expect(verdict.refusal.move).toBe(move);
      // Each refused slot is recorded once, in refusal order, and the set is never empty.
      const sameSlot = first.kind === next.kind && first.index === next.index;
      expect(verdict.refusal.slots).toEqual(sameSlot ? [first] : [first, next]);
    }));
  });

  it("records a replayed refused slot once", () => {
    const batch = refusedBatch(moved(REV_A, REV_B), [SLOT_0, SLOT_1]);
    expect(judgeChildDispatch(batch, SLOT_1, () => observed(REV_A))).toEqual({ kind: "refused", refusal: batch });
  });
});

describe("admissionRevisionOf (one copy of the Admission Revision)", () => {
  it("reads an open batch's own revision, and a refused batch's from its move", () => {
    fc.assert(fc.property(moveArb, slotArb, (move, slot) => {
      expect(admissionRevisionOf(openBatchDispatch(move.admittedAt))).toBe(move.admittedAt);
      expect(admissionRevisionOf(refusedBatch(move, [slot]))).toBe(move.admittedAt);
    }));
  });

  it("is unchanged by a refusal: a batch refuses under the revision it was admitted at", () => {
    fc.assert(fc.property(revisionArb, revisionArb, slotArb, (admittedAt, running, slot) => {
      const verdict = judgeChildDispatch(openBatchDispatch(admittedAt), slot, () => observed(running));
      if (verdict.kind === "refused") expect(admissionRevisionOf(verdict.refusal)).toBe(admittedAt);
    }));
  });
});

describe("renderCheckoutMove", () => {
  it("names the one cause with both revisions and the /reload + adopt recovery", () => {
    const text = renderCheckoutMove(moved(REV_A, REV_B), ADOPT);
    expect(text.startsWith(`checkout moved: admitted at ${REV_A}, now ${REV_B} — /reload and resume`)).toBe(true);
    expect(text).toContain(ADOPT);
    expect(text).toContain("left retriable");
  });

  it("names an unreadable checkout with its cause", () => {
    const text = renderCheckoutMove({ kind: "checkout-unreadable", admittedAt: REV_A, cause: "EACCES" }, ADOPT);
    expect(text.startsWith(`checkout unreadable: admitted at ${REV_A}, the checkout could not be hashed (EACCES) — /reload and resume`)).toBe(true);
    expect(text).toContain(ADOPT);
  });
});
