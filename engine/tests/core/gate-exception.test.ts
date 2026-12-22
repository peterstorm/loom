/** How a declared exception meets a Change Gate step, and what a commit trailer may declare (ADR-0163, ADR-0165). */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { CHANGE_GATE_STEPS, type ChangeGateStep, type ChangeGateSteps, type StepRecord, type StepVerdict } from "../../src/core/change-gate";
import { answerUnder, parseExceptionTrailers, standingOfStep, strayExceptionLines, type CommitExceptions, type GateException } from "../../src/core/gate-exception";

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
      .toEqual({ kind: "blocked", verdict: "failed", answer: "failed (a; b)", exceptable: false });
    expect(standingOfStep({ step: "mutation", verdict: { kind: "undecided", reason: "out of time" }, durationMs: 1 }, []))
      .toEqual({ kind: "blocked", verdict: "undecided", answer: "was undecided (out of time)", exceptable: true });
  });
});

describe("answerUnder", () => {
  const COMMIT = "0123456789abcdef";
  const [PASSED, , FAILED, UNDECIDED] = VERDICTS as readonly [StepVerdict, StepVerdict, StepVerdict, StepVerdict];
  const steps = (verdicts: Partial<Record<ChangeGateStep, StepVerdict>>): ChangeGateSteps => [
    { step: "lint", verdict: verdicts.lint ?? PASSED, durationMs: 1 },
    { step: "typecheck", verdict: verdicts.typecheck ?? PASSED, durationMs: 1 },
    { step: "affected-tests", verdict: verdicts["affected-tests"] ?? PASSED, durationMs: 1 },
    { step: "mutation", verdict: verdicts.mutation ?? PASSED, durationMs: 1 },
    { step: "fix-proof", verdict: verdicts["fix-proof"] ?? PASSED, durationMs: 1 },
  ];
  const declared = (exceptions: readonly GateException[], malformed: readonly string[] = []): CommitExceptions => ({ kind: "declared", commit: COMMIT, exceptions, malformed });

  it("is undecided, not failed, when the one failure is excepted and another step could not decide", () => {
    const both = steps({ typecheck: UNDECIDED, mutation: FAILED });
    expect(answerUnder(both, { kind: "none" })).toEqual({ outcome: "failed", lines: [] });
    expect(answerUnder(both, declared([exception("mutation")])).outcome).toBe("undecided");
    expect(answerUnder(both, declared([exception("typecheck")])).outcome).toBe("failed");
    expect(answerUnder(both, declared([exception("mutation"), exception("typecheck")]))).toEqual({ outcome: "passed",
      lines: [`Excepted by commit 0123456789ab: typecheck: ${REASON}`, `Excepted by commit 0123456789ab: mutation: ${REASON}`] });
  });

  it("names what it ignored, and says nothing of an exception no step needed", () => {
    expect(answerUnder(steps({}), declared([exception("mutation")], ["mutant 3 is fine"]))).toEqual({ outcome: "passed",
      lines: ['Ignored by commit 0123456789ab, not a trailer "<step>: <reason>" for a step named once: mutant 3 is fine'] });
  });

  it.each<[CommitExceptions, string]>([
    [{ kind: "suspended", commit: COMMIT, reason: "the working tree holds uncommitted edits (a.ts)" }, "Exceptions of commit 0123456789ab do not count: the working tree holds uncommitted edits (a.ts)"],
    [{ kind: "unreadable", reason: "git log failed" }, "Exceptions could not be read, so none counts: git log failed"],
  ])("counts no exception it cannot stand by, and says why: %j", (source, line) => {
    expect(answerUnder(steps({ mutation: UNDECIDED }), source)).toEqual({ outcome: "undecided", lines: [line] });
  });

  it("property: exceptions never make an answer worse, and never cover a failed lint, typecheck or test", () => {
    const verdict = fc.constantFrom(...VERDICTS);
    const rank = { passed: 0, undecided: 1, failed: 2 } as const;
    fc.assert(fc.property(fc.record({ lint: verdict, typecheck: verdict, "affected-tests": verdict, mutation: verdict, "fix-proof": verdict }), fc.subarray([...CHANGE_GATE_STEPS]), (verdicts, named) => {
      const without = answerUnder(steps(verdicts), { kind: "none" }).outcome;
      const withThem = answerUnder(steps(verdicts), declared(named.map(exception))).outcome;
      expect(rank[withThem]).toBeLessThanOrEqual(rank[without]);
      if ([verdicts.lint, verdicts.typecheck, verdicts["affected-tests"]].includes(FAILED)) expect(withThem).toBe("failed");
    }));
  });
});

describe("strayExceptionLines", () => {
  const LINE = "Change-Gate-Exception: mutation: No caller reaches it";
  it("names each line with the key that Git read no trailer from, in any case, and no line it did read", () => {
    const message = `guard\n\n${LINE}\n  because every caller checks.\nchange-gate-exception : lint: no\n\nChange-Gate-Exception:\n\nMore text`;
    expect(strayExceptionLines(message, [])).toEqual([LINE, "change-gate-exception : lint: no", "Change-Gate-Exception:"]);
    expect(strayExceptionLines(message, [`${LINE} because every caller checks.`])).toEqual(["change-gate-exception : lint: no", "Change-Gate-Exception:"]);
    expect(strayExceptionLines("Mentions Change-Gate-Exception: in passing", [])).toEqual([]);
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
