/**
 * Attestation mode (`helper orchestration attest`): how a Task enters it and
 * the one way it leaves (ADR-0188).
 *
 * Entering replaces the Task's verification policy with one that waives new
 * tests, because the attesting agent may write nothing (ADR-0085). The policy
 * it replaced is recorded on the Task (`attestation_replaced_policy`), and
 * leaving puts it back. Without the record, `attest` followed by any exit
 * would be a way out of the new tests and the red-then-green order the Task
 * owes.
 *
 * Every exit goes through here: a revalidation (`returnToRevalidation`), a
 * dependency the Task gains (`add-task --before`, `add-dependency`) and a
 * remediated escalation. Each of those operations prints
 * `attestationExitNote` over the Tasks before and after it. Pure.
 */

import { derivePendingTaskProof, type PendingTaskProof, type RedThenGreenScope } from "./proof-obligations";
import { pendingProofUnder } from "./task-pending-proof";
import { serializeVerificationPolicy, taskVerificationPolicy, type VerificationPolicy } from "./verification-policy";
import type { Task } from "../types";

const ATTESTATION_VERIFICATION_POLICY: VerificationPolicy = Object.freeze({
  regression: Object.freeze({ kind: "required" }),
  newTests: Object.freeze({ kind: "waived", reason: "existing-tests-sufficient" }),
});

export const isAttesting = (task: Pick<Task, "implementation_attestation">): boolean => task.implementation_attestation === true;

/** The Task in attestation mode, with the policy it replaced recorded on it, and the attested Proof its next attempt owes. */
export function enterAttestation(task: Task): Readonly<{ task: Task; proof: PendingTaskProof }> {
  const proof = derivePendingTaskProof({
    verificationPolicy: ATTESTATION_VERIFICATION_POLICY,
    declaredArtifacts: task.file_list ?? [],
    declaredArtifactExpectation: "attested",
  });
  return Object.freeze({
    proof,
    task: Object.freeze({
      ...task,
      status: "pending",
      implementation_attestation: true,
      attestation_replaced_policy: serializeVerificationPolicy(taskVerificationPolicy(task)),
      verification_policy: serializeVerificationPolicy(ATTESTATION_VERIFICATION_POLICY),
      new_tests_required: undefined,
      proof,
      revalidation_required: undefined,
    }),
  });
}

/**
 * The policy `task` is judged under once it is outside attestation mode: the
 * one `attest` replaced, or the Task's own when it is in no such mode. A Task
 * armed by an engine that recorded none keeps the attestation's: what it
 * replaced is lost.
 */
export const policyOutsideAttestation = (task: Task): VerificationPolicy =>
  taskVerificationPolicy(task.attestation_replaced_policy === undefined ? task : { verification_policy: task.attestation_replaced_policy });

/**
 * An armed Task back as one that owes a normal attempt: pending under
 * `policyOutsideAttestation` and the fresh Proof it derives, and awaiting
 * revalidation, so no evidence of the attesting attempts is carried into it.
 * Its attempt history and the retry it is owed stay. A Task outside the mode
 * is returned as it is.
 */
export function leaveAttestation(task: Task, scope: RedThenGreenScope): Task {
  if (!isAttesting(task)) return task;
  const { implementation_attestation: _ended, attestation_replaced_policy: _replaced, ...rest } = task;
  const outside: Task = { ...rest, verification_policy: serializeVerificationPolicy(policyOutsideAttestation(task)) };
  return Object.freeze({ ...outside, status: "pending", proof: pendingProofUnder(outside, scope), revalidation_required: true });
}

/**
 * What an operator is told of the Tasks that left attestation mode between
 * `before` and `after`, the Tasks around one operation: one line for those
 * whose replaced policy is back, one for those whose arming engine never
 * recorded it, so their new tests stay waived. Nothing when none left. Read
 * from the Tasks themselves, so an operation that ends the mode through a
 * shared transition reports it without passing anything along.
 */
export function attestationExitNote(before: readonly Task[], after: readonly Task[]): string {
  const attestingAfter = new Set(after.filter(isAttesting).map(({ id }) => id));
  const left = before.filter((task) => isAttesting(task) && !attestingAfter.has(task.id));
  const line = (tasks: readonly Task[], outcome: string): string =>
    tasks.length === 0 ? "" : `Left attestation mode: ${tasks.map(({ id }) => id).join(", ")}. ${outcome}\n`;
  return line(
    left.filter((task) => task.attestation_replaced_policy !== undefined),
    "The verification policy attest replaced is back. If the files already carry the finished work when the next attempt is due, arm attest again instead.",
  ) + line(
    left.filter((task) => task.attestation_replaced_policy === undefined),
    "The engine that armed it did not record the verification policy it replaced, so new tests stay waived and no red-then-green order is owed. " +
      "Check by hand that the next attempt brings the tests its change needs.",
  );
}
