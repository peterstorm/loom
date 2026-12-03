import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  compareArms,
  parseTestcaseIdentity,
  type ObservedOutcome,
  type ObservedTestcase,
  type TestcaseIdentity,
} from "../../src/core/testcase-comparison";

/** Identities from a small alphabet, so arms share and repeat names, built through the production parser. */
const identityArb: fc.Arbitrary<TestcaseIdentity> = fc
  .constantFrom("routes", "retries()[1]", "retries()[2]", "window > edge", "[1] x=1", "[2] x=2", "late")
  .map((name) => {
    const identity = parseTestcaseIdentity(name);
    if (identity === null) throw new Error("fixture names are never blank");
    return identity;
  });

const outcomeArb: fc.Arbitrary<ObservedOutcome> = fc.constantFrom("passed", "failed", "skipped");

const testcaseArb: fc.Arbitrary<ObservedTestcase> = fc.record({ identity: identityArb, outcome: outcomeArb });
const armArb = fc.array(testcaseArb, { maxLength: 12 });

const ran = (arm: readonly ObservedTestcase[]): number => arm.filter(({ outcome }) => outcome !== "skipped").length;

/** A fresh identity no generated arm holds. */
const fresh = (index: number, outcome: ObservedOutcome = "passed"): ObservedTestcase => {
  const identity = parseTestcaseIdentity(`brand-new-${index}`);
  if (identity === null) throw new Error("unreachable");
  return { identity, outcome };
};

/** Apply an injective renaming to every identity of an arm. */
const renamed = (arm: readonly ObservedTestcase[]): readonly ObservedTestcase[] =>
  arm.map(({ identity, outcome }) => {
    const next = parseTestcaseIdentity(`renamed:${identity}`);
    if (next === null) throw new Error("unreachable");
    return { identity: next, outcome };
  });

