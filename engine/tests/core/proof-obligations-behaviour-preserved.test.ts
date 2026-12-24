/**
 * The `behaviour-preserved` obligation (ADR-0068): what a Distill Task owes,
 * which observations discharge it, and that its stored Proof reads back.
 */
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import {
  PI_STRUCTURED_EVIDENCE_POLICY,
  TRUSTED_LEDGER_ONLY_POLICY,
  deriveProofObligations,
  evaluateTaskProof,
  parseObservedProofEvidence,
  parseProofObligationInput,
  parseTaskProof,
  NO_CONTRACT_TASK_OBSERVATION,
  type ContractTaskObservation,
  type ObservedProofEvidence,
  type ObservedProofFacts,
  type ProofObligationInput,
  type ProofTestResult,
} from "../../src/core/proof-obligations";
import type { DistillBaselineGap, DistillBaselineObservation, JudgedDistillBaselineGap } from "../../src/core/distill-baseline";
import type { NonEmpty } from "../../src/core/orchestration-contract";
import type { ConformanceViolation } from "../../src/core/skeleton/types";
import { observedEvidence } from "../fixtures/task-lifecycle";

const SCOPE = ["src/price.ts", "src/order.ts"];

const DISTILL: ProofObligationInput = {
  verificationPolicy: {
    regression: { kind: "waived", reason: "distill-pass" },
    newTests: { kind: "waived", reason: "distill-pass" },
  },
  declaredArtifacts: SCOPE,
  declaredArtifactExpectation: "preserved",
};

/** What a test states of an attempt whose scope was not restored. */
type AttemptOverrides = Partial<ObservedProofFacts> & Readonly<{ filesModified?: readonly string[] }>;

/** The pass ran no test before its first edit: its baseline blocks nothing. */
const NO_BASELINE_RUN: DistillBaselineObservation = { kind: "no-baseline-run" };

const attempt = (overrides: AttemptOverrides): ObservedProofEvidence =>
  observedEvidence({ taskCompleted: true, filesModified: [], distillBaseline: NO_BASELINE_RUN, ...overrides });

/** The observation the shell takes after writing the snapshot back for `reasons`. */
const restoredAttempt = (...reasons: NonEmpty<string>): ObservedProofEvidence =>
  observedEvidence({ taskCompleted: true, filesModified: [], distillBaseline: NO_BASELINE_RUN, restoredAfter: reasons });

const RETYPED: ConformanceViolation = { subject: "priceOrder", reason: "retyped", remedy: null };
const violating = (artifact: string): ContractTaskObservation => ({
  ...NO_CONTRACT_TASK_OBSERVATION,
  conformance: { kind: "judged", violations: new Map([[artifact, [RETYPED]]]) },
});

const PI_PASS: ProofTestResult = { verdict: "untrusted", passed: true, label: "pi", provenance: "pi-structured" };

