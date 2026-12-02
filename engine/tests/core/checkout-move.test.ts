import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { engineRevisionOf } from "../../src/core/engine-revision-pin";
import {
  judgeChildDispatch,
  renderCheckoutMove,
  type CheckoutMove,
  type CheckoutObservation,
} from "../../src/core/checkout-move";
import type { EngineRevision } from "../../src/types";

const REV_A = engineRevisionOf(`sha256:${"a".repeat(64)}`);
const REV_B = engineRevisionOf(`sha256:${"b".repeat(64)}`);
const ADOPT = "bun /loom/engine/src/cli.ts helper orchestration adopt-engine-revision --reason \"<why this engine>\"";

const revisionArb: fc.Arbitrary<EngineRevision> = fc
  .stringMatching(/^[0-9a-f]{64}$/u)
  .map((hex) => engineRevisionOf(`sha256:${hex}`));

const observed = (revision: EngineRevision): CheckoutObservation => ({ kind: "observed", revision });
const fresh = (admittedAt: EngineRevision) => ({ admittedAt, refusal: null });

describe("judgeChildDispatch (loom#226: one run, one revision)", () => {
  it("admits a child exactly when the checkout still hashes to the batch's admission revision", () => {
    fc.assert(fc.property(revisionArb, revisionArb, (admittedAt, running) => {
      const verdict = judgeChildDispatch(fresh(admittedAt), () => observed(running));
      if (admittedAt === running) {
        expect(verdict).toEqual({ kind: "admitted", revision: admittedAt });
      } else {
        expect(verdict).toEqual({ kind: "refused", move: { kind: "checkout-moved", admittedAt, now: running } });
      }
    }));
  });

  it.each([
    ["equal revisions", REV_A, REV_A, { kind: "admitted", revision: REV_A }],
    ["the checkout moved", REV_A, REV_B, { kind: "refused", move: { kind: "checkout-moved", admittedAt: REV_A, now: REV_B } }],
    ["the checkout moved back the other way", REV_B, REV_A, { kind: "refused", move: { kind: "checkout-moved", admittedAt: REV_B, now: REV_A } }],
  ] as const)("table: %s", (_label, admittedAt, running, expected) => {
    expect(judgeChildDispatch(fresh(admittedAt), () => observed(running))).toEqual(expected);
  });

  it("refuses, fail closed, when the checkout cannot be hashed", () => {
    expect(judgeChildDispatch(fresh(REV_A), () => ({ kind: "unreadable", cause: "ENOENT: engine/src/cli.ts" })))
      .toEqual({ kind: "refused", move: { kind: "checkout-unreadable", admittedAt: REV_A, cause: "ENOENT: engine/src/cli.ts" } });
  });

  it("keeps a batch's first refusal for every remaining child, without observing the checkout again", () => {
    const moveArb: fc.Arbitrary<CheckoutMove> = fc.oneof(
      fc.tuple(revisionArb, revisionArb).filter(([a, b]) => a !== b)
        .map(([admittedAt, now]) => ({ kind: "checkout-moved" as const, admittedAt, now })),
      fc.tuple(revisionArb, fc.string({ minLength: 1 }))
        .map(([admittedAt, cause]) => ({ kind: "checkout-unreadable" as const, admittedAt, cause })),
    );
    fc.assert(fc.property(moveArb, revisionArb, (refusal, running) => {
      let observations = 0;
      const verdict = judgeChildDispatch({ admittedAt: refusal.admittedAt, refusal }, () => {
        observations += 1;
        return observed(running);
      });
      expect(verdict).toEqual({ kind: "refused", move: refusal });
      expect(observations).toBe(0);
    }));
  });
});

describe("renderCheckoutMove", () => {
  it("names the one cause with both revisions and the /reload + adopt recovery", () => {
    const text = renderCheckoutMove({ kind: "checkout-moved", admittedAt: REV_A, now: REV_B }, ADOPT);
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
