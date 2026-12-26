/**
 * Attestation mode records the verification policy it replaces and gives it
 * back on every exit (ADR-0188), so arming a Task is never a way out of the
 * new tests and the red-then-green order it owes.
 */
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { enterAttestation, isAttesting, leaveAttestation, leftAttestationNote, leftAttestations, policyOutsideAttestation } from "../../src/core/attestation-mode";
import { redThenGreenScope } from "../../src/core/proof-obligations";
import { pendingProofUnder } from "../../src/core/task-pending-proof";
import {
  DISTILL_PASS,
  NEW_TEST_WAIVER_REASONS,
  serializeVerificationPolicy,
  taskVerificationPolicy,
  type StoredVerificationPolicy,
} from "../../src/core/verification-policy";
import { parseTaskGraph } from "../../src/state-file-wire";
import type { Task } from "../../src/types";
import { i6PlanTask } from "../fixtures/i6-plan-task";
import { i6RunnerManifest } from "../fixtures/i6-runner-manifest";
import { sealedWaveGraph, withTask } from "../fixtures/sealed-wave";
import { taskFixture } from "../fixtures/task-lifecycle";

const SCOPE = redThenGreenScope(i6RunnerManifest(), []);
const ATTESTATION_POLICY = { regression: { kind: "required" }, new_tests: { kind: "waived", reason: "existing-tests-sufficient" } };

const pending = (policy?: StoredVerificationPolicy): Task =>
  i6PlanTask("T4", 2, ["src/other.ts", "src/other.test.ts"], policy === undefined ? {} : { verification_policy: policy });

const policies: fc.Arbitrary<StoredVerificationPolicy> = fc.record({
  regression: fc.constantFrom(
    { kind: "required" as const },
    { kind: "waived" as const, reason: "documentation-only" as const },
    { kind: "waived" as const, reason: "acceptance-red-window" as const },
  ),
  new_tests: fc.oneof(
    fc.constant({ kind: "required" as const }),
    fc.constantFrom(...NEW_TEST_WAIVER_REASONS.filter((reason) => reason !== DISTILL_PASS)).map((reason) => ({ kind: "waived" as const, reason })),
  ),
});

describe("entering and leaving attestation mode", () => {
  it("replaces the policy with one that waives new tests, and records the one it replaced", () => {
    const { task, proof } = enterAttestation({ ...pending(), revalidation_required: true } as Task);
    expect(task).toMatchObject({
      status: "pending", implementation_attestation: true, verification_policy: ATTESTATION_POLICY,
      attestation_replaced_policy: { regression: { kind: "required" }, new_tests: { kind: "required" } },
    });
    expect(task.revalidation_required).toBeUndefined();
    expect(task.proof).toBe(proof);
    expect(proof.obligations.map(({ kind }) => kind))
      .toEqual(["task-completed", "regression-test-pass", "attempt-scope-attested", "declared-artifact-attested", "declared-artifact-attested"]);
  });

  it("gives back exactly the policy and the Proof the Task owed, whatever its policy was", () => {
    fc.assert(fc.property(policies, (policy) => {
      const before = pending(policy);
      const armed = enterAttestation(before).task;
      const { task, left } = leaveAttestation(armed, SCOPE);
      expect(task.verification_policy).toEqual(policy);
      expect(task.proof).toEqual(before.proof);
      expect(left).toEqual({ taskId: "T4", policy: "restored" });
      expect(policyOutsideAttestation(armed)).toEqual(taskVerificationPolicy(before));
    }), { numRuns: 30 });
  });

  it("returns every other field as it was, awaiting revalidation, with nothing of the mode left", () => {
    const before = { ...pending(), depends_on: ["T3"], failure_reason: "an earlier attempt failed" } as Task;
    const { revalidation_required, ...rest } = leaveAttestation(enterAttestation(before).task, SCOPE).task;
    expect(revalidation_required).toBe(true);
    expect(JSON.parse(JSON.stringify(rest))).toEqual(JSON.parse(JSON.stringify(before)));
  });

  it("records a legacy new_tests_required as the explicit policy it means", () => {
    const { verification_policy: _none, ...untyped } = pending();
    const legacy = { ...untyped, new_tests_required: true } as Task;
    const { task } = enterAttestation(legacy);
    expect(task.new_tests_required).toBeUndefined();
    expect(leaveAttestation(task, SCOPE).task.verification_policy).toEqual({ regression: { kind: "required" }, new_tests: { kind: "required" } });
  });

  it("keeps the attestation's policy on a Task armed before the record, and says that what it replaced is lost", () => {
    const { attestation_replaced_policy: _lost, ...unrecorded } = enterAttestation(pending()).task;
    const { task, left } = leaveAttestation(unrecorded as Task, SCOPE);
    expect(left).toEqual({ taskId: "T4", policy: "unrecorded" });
    expect(task.verification_policy).toEqual(ATTESTATION_POLICY);
    expect(isAttesting(task)).toBe(false);
    expect(task.proof.obligations.map(({ kind }) => kind)).toContain("declared-artifact-changed");
  });

  it("returns a Task outside the mode as it is", () => {
    const task = pending();
    expect(leaveAttestation(task, SCOPE)).toEqual({ task, left: null });
    expect(policyOutsideAttestation(task)).toEqual(taskVerificationPolicy(task));
    expect(isAttesting(task)).toBe(false);
  });
});

