/** The Change Gate receipt a remediation must hold, and what an exception may cover (ADR-0163). */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { changeGateOutcome, type ChangeGateMode, type ChangeGateStep, type ChangeGateSteps, type StepVerdict } from "../../src/core/change-gate";
import { parseChangeGateReceipt, type ReadChangeGateReceipt } from "../../src/core/change-gate-receipt";
import { judgeRemediationGate, parseRemediationGateEvidence, type GateException } from "../../src/core/remediation-gate";
import { refusal, value } from "../fixtures/parse-result";

const STEPS = ["lint", "typecheck", "affected-tests", "mutation", "fix-proof"] as const satisfies readonly ChangeGateStep[];
const PASSED: StepVerdict = { kind: "passed", detail: "fine" };
const NOT_OWED: StepVerdict = { kind: "not-owed", reason: "nothing to judge" };
const FAILED: StepVerdict = { kind: "failed", findings: ["ledger.ts is broken"] };
const UNDECIDED: StepVerdict = { kind: "undecided", reason: "no answer" };
const DIGEST = "d".repeat(64);

const stepsOf = (verdicts: Partial<Record<ChangeGateStep, StepVerdict>>): ChangeGateSteps => {
  const at = <Step extends ChangeGateStep>(step: Step) => ({ step, verdict: verdicts[step] ?? PASSED, durationMs: 1 });
  return [at("lint"), at("typecheck"), at("affected-tests"), at("mutation"), at("fix-proof")];
};

function document(verdicts: Partial<Record<ChangeGateStep, StepVerdict>> = {}, fields: Readonly<Record<string, unknown>> = {}) {
  const steps = stepsOf(verdicts);
  return {
    kind: "loom-change-gate-receipt", schemaVersion: 1, mode: "fix", base: "a".repeat(40), digest: DIGEST,
    startedAt: "2026-12-22T01:00:00.000Z", outcome: changeGateOutcome(steps), steps, ...fields,
  };
}
const receipt = (...args: Parameters<typeof document>): ReadChangeGateReceipt => value(parseChangeGateReceipt(document(...args)));
const judge = (receipts: readonly ReadChangeGateReceipt[], exceptions: readonly GateException[] = [], mode: ChangeGateMode = "fix") =>
  judgeRemediationGate({ digest: DIGEST, mode, receipts, exceptions });
const except = (step: ChangeGateStep): GateException => ({ step, reason: "The mutant is equivalent." });

describe("parseChangeGateReceipt", () => {
  it("reads back what a run wrote", () => {
    const written = document({ mutation: UNDECIDED, "fix-proof": NOT_OWED, lint: FAILED });
    expect(value(parseChangeGateReceipt(JSON.parse(JSON.stringify(written))))).toEqual(written);
  });

  it.each<[string, unknown]>([
    ["no object", null],
    ["another kind", document({}, { kind: "receipt" })],
    ["a step missing", document({}, { steps: stepsOf({}).slice(1) })],
    ["steps out of order", document({}, { steps: [...stepsOf({})].reverse() })],
    ["a failure without a finding", document({}, { outcome: "failed", steps: stepsOf({}).map((step) => ({ ...step, verdict: { kind: "failed", findings: [] } })) })],
    ["a surplus field", document({}, { note: "trust me" })],
    ["an outcome its steps deny", document({ mutation: FAILED }, { outcome: "passed" })],
  ])("refuses %s", (_label, raw) => {
    expect(parseChangeGateReceipt(raw).ok).toBe(false);
  });
});

describe("judgeRemediationGate", () => {
  it("accepts a receipt whose steps all passed or were not owed, as evidence that parses again", () => {
    const evidence = value(judge([receipt({ mutation: NOT_OWED })]));
    expect(evidence).toEqual({ kind: "receipt", base: "a".repeat(40), digest: DIGEST, mode: "fix", startedAt: "2026-12-22T01:00:00.000Z", exceptions: [] });
    expect(value(parseRemediationGateEvidence(JSON.parse(JSON.stringify(evidence))))).toEqual(evidence);
  });

  it("names the command when no receipt covers these bytes, or only one that asked for no fix proof", () => {
    expect(refusal(judge([]))).toContain("helper change-check --base HEAD --fix");
    expect(refusal(judge([receipt({}, { digest: "e".repeat(64) })]))).toContain("no Change Gate receipt");
    const change = receipt({}, { mode: "change" });
    expect(refusal(judge([change]))).toContain("--fix");
    expect(judge([change], [], "change").ok).toBe(true);
    expect(refusal(judge([], [], "change"))).not.toContain("--fix");
  });

  it("takes the newest answer, in whatever order the receipts are listed", () => {
    const older = receipt();
    const newer = receipt({ "affected-tests": FAILED }, { startedAt: "2026-12-22T02:00:00.000Z" });
    expect(judge([older, newer]).ok).toBe(false);
    expect(judge([newer, older]).ok).toBe(false);
  });

  it("property: a step stands in the way exactly when it gave no pass and no exception may cover it", () => {
    const verdict = fc.constantFrom(PASSED, NOT_OWED, FAILED, UNDECIDED);
    fc.assert(fc.property(fc.tuple(verdict, verdict, verdict, verdict, verdict), fc.subarray([...STEPS]), (verdicts, excepted) => {
      const answers = Object.fromEntries(STEPS.map((step, index) => [step, verdicts[index]])) as Record<ChangeGateStep, StepVerdict>;
      const judged = judge([receipt(answers)], excepted.map(except));
      const blocking = STEPS.filter((step) => {
        const settled = answers[step].kind === "passed" || answers[step].kind === "not-owed";
        const coverable = answers[step].kind === "undecided" || step === "mutation" || step === "fix-proof";
        return settled ? excepted.includes(step) : !(excepted.includes(step) && coverable);
      });
      expect(judged.ok).toBe(blocking.length === 0);
      if (!judged.ok) for (const step of blocking) expect(judged.error).toContain(step);
    }));
  });
});
