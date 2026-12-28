/** A slot's decision and a run's progress, for any program that gives each slot one child and one retry. */
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { decideSlot, foldSlotsProgress, slotRequestIds, type AttemptEvidence, type SlotDecision } from "../../src/core/two-attempt-slots";
import { failure, success } from "../../src/core/orchestration-contract/identity";

/** A program that admits any answer but one that starts with "bad". */
const admit = (text: string) => text.startsWith("bad") ? failure(`refused ${text}`) : success(text);
const decide = (first: AttemptEvidence, retry: AttemptEvidence) => decideSlot("slot s", admit, first, retry);

const captured = (text: string): AttemptEvidence => ({ kind: "captured", text, digest: `digest of ${text}` });
const refusedEvidence = fc.oneof(
  fc.string().map((text) => captured(`bad ${text}`)),
  fc.string().map((diagnostic): AttemptEvidence => ({ kind: "capture-rejected", diagnostic })),
);
const goodEvidence = fc.string().map((text) => captured(`good ${text}`));
const absent: AttemptEvidence = { kind: "absent" };
const anyEvidence = fc.oneof(refusedEvidence, goodEvidence, fc.constant(absent));

describe("decideSlot", () => {
  it("awaits attempt 1 while it is absent, whatever the retry holds", () => {
    fc.assert(fc.property(anyEvidence, (retry) => {
      expect(decide(absent, retry)).toEqual({ kind: "awaiting", attempt: 1, diagnostic: null });
    }));
  });

  it("admits a good attempt 1 without looking at the retry", () => {
    fc.assert(fc.property(goodEvidence, anyEvidence, (first, retry) => {
      expect(decide(first, retry)).toMatchObject({ kind: "admitted", attempt: 1 });
      expect(decide(first, retry)).toEqual(decide(first, absent));
    }));
  });

  it("gives a refused attempt 1 one retry that is told why, and blocks when that is refused too", () => {
    fc.assert(fc.property(refusedEvidence, refusedEvidence, goodEvidence, (first, badRetry, goodRetry) => {
      const owed = decide(first, absent);
      expect(owed).toMatchObject({ kind: "awaiting", attempt: 2 });
      expect(owed.kind === "awaiting" ? owed.diagnostic : null).toContain(first.kind === "captured" ? "refused bad" : "capture rejected: ");
      expect(decide(first, goodRetry)).toMatchObject({ kind: "admitted", attempt: 2 });
      expect(decide(first, badRetry)).toMatchObject({ kind: "blocked", message: expect.stringContaining("slot s exhausted its retry: ") });
    }));
  });

  it("returns the answer with the digest of the bytes it was read from", () => {
    expect(decide(captured("bad"), captured("good"))).toEqual({ kind: "admitted", attempt: 2, answer: "good", digest: "digest of good" });
  });
});

const decision: fc.Arbitrary<SlotDecision<string>> = fc.tuple(anyEvidence, anyEvidence).map(([first, retry]) => decide(first, retry));

describe("foldSlotsProgress", () => {
  it("is complete only when every slot is admitted, and blocked whenever one is", () => {
    fc.assert(fc.property(fc.array(decision, { minLength: 1 }), (decisions) => {
      const progress = foldSlotsProgress(decisions.map((each, slot) => ({ slot, decision: each })));
      const kinds = decisions.map(({ kind }) => kind);
      expect(progress.kind === "blocked").toBe(kinds.includes("blocked"));
      expect(progress.kind === "complete").toBe(kinds.every((kind) => kind === "admitted"));
    }));
  });

  it("names exactly the slots still owed, and the admitted ones in roster order", () => {
    fc.assert(fc.property(fc.array(decision.filter(({ kind }) => kind !== "blocked"), { minLength: 1 }), (decisions) => {
      const progress = foldSlotsProgress(decisions.map((each, slot) => ({ slot, decision: each })));
      const slotsOf = (kind: string) => decisions.flatMap((each, slot) => each.kind === kind ? [slot] : []);
      if (progress.kind === "awaiting") expect(progress.slots.map(({ slot }) => slot)).toEqual(slotsOf("awaiting"));
      if (progress.kind === "complete") expect(progress.admitted.map(({ slot }) => slot)).toEqual(slotsOf("admitted"));
    }));
  });
});

it("gives a slot's two attempts distinct request ids", () => {
  fc.assert(fc.property(fc.string(), (slotId) => { expect(new Set(slotRequestIds(slotId)).size).toBe(2); }));
});