describe("behaviour-preserved", () => {
  it("is the only obligation a preserved scope adds, whatever the scope holds", () => {
    expect(deriveProofObligations(DISTILL)).toEqual([{ kind: "task-completed" }, { kind: "behaviour-preserved" }]);
    expect(deriveProofObligations({ ...DISTILL, declaredArtifacts: [] })).toEqual(deriveProofObligations(DISTILL));
  });

  it("is satisfied as unchanged when the attempt left the scope alone, with no test run at all", () => {
    const proof = evaluateTaskProof(DISTILL, attempt({}));
    expect(proof).toMatchObject({ state: "satisfied" });
    expect(proof.results[1]).toEqual({
      state: "satisfied",
      obligation: { kind: "behaviour-preserved" },
      evidence: { kind: "behaviour-preserved", basis: { kind: "unchanged" } },
    });
  });

  it("records a restoration, with what the attempt would have failed with", () => {
    const proof = evaluateTaskProof(DISTILL, restoredAttempt("proof:regression-tests-failed"));
    expect(proof.results[1]).toMatchObject({
      evidence: { kind: "behaviour-preserved", basis: { kind: "restored", after: ["proof:regression-tests-failed"] } },
    });
  });

  it("is restored whatever test verdict travels with it, and keeps a copy of the reasons, never the caller's list", () => {
    const reasons: NonEmpty<string> = ["proof:regression-tests-failed", "task-byte-scope-violation"];
    const observed = observedEvidence({
      taskCompleted: true, testResult: { verdict: "trusted-fail" }, filesModified: [], distillBaseline: NO_BASELINE_RUN, restoredAfter: reasons,
    });

    const preserved = evaluateTaskProof(DISTILL, observed).results[1];

    expect(preserved).toMatchObject({ state: "satisfied", evidence: { basis: { kind: "restored", after: reasons } } });
    const basis = preserved?.state === "satisfied" && preserved.evidence.kind === "behaviour-preserved" ? preserved.evidence.basis : undefined;
    expect(basis?.kind === "restored" ? basis.after : reasons).not.toBe(reasons);
    expect(Object.isFrozen(basis?.kind === "restored" ? basis.after : null)).toBe(true);
  });

  it("is satisfied by a trusted pass after a change, keeping the pass's provenance", () => {
    const changed = attempt({ filesModified: ["src/price.ts"], testResult: { verdict: "trusted-pass" } });
    expect(evaluateTaskProof(DISTILL, changed).results[1]).toMatchObject({
      evidence: { basis: { kind: "tests-passed", provenance: "evidence-ledger" } },
    });
    const onPi = attempt({ filesModified: ["src/price.ts"], testResult: PI_PASS });
    expect(evaluateTaskProof(DISTILL, onPi, PI_STRUCTURED_EVIDENCE_POLICY).results[1]).toMatchObject({
      evidence: { basis: { kind: "tests-passed", provenance: "pi-structured" } },
    });
  });

  it.each<[string, AttemptOverrides, string]>([
    ["no test run", {}, "test-result-missing"],
    ["a failing run", { testResult: { verdict: "trusted-fail" } }, "regression-tests-failed"],
    ["a pass the policy does not admit", { testResult: PI_PASS }, "untrusted-regression-pass"],
  ])("fails a changed scope with %s, by the regression obligation's own failure", (_label, evidence, kind) => {
    const proof = evaluateTaskProof(DISTILL, attempt({ filesModified: ["src/price.ts"], ...evidence }), TRUSTED_LEDGER_ONLY_POLICY);
    expect(proof).toMatchObject({ state: "failed", failures: [{ kind }] });
  });

  it("fails a changed path that violates its contract even under a trusted pass, and ignores an unchanged one", () => {
    const pass: AttemptOverrides = { filesModified: ["src/price.ts"], testResult: { verdict: "trusted-pass" } };
    expect(evaluateTaskProof(DISTILL, attempt({ ...pass, contractTask: violating("src/price.ts") }))).toMatchObject({
      state: "failed",
      failures: [{ kind: "declared-artifact-contract-violated", artifact: "src/price.ts", violations: [RETYPED] }],
    });
    expect(evaluateTaskProof(DISTILL, attempt({ ...pass, contractTask: violating("src/order.ts") }))).toMatchObject({
      state: "satisfied",
    });
  });

  it("holds for every observation: an untouched scope is always preserved, and a satisfied proof reads back", () => {
    const testResult = fc.constantFrom<ProofTestResult | undefined>(
      undefined,
      { verdict: "trusted-pass" },
      { verdict: "trusted-fail" },
      PI_PASS,
    );
    const changed = fc.subarray(SCOPE);
    fc.assert(fc.property(testResult, changed, fc.boolean(), (result, filesModified, completed) => {
      const proof = evaluateTaskProof(DISTILL, attempt({
        taskCompleted: completed,
        filesModified,
        ...(result === undefined ? {} : { testResult: result }),
      }));
      const preserved = proof.results[1];
      // Nothing changed: no test verdict can fail the obligation.
      if (filesModified.length === 0) expect(preserved?.state).toBe("satisfied");
      // Something changed: only a ledger-trusted pass satisfies it under the default policy.
      else expect(preserved?.state === "satisfied").toBe(result?.verdict === "trusted-pass");
      expect(parseTaskProof(JSON.parse(JSON.stringify(proof)))).toEqual({ ok: true, value: proof });
    }));
  });
});

