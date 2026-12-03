import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { engineRevisionOf } from "../../src/core/engine-revision-pin";
import { judgeChildDispatch, openBatchDispatch, type BatchDispatchRefusal } from "../../src/core/checkout-move";
import type { PiSubagentLaunchSlot } from "../../src/core/pi-launch-slot";
import { disposeBatchSlots } from "../../src/core/slot-disposition";

const ADMITTED = engineRevisionOf(`sha256:${"a".repeat(64)}`);
const MOVED = engineRevisionOf(`sha256:${"b".repeat(64)}`);
const ADOPT = "bun /loom/engine/src/cli.ts helper orchestration adopt-engine-revision --reason \"<why this engine>\"";

/** A refusal as the dispatch guard builds one: one child judged after another,
 *  on a moved checkout. */
const refusalOf = (slots: readonly PiSubagentLaunchSlot[]): BatchDispatchRefusal => {
  const [first, ...rest] = slots;
  if (first === undefined) throw new Error("a refusal refuses at least one slot");
  const opened = judgeChildDispatch(openBatchDispatch(ADMITTED), first, () => ({ kind: "observed", revision: MOVED }));
  if (opened.kind !== "refused") throw new Error("a moved checkout refuses");
  return rest.reduce((refusal, slot) => {
    const next = judgeChildDispatch(refusal, slot, () => ({ kind: "observed", revision: ADMITTED }));
    if (next.kind !== "refused") throw new Error("a refused batch stays refused");
    return next.refusal;
  }, opened.refusal);
};

const parallel = (index: number): PiSubagentLaunchSlot => ({ kind: "parallel", index });

const answeredArb = fc.array(fc.boolean(), { maxLength: 12 });
const refusedIndexesArb = fc.uniqueArray(fc.nat({ max: 15 }), { minLength: 1, maxLength: 8 });

describe("disposeBatchSlots: refused before launch means retriable (loom#226)", () => {
  it("settles a slot exactly when a result answers for it, when the guard refused nothing", () => {
    fc.assert(fc.property(answeredArb, (answered) => {
      const dispositions = disposeBatchSlots(answered, null, ADOPT);
      expect(dispositions.refusal).toBeNull();
      expect(dispositions.slots.map(({ kind }) => kind)).toEqual(answered.map((ok) => (ok ? "settle" : "missing")));
    }));
  });

  it("never settles or reconciles a refused slot, whatever came back at its index", () => {
    fc.assert(fc.property(answeredArb, refusedIndexesArb, (answered, refusedIndexes) => {
      const refused = new Set(refusedIndexes);
      const dispositions = disposeBatchSlots(answered, refusalOf(refusedIndexes.map(parallel)), ADOPT);
      // Every expected slot and every refused one has a disposition.
      expect(dispositions.slots.length).toBeGreaterThanOrEqual(answered.length);
      expect(dispositions.slots.length).toBeGreaterThan(Math.max(...refusedIndexes));
      dispositions.slots.forEach((disposition, index) => {
        if (refused.has(index)) {
          expect(disposition).toMatchObject({ kind: "refused-before-launch", slot: parallel(index) });
        } else {
          expect(disposition.kind).toBe(answered[index] === true ? "settle" : "missing");
        }
      });
    }));
  });

  it("derives the cause once: every refused slot and the batch summary carry the same text", () => {
    fc.assert(fc.property(answeredArb, refusedIndexesArb, (answered, refusedIndexes) => {
      const dispositions = disposeBatchSlots(answered, refusalOf(refusedIndexes.map(parallel)), ADOPT);
      const causes = new Set(dispositions.slots.flatMap((slot) => (slot.kind === "refused-before-launch" ? [slot.cause] : [])));
      expect([...causes]).toEqual([dispositions.refusal?.cause]);
      expect(dispositions.refusal).toMatchObject({
        refused: refusedIndexes.length,
        slotCount: dispositions.slots.length,
      });
      expect(dispositions.refusal?.refused).toBeLessThanOrEqual(dispositions.refusal?.slotCount ?? 0);
    }));
  });

  it("disposes the #226 chunk: the admitted spec-check child settles, its 7 refused siblings do not", () => {
    const answered = [true, false, false, false, false, false, false, false];
    const dispositions = disposeBatchSlots(answered, refusalOf([1, 2, 3, 4, 5, 6, 7].map(parallel)), ADOPT);
    expect(dispositions.slots.map(({ kind }) => kind)).toEqual([
      "settle",
      ...Array.from({ length: 7 }, () => "refused-before-launch"),
    ]);
    expect(dispositions.refusal).toMatchObject({ refused: 7, slotCount: 8 });
    expect(dispositions.refusal?.cause.startsWith(`checkout moved: admitted at ${ADMITTED}, now ${MOVED} — /reload and resume`))
      .toBe(true);
    expect(dispositions.refusal?.cause).toContain(ADOPT);
  });

  it("covers a refused slot the launcher returned no result for", () => {
    const dispositions = disposeBatchSlots([true], refusalOf([parallel(2)]), ADOPT);
    expect(dispositions.slots.map(({ kind }) => kind)).toEqual(["settle", "missing", "refused-before-launch"]);
    expect(dispositions.refusal).toMatchObject({ refused: 1, slotCount: 3 });
  });

  it("names an unreadable checkout as the cause", () => {
    const unreadable = judgeChildDispatch(openBatchDispatch(ADMITTED), parallel(0), () => ({ kind: "unreadable", cause: "EIO" }));
    if (unreadable.kind !== "refused") throw new Error("an unreadable checkout refuses");
    const dispositions = disposeBatchSlots([false], unreadable.refusal, ADOPT);
    expect(dispositions.slots).toEqual([
      { kind: "refused-before-launch", slot: parallel(0), cause: dispositions.refusal?.cause },
    ]);
    expect(dispositions.refusal?.cause).toContain("checkout unreadable");
  });
});
