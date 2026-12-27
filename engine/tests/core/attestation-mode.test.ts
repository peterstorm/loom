/**
 * Attestation mode records the verification policy it replaces and gives it
 * back on every exit (ADR-0188), so arming a Task is never a way out of the
 * new tests and the red-then-green order it owes.
 */
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { attestationExitNote, enterAttestation, isAttesting, leaveAttestation, policyOutsideAttestation } from "../../src/core/attestation-mode";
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
import { RESTORED_NOTE, UNRECORDED_NOTE } from "../fixtures/printed";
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
      const task = leaveAttestation(armed, SCOPE);
      expect(task.verification_policy).toEqual(policy);
      expect(task.proof).toEqual(before.proof);
      expect(policyOutsideAttestation(armed)).toEqual(taskVerificationPolicy(before));
    }), { numRuns: 30 });
  });

  it("returns every other field as it was, awaiting revalidation, with nothing of the mode left", () => {
    const before = { ...pending(), depends_on: ["T3"], failure_reason: "an earlier attempt failed" } as Task;
    const { revalidation_required, ...rest } = leaveAttestation(enterAttestation(before).task, SCOPE);
    expect(revalidation_required).toBe(true);
    expect(JSON.parse(JSON.stringify(rest))).toEqual(JSON.parse(JSON.stringify(before)));
  });

  it("records a legacy new_tests_required as the explicit policy it means", () => {
    const { verification_policy: _none, ...untyped } = pending();
    const legacy = { ...untyped, new_tests_required: true } as Task;
    const { task } = enterAttestation(legacy);
    expect(task.new_tests_required).toBeUndefined();
    expect(leaveAttestation(task, SCOPE).verification_policy).toEqual({ regression: { kind: "required" }, new_tests: { kind: "required" } });
  });

  it("keeps the attestation's policy on a Task armed before the record: what it replaced is lost", () => {
    const { attestation_replaced_policy: _lost, ...unrecorded } = enterAttestation(pending()).task;
    const task = leaveAttestation(unrecorded as Task, SCOPE);
    expect(task.verification_policy).toEqual(ATTESTATION_POLICY);
    expect(isAttesting(task)).toBe(false);
    expect(task.proof.obligations.map(({ kind }) => kind)).toContain("declared-artifact-changed");
  });

  it("returns a Task outside the mode as it is", () => {
    const task = pending();
    expect(leaveAttestation(task, SCOPE)).toBe(task);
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

describe("attestationExitNote", () => {
  const armed = enterAttestation(pending()).task;
  const { attestation_replaced_policy: _lost, ...rest } = armed;
  const unrecorded = rest as Task;
  const left = (task: Task): Task => leaveAttestation(task, SCOPE);

  it("says nothing of a Task that was never armed, or that is still armed", () => {
    expect(attestationExitNote([pending()], [pending()])).toBe("");
    expect(attestationExitNote([pending()], [armed])).toBe("");
    expect(attestationExitNote([armed, unrecorded], [armed, unrecorded])).toBe("");
  });

  it("says the replaced policy is back only when it was recorded", () => {
    expect(attestationExitNote([armed], [left(armed)])).toContain(RESTORED_NOTE("T4"));
    expect(attestationExitNote([armed], [left(armed)])).not.toContain("stay waived");
    expect(attestationExitNote([unrecorded], [left(unrecorded)])).toContain(UNRECORDED_NOTE("T4"));
    expect(attestationExitNote([unrecorded], [left(unrecorded)])).not.toContain("is back");
  });

  it("gives each kind of exit its own line, naming only the Tasks that left", () => {
    const before = [armed, { ...armed, id: "T5" }, { ...unrecorded, id: "T6" }, { ...armed, id: "T7" }] as readonly Task[];
    const lines = attestationExitNote(before, before.map((task) => (task.id === "T7" ? task : left(task)))).trimEnd().split("\n");
    expect(lines).toEqual([expect.stringContaining(RESTORED_NOTE("T4, T5")), expect.stringContaining(UNRECORDED_NOTE("T6"))]);
  });
});
