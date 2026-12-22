/** How a declared exception meets a Change Gate step, and what a commit trailer may declare (ADR-0163, ADR-0165). */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { CHANGE_GATE_STEPS, type ChangeGateStep, type StepRecord, type StepVerdict } from "../../src/core/change-gate";
import { parseExceptionTrailers, standingOfStep, type GateException } from "../../src/core/gate-exception";

const REASON = "The surviving mutant is equivalent.";
const exception = (step: ChangeGateStep): GateException => ({ step, reason: REASON });
const VERDICTS: readonly StepVerdict[] = [
  { kind: "passed", detail: "fine" },
  { kind: "not-owed", reason: "nothing to judge" },
  { kind: "failed", findings: ["ledger.ts is broken"] },
  { kind: "undecided", reason: "out of time" },
];

describe("standingOfStep", () => {
  it("property: an exception only ever turns an undecided step, or a failed mutation or fix proof, from blocked to excepted", () => {
    fc.assert(fc.property(fc.constantFrom(...CHANGE_GATE_STEPS), fc.constantFrom(...VERDICTS), fc.subarray([...CHANGE_GATE_STEPS]), (step, verdict, named) => {
      const record = { step, verdict, durationMs: 1 } as StepRecord;
      const without = standingOfStep(record, []);
      const withThem = standingOfStep(record, named.map(exception));
      if (!named.includes(step)) return void expect(withThem).toEqual(without);
      if (without.kind === "clear") return void expect(withThem.kind).toBe("needless");
      const coverable = verdict.kind === "undecided" || step === "mutation" || step === "fix-proof";
      expect(withThem).toEqual(coverable ? { kind: "excepted", exception: exception(step) } : without);
    }));
  });

  it("keeps what the step said", () => {
    expect(standingOfStep({ step: "lint", verdict: { kind: "failed", findings: ["a", "b"] }, durationMs: 1 }, [exception("lint")]))
      .toEqual({ kind: "blocked", answer: "failed (a; b)", exceptable: false });
    expect(standingOfStep({ step: "mutation", verdict: { kind: "undecided", reason: "out of time" }, durationMs: 1 }, []))
      .toEqual({ kind: "blocked", answer: "was undecided (out of time)", exceptable: true });
  });
});

describe("parseExceptionTrailers", () => {
  it("property: reads back every reason written for a step, colons included", () => {
    const reason = fc.string({ minLength: 1, maxLength: 80 }).map((text) => text.trim()).filter((text) => text !== "");
    fc.assert(fc.property(fc.uniqueArray(fc.record({ step: fc.constantFrom(...CHANGE_GATE_STEPS), reason }), { selector: ({ step }) => step }), (exceptions) => {
      expect(parseExceptionTrailers(exceptions.map((entry) => `${entry.step}: ${entry.reason}`))).toEqual({ exceptions, malformed: [] });
    }));
  });

  it.each(["mutation", "mutation:", "mutation:   ", "coverage: too slow", ": no step", ""])("names a trailer it cannot read, and excepts nothing by it: %j", (value) => {
    expect(parseExceptionTrailers([value])).toEqual({ exceptions: [], malformed: [value] });
  });

  it("takes a step's first exception and names the second", () => {
    expect(parseExceptionTrailers([`mutation: ${REASON}`, "mutation: another"])).toEqual({ exceptions: [exception("mutation")], malformed: ["mutation: another"] });
  });
});
