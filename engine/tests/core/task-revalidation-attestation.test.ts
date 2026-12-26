/**
 * Returning an attested Task to revalidation (a Task Reopening, a Contract
 * Revision or a reopened completed Wave) ends its attestation mode: the
 * reopening exists because its bytes must change, and an attested dispatch
 * forbids any change. The Task gets back the policy `attest` replaced and a
 * fresh pending Proof under it, with the normal declared-artifact expectation
 * (ADR-0188).
 */
import { describe, expect, it } from "vitest";
import { armImplementationAttestation } from "../../src/core/implementation-lifecycle";
import { derivePendingTaskProof, redThenGreenEra, redThenGreenScope, type ProofObligation } from "../../src/core/proof-obligations";
import { taskArtifactExpectation } from "../../src/core/task-artifact-expectation";
import { returnToRevalidation } from "../../src/core/task-revalidation";
import { deriveTaskImplementationDispatch } from "../../src/core/task-implementation-dispatch";
import { taskVerificationPolicy } from "../../src/core/verification-policy";
import type { Task } from "../../src/types";
import { taskFixture } from "../fixtures/task-lifecycle";

const pendingTask = (): Task => taskFixture({
  id: "T1", description: "Implement T1", agent: "code-implementer-agent", wave: 1, depends_on: [],
  file_list: ["src/a.ts", "src/a.test.ts"], spec_anchors: [], spec_contributions: [], review_status: "pending", review_generation: 0,
});

/** T1 armed for attestation, as `helper orchestration attest` leaves it. */
const attestedTask = (): Task => {
  const command = armImplementationAttestation(pendingTask(), { executing: false });
  if (!command.ok) throw new Error(`fixture attestation refused: ${command.error.kind}`);
  return command.value.task;
};

const obligationKinds = (task: Task): readonly ProofObligation["kind"][] =>
  (task.proof?.obligations ?? []).map(({ kind }) => kind);

const ATTESTED_KINDS: readonly ProofObligation["kind"][] = ["attempt-scope-attested", "declared-artifact-attested"];

describe("returnToRevalidation of an attested Task", () => {
  it("ends attestation mode, so the reopened Task's dispatch no longer forbids changes", () => {
    const attested = attestedTask();
    expect(obligationKinds(attested).some((kind) => ATTESTED_KINDS.includes(kind))).toBe(true);
    const before = deriveTaskImplementationDispatch(attested, undefined);
    expect(before.kind === "dispatch" && before.dispatch.promptAppendix).toContain("LOOM_IMPLEMENTATION_ATTESTATION_CONTEXT");

    const reopened = returnToRevalidation(attested, redThenGreenScope(undefined, []));
    expect(reopened.implementation_attestation).toBeUndefined();
    expect(obligationKinds(reopened).some((kind) => ATTESTED_KINDS.includes(kind))).toBe(false);
    const after = deriveTaskImplementationDispatch(reopened, undefined);
    expect(after.kind).toBe("dispatch");
    if (after.kind === "dispatch") expect(after.dispatch.promptAppendix ?? "").not.toContain("LOOM_IMPLEMENTATION_ATTESTATION_CONTEXT");
  });

  it("derives exactly the agent's normal pending Proof under the policy attest replaced", () => {
    const attested = attestedTask();
    const reopened = returnToRevalidation(attested, redThenGreenScope(undefined, []));
    expect(reopened.proof).toEqual(derivePendingTaskProof({
      verificationPolicy: taskVerificationPolicy(pendingTask()),
      declaredArtifacts: attested.file_list ?? [],
      declaredArtifactExpectation: taskArtifactExpectation({ agent: attested.agent }),
      redThenGreen: redThenGreenEra(undefined),
    }));
    // The Task owed new tests before it was armed, so it owes them again.
    expect(obligationKinds(attested)).not.toContain("new-tests");
    expect(obligationKinds(reopened)).toContain("regression-test-pass");
    expect(obligationKinds(reopened)).toContain("new-tests");
    expect(obligationKinds(reopened)).toContain("declared-artifact-changed");
  });

  it("restores the policy attest replaced and marks the Task for revalidation at a new Review Generation", () => {
    const attested = attestedTask();
    const reopened = returnToRevalidation(attested, redThenGreenScope(undefined, []));
    expect(taskVerificationPolicy(reopened)).toEqual(taskVerificationPolicy(pendingTask()));
    expect(reopened).toMatchObject({ status: "pending", revalidation_required: true, review_generation: 1 });
    expect(reopened.proof?.state).toBe("pending");
  });

  it("leaves a Task that was never attested exactly as before", () => {
    const task = pendingTask();
    const reopened = returnToRevalidation(task, redThenGreenScope(undefined, []));
    expect(reopened.proof).toEqual(task.proof);
    expect(reopened.implementation_attestation).toBeUndefined();
  });
});