describe("compareArms: what a modified test file's trusted run added beyond its baseline run (ADR-0118)", () => {
  it("never credits more than the file's count of testcases that ran grew, nor more than it names as new", () => {
    fc.assert(fc.property(armArb, armArb, (baseline, current) => {
      const comparison = compareArms(baseline, current);
      expect(comparison.credited).toBeGreaterThanOrEqual(0);
      expect(comparison.credited).toBeLessThanOrEqual(Math.max(0, ran(current) - ran(baseline)));
      expect(comparison.credited).toBeLessThanOrEqual(comparison.newRan.length);
      expect(comparison.credited).toBeLessThanOrEqual(Math.max(0, comparison.growth));
      expect([comparison.baselineRan, comparison.currentRan]).toEqual([ran(baseline), ran(current)]);
    }));
  });

  it("credits nothing when the arms hold the same identities, whatever their outcomes", () => {
    fc.assert(fc.property(armArb, fc.array(outcomeArb, { maxLength: 12 }), (baseline, outcomes) => {
      const current = baseline.map(({ identity }, index) => ({ identity, outcome: outcomes[index] ?? "passed" }));
      expect(compareArms(baseline, current).credited).toBe(0);
      expect(compareArms(baseline, current).newRan).toEqual([]);
    }));
  });

  it("depends on no identity's spelling: renaming both arms alike changes nothing", () => {
    fc.assert(fc.property(armArb, armArb, (baseline, current) => {
      const plain = compareArms(baseline, current);
      const both = compareArms(renamed(baseline), renamed(current));
      expect(both.credited).toBe(plain.credited);
      expect(both.growth).toBe(plain.growth);
    }));
  });

  it("depends on no order: shuffling either arm changes nothing", () => {
    fc.assert(fc.property(armArb, armArb, fc.integer(), (baseline, current, seed) => {
      const shuffle = <T>(items: readonly T[]): readonly T[] =>
        [...items].map((item, index) => ({ item, key: (index * 7919 + seed) % 104_729 })).sort((a, b) => a.key - b.key).map(({ item }) => item);
      expect(compareArms(shuffle(baseline), shuffle(current)).credited).toBe(compareArms(baseline, current).credited);
    }));
  });

  it("credits exactly the k testcases a change adds and the runner ran", () => {
    fc.assert(fc.property(armArb, fc.integer({ min: 1, max: 5 }), (baseline, k) => {
      const added = Array.from({ length: k }, (_, index) => fresh(index));
      const comparison = compareArms(baseline, [...baseline, ...added]);
      expect(comparison.credited).toBe(k);
      expect(comparison.newRan).toEqual(added.map(({ identity }) => identity));
    }));
  });

  it("credits no renamed testcase: one identity leaves, one arrives with its outcome, the ran count does not grow", () => {
    fc.assert(fc.property(fc.array(testcaseArb, { minLength: 1, maxLength: 12 }), fc.nat(), (baseline, at) => {
      const index = at % baseline.length;
      const current = baseline.map((testcase, position) => (position === index ? fresh(0, testcase.outcome) : testcase));
      expect(compareArms(baseline, current).credited).toBe(0);
    }));
  });

  it("credits no testcase the runner skipped: a declared but never executed test is no new test", () => {
    fc.assert(fc.property(armArb, fc.integer({ min: 1, max: 5 }), (baseline, k) => {
      const skipped = Array.from({ length: k }, (_, index) => fresh(index, "skipped"));
      expect(compareArms(baseline, [...baseline, ...skipped]).credited).toBe(0);
    }));
  });

  it("credits no replaced testcase however many skipped ones the change adds: a skipped addition never pays for a replacement", () => {
    const ranBaseline = fc.array(testcaseArb, { maxLength: 12 }).filter((arm) => arm.some(({ outcome }) => outcome !== "skipped"));
    fc.assert(fc.property(ranBaseline, fc.nat(), fc.integer({ min: 1, max: 5 }), (baseline, at, k) => {
      const ranPositions = baseline.flatMap(({ outcome }, position) => (outcome === "skipped" ? [] : [position]));
      const replaced = ranPositions[at % ranPositions.length];
      const current = [
        ...baseline.map((testcase, position) => (position === replaced ? fresh(0) : testcase)),
        ...Array.from({ length: k }, (_, index) => fresh(index + 1, "skipped")),
      ];
      const comparison = compareArms(baseline, current);
      expect(comparison.newRan.map(String)).toEqual(["brand-new-0"]);
      expect(comparison.credited).toBe(0);
    }));
  });

  it("credits no testcase enabled after the baseline, nor a rename it pays for: the baseline already declared it", () => {
    fc.assert(fc.property(armArb, fc.nat(), (others, seed) => {
      const enabled = fresh(100, "skipped");
      const renamed = fresh(101);
      const baseline = [...others, enabled, renamed];
      const current = [...others, { ...enabled, outcome: "passed" as const }, fresh(102, seed % 2 === 0 ? "passed" : "failed")];
      expect(compareArms(baseline, current).credited).toBe(0);
    }));
  });

  it("credits one testcase for a parameter row inserted in front, however many display indices it shifts", () => {
    const named = (...names: string[]): readonly ObservedTestcase[] =>
      names.map((name) => ({ identity: parseTestcaseIdentity(name) as TestcaseIdentity, outcome: "passed" }));
    const comparison = compareArms(named("[1] a", "[2] b", "[3] c"), named("[1] z", "[2] a", "[3] b", "[4] c"));
    expect(comparison.newRan).toHaveLength(4);
    expect(comparison.credited).toBe(1);
  });

  it("credits a test enabled after the baseline as nothing: the baseline already declared it", () => {
    const routes = parseTestcaseIdentity("routes") as TestcaseIdentity;
    expect(compareArms([{ identity: routes, outcome: "skipped" }], [{ identity: routes, outcome: "passed" }]).credited).toBe(0);
  });
});