describe("behaviour-preserved over a red baseline (ADR-0177)", () => {
  const RED: JudgedDistillBaselineGap = {
    kind: "baseline-red", run: { index: 2, command: "npx vitest run" }, files: ["tests/order.test.ts", "tests/price.test.ts"],
  };
  const RUN_FAILED: JudgedDistillBaselineGap = { kind: "baseline-run-failed", run: RED.run, exit: 2 };
  const NOT_RERUN: JudgedDistillBaselineGap = { kind: "baseline-not-rerun", files: ["tests/order.test.ts"] };
  const NO_RERUN_AT_ALL: JudgedDistillBaselineGap = { kind: "baseline-not-rerun", files: [] };
  const JUDGED = [RED, RUN_FAILED, NOT_RERUN, NO_RERUN_AT_ALL];
  const unproven = (gap: JudgedDistillBaselineGap): DistillBaselineObservation => ({ kind: "unproven", gap });
  const failed = (gap: DistillBaselineGap) => ({
    state: "failed", failures: [{ kind: "distill-baseline-unproven", gap }],
  });

  it.each<[string, (distillBaseline: DistillBaselineObservation) => ObservedProofEvidence]>([
    ["the scope is unchanged", (distillBaseline) => attempt({ distillBaseline })],
    ["the scope was restored", (distillBaseline) =>
      observedEvidence({ taskCompleted: true, filesModified: [], distillBaseline, restoredAfter: ["proof:regression-tests-failed"] })],
    ["the tests pass after a change", (distillBaseline) =>
      attempt({ distillBaseline, filesModified: ["src/price.ts"], testResult: { verdict: "trusted-pass" } })],
  ])("fails first, whatever would else have satisfied it: %s", (_label, observed) => {
    for (const gap of JUDGED) expect(evaluateTaskProof(DISTILL, observed(unproven(gap)))).toMatchObject(failed(gap));
    expect(evaluateTaskProof(DISTILL, observed({ kind: "not-red", run: RED.run }))).toMatchObject({ state: "satisfied" });
  });

  it("names the red baseline instead of the failing tests a change ended on", () => {
    const observed = attempt({ distillBaseline: unproven(RED), filesModified: ["src/price.ts"], testResult: { verdict: "trusted-fail" } });
    expect(evaluateTaskProof(DISTILL, observed)).toMatchObject(failed(RED));
  });

  it("fails closed when no judgment was observed", () => {
    expect(evaluateTaskProof(DISTILL, observedEvidence({ taskCompleted: true, filesModified: [] })))
      .toMatchObject(failed({ kind: "ledger-unavailable" }));
  });

  it("stores each gap in a Proof that reads back", () => {
    const judged = JUDGED.map((gap) => attempt({ distillBaseline: unproven(gap) }));
    for (const observed of [...judged, observedEvidence({ taskCompleted: true, filesModified: [] })]) {
      const proof = evaluateTaskProof(DISTILL, observed);
      expect(proof.state).toBe("failed");
      expect(parseTaskProof(JSON.parse(JSON.stringify(proof)))).toEqual({ ok: true, value: proof });
    }
  });

  it.each<[string, unknown]>([
    ["a red gap with no file", { ...RED, files: [] }],
    ["a red gap with no run", { kind: "baseline-red", files: RED.files }],
    ["a red gap with a blank file", { ...RED, files: [""] }],
    ["a failed run that exited 0", { ...RUN_FAILED, exit: 0 }],
    ["a failed run with a fractional exit", { ...RUN_FAILED, exit: 1.5 }],
    ["a failed run with no exit", { kind: "baseline-run-failed", run: RED.run }],
    ["a failed run that names no run", { kind: "baseline-run-failed", exit: 1 }],
    ["a missing rerun with no file list", { kind: "baseline-not-rerun" }],
    ["a missing rerun that names a file twice", { kind: "baseline-not-rerun", files: ["a.test.ts", "a.test.ts"] }],
    ["an unknown gap", { kind: "baseline-green" }],
    ["a gap that is no object", "baseline-red"],
    ["no gap at all", null],
  ])("refuses a stored failure and an observation carrying %s", (_label, gap) => {
    const obligations = [{ kind: "task-completed" }, { kind: "behaviour-preserved" }];
    const failure = { kind: "distill-baseline-unproven", gap };
    const results = [
      { state: "satisfied", obligation: obligations[0], evidence: { kind: "task-completed" } },
      { state: "failed", obligation: obligations[1], failure },
    ];
    expect(parseTaskProof({ state: "failed", obligations, results, failures: [failure] })).toMatchObject({ ok: false });
    expect(parseObservedProofEvidence({ ...OBSERVED, distillBaseline: { kind: "unproven", gap } })).toMatchObject({ ok: false });
  });

  it("refuses an observation whose only fault is a plain field", () => {
    expect(parseObservedProofEvidence(OBSERVED)).toMatchObject({ ok: true });
    expect(parseObservedProofEvidence({ ...OBSERVED, newTestEvidence: 3 })).toEqual({ ok: false, errors: ["newTestEvidence must be a string when present"] });
  });

  it("names what is wrong with a red gap, and nothing that is right", () => {
    const parsed = parseObservedProofEvidence({ ...OBSERVED, distillBaseline: { kind: "unproven", gap: { ...RED, files: [] } } });
    expect(parsed).toMatchObject({ ok: false, errors: [expect.stringContaining("distillBaseline.gap.files")] });
  });

  it("refuses the failure on any other obligation", () => {
    const obligations = [{ kind: "task-completed" }];
    const failure = { kind: "distill-baseline-unproven", gap: NOT_RERUN };
    const results = [{ state: "failed", obligation: obligations[0], failure }];
    expect(parseTaskProof({ state: "failed", obligations, results, failures: [failure] })).toMatchObject({ ok: false });
  });

  it.each<DistillBaselineObservation>([NO_BASELINE_RUN, { kind: "not-red", run: RED.run }, ...JUDGED.map(unproven)])(
    "reads the observation %j back", (distillBaseline) => {
      expect(parseObservedProofEvidence(JSON.parse(JSON.stringify({ ...OBSERVED, distillBaseline }))))
        .toMatchObject({ ok: true, value: { distillBaseline } });
    });

  it.each<[string, unknown]>([
    ["that is no object", "not-red"],
    ["that is null", null],
    ["of no kind", {}],
    ["of an unknown kind", { kind: "green" }],
    ["that is not red and names no run", { kind: "not-red" }],
    ["that says its own ledger was unavailable: no judge mints that", { kind: "unproven", gap: { kind: "ledger-unavailable" } }],
    ["with a field it does not have", { kind: "no-baseline-run", run: RED.run }],
  ])("refuses an observation %s", (_label, distillBaseline) => {
    expect(parseObservedProofEvidence({ ...OBSERVED, distillBaseline })).toMatchObject({ ok: false });
  });
});