describe("pendingProofUnder", () => {
  it("derives the I6 order for an implementation Task and the test files' change for a Test-File Task", () => {
    expect(pendingProofUnder(pending(), SCOPE).obligations.map(({ kind }) => kind)).toContain("red-then-green");
    const tests = taskFixture({ ...pending(), file_list: ["src/other.test.ts"], proof: undefined });
    expect(pendingProofUnder(tests, SCOPE).obligations.map(({ kind }) => kind))
      .toEqual(["task-completed", "regression-test-pass", "test-file-task-changed"]);
  });

  it("derives an armed Task's attested Proof from its mode, and none of a Task that declares no file", () => {
    const { task } = enterAttestation(pending());
    expect(pendingProofUnder(task, SCOPE)).toEqual(task.proof);
    const { file_list: _files, ...fileless } = pending();
    expect(pendingProofUnder(fileless as Task, SCOPE).obligations.some((obligation) => "artifact" in obligation)).toBe(false);
  });
});

describe("the State File", () => {
  const graph = sealedWaveGraph();
  const loaded = (change: (task: Task) => unknown) =>
    parseTaskGraph(JSON.parse(JSON.stringify(withTask(graph, "T4", (task) => change(task) as Task))));

  it("keeps the replaced policy across a load", () => {
    const armed = loaded((task) => enterAttestation(task).task);
    expect(armed).toMatchObject({ ok: true });
    expect(armed.ok && armed.value.tasks.find(({ id }) => id === "T4")?.attestation_replaced_policy)
      .toEqual(serializeVerificationPolicy({ regression: { kind: "required" }, newTests: { kind: "required" } }));
  });

  it("loads a Task an engine before the record armed", () => {
    expect(loaded((task) => ({ ...enterAttestation(task).task, attestation_replaced_policy: undefined }))).toMatchObject({ ok: true });
  });

  const distillPass = { kind: "waived", reason: "distill-pass" };
  it.each([
    ["outside attestation mode", (task: Task) => ({ ...task, attestation_replaced_policy: ATTESTATION_POLICY }), "cannot stand without implementation_attestation"],
    ["that is no policy", (task: Task) => ({ ...enterAttestation(task).task, attestation_replaced_policy: { regression: { kind: "maybe" } } }), "attestation_replaced_policy"],
    ["only a Distill Task may carry", (task: Task) => ({ ...enterAttestation(task).task, attestation_replaced_policy: { regression: distillPass, new_tests: distillPass } }), "belongs to a Distill Task alone"],
  ])("refuses a replaced policy %s", (_label, change, message) => {
    expect(loaded(change)).toMatchObject({ ok: false, error: expect.stringContaining(message) });
  });
});

describe("what an operator is told", () => {
  const armed = enterAttestation(pending()).task;
  const { attestation_replaced_policy: _lost, ...unrecorded } = armed;
  const note = (...tasks: readonly Task[]) => leftAttestationNote(leftAttestations(tasks.map((task) => leaveAttestation(task, SCOPE))));
  const RESTORED = "Left attestation mode: T4. The verification policy attest replaced is back";
  const UNRECORDED = "so new tests stay waived and no red-then-green order is owed";

  it("says nothing of a Task that was not in the mode", () => {
    expect(note(pending())).toBe("");
  });

  it("says the replaced policy is back only when it was recorded", () => {
    expect(note(armed)).toContain(RESTORED);
    expect(note(armed)).not.toContain(UNRECORDED);
    expect(note(unrecorded as Task)).toContain("Left attestation mode: T4. The engine that armed it did not record");
    expect(note(unrecorded as Task)).toContain(UNRECORDED);
    expect(note(unrecorded as Task)).not.toContain("is back");
  });

  it("gives each kind of exit its own line, naming all its Tasks", () => {
    const lines = note(armed, { ...armed, id: "T5" }, { ...unrecorded, id: "T6" } as Task).trimEnd().split("\n");
    expect(lines).toEqual([expect.stringContaining("mode: T4, T5. The verification policy"), expect.stringContaining("mode: T6. The engine")]);
  });
});