/** An observation as it crosses the parse boundary, with nothing changed. */
const OBSERVED = {
  taskCompleted: true, filesModified: [], changedFileLint: { kind: "clean" }, contractTask: { conformance: { kind: "not-owed" }, heldForFreeze: [] },
};

describe("behaviour-preserved at the parse boundaries", () => {
  it("reads the preserved expectation and refuses any other spelling", () => {
    expect(parseProofObligationInput({ newTestsRequired: false, declaredArtifacts: SCOPE, declaredArtifactExpectation: "preserved" }))
      .toMatchObject({ ok: true, value: { declaredArtifactExpectation: "preserved" } });
    expect(parseProofObligationInput({ newTestsRequired: false, declaredArtifacts: SCOPE, declaredArtifactExpectation: "kept" }))
      .toEqual({ ok: false, errors: ["declaredArtifactExpectation must be one of changed, attested, preserved"] });
  });

  it("reads a restoration reason list and refuses an empty one", () => {
    const base = { taskCompleted: true, filesModified: [], changedFileLint: { kind: "clean" }, contractTask: { conformance: { kind: "not-owed" }, heldForFreeze: [] } };
    expect(parseObservedProofEvidence({ ...base, restoredAfter: ["proof:test-result-missing"] }))
      .toMatchObject({ ok: true, value: { filesModified: [], restoredAfter: ["proof:test-result-missing"] } });
    expect(parseObservedProofEvidence({ ...base, restoredAfter: [] })).toMatchObject({ ok: false });
  });

  it("reads a restoration with no filesModified field, and refuses one that names a changed path", () => {
    const base = {
      taskCompleted: true, changedFileLint: { kind: "clean" }, contractTask: { conformance: { kind: "not-owed" }, heldForFreeze: [] }, restoredAfter: ["proof:test-result-missing"],
    };
    expect(parseObservedProofEvidence(base))
      .toMatchObject({ ok: true, value: { filesModified: [], restoredAfter: ["proof:test-result-missing"] } });
    expect(parseObservedProofEvidence({ ...base, filesModified: ["src/price.ts"] })).toEqual({
      ok: false,
      errors: ["restoredAfter is observed only with no filesModified: a restored scope has no changed path"],
    });
  });

  it("property: an observation parses as restored or as changed paths, never both", () => {
    const path = fc.constantFrom(...SCOPE);
    const reason = fc.constantFrom("proof:regression-tests-failed", "proof:test-result-missing", "task-byte-scope-violation");
    fc.assert(fc.property(
      fc.option(fc.uniqueArray(path), { nil: undefined }),
      fc.option(fc.uniqueArray(reason, { minLength: 1 }), { nil: undefined }),
      (filesModified, restoredAfter) => {
        const parsed = parseObservedProofEvidence({
          taskCompleted: true,
          changedFileLint: { kind: "clean" },
          contractTask: { conformance: { kind: "not-owed" }, heldForFreeze: [] },
          ...(filesModified === undefined ? {} : { filesModified }),
          ...(restoredAfter === undefined ? {} : { restoredAfter }),
        });
        const changed = filesModified ?? [];
        expect(parsed.ok).toBe(restoredAfter === undefined || changed.length === 0);
        if (!parsed.ok) return;
        expect(parsed.value.filesModified).toEqual(restoredAfter === undefined ? changed : []);
        expect(parsed.value.restoredAfter).toEqual(restoredAfter);
      },
    ));
  });

  it.each([
    ["a basis of another kind", { kind: "behaviour-preserved", basis: { kind: "skipped" } }],
    ["a restoration with no reason", { kind: "behaviour-preserved", basis: { kind: "restored", after: [] } }],
    ["a pass of unknown provenance", { kind: "behaviour-preserved", basis: { kind: "tests-passed", provenance: "transcript" } }],
    ["evidence of another obligation", { kind: "task-completed" }],
  ])("refuses a stored proof whose behaviour-preserved result carries %s", (_label, evidence) => {
    const obligations = [{ kind: "task-completed" }, { kind: "behaviour-preserved" }];
    const results = [
      { state: "satisfied", obligation: obligations[0], evidence: { kind: "task-completed" } },
      { state: "satisfied", obligation: obligations[1], evidence },
    ];
    expect(parseTaskProof({ state: "satisfied", obligations, results, evidence: results.map((result) => result.evidence) }))
      .toMatchObject({ ok: false });
  });

  it("refuses a failed behaviour-preserved result carrying another obligation's failure", () => {
    const obligations = [{ kind: "task-completed" }, { kind: "behaviour-preserved" }];
    const failure = { kind: "new-tests-not-observed" };
    const results = [
      { state: "satisfied", obligation: obligations[0], evidence: { kind: "task-completed" } },
      { state: "failed", obligation: obligations[1], failure },
    ];
    expect(parseTaskProof({ state: "failed", obligations, results, failures: [failure] })).toMatchObject({ ok: false });
  });
});
