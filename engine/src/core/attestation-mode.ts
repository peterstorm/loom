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
 * remediated escalation. Pure.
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

/** A Task that left attestation mode, and whether the policy `attest` replaced is back or was never recorded. */
export type LeftAttestation = Readonly<{ taskId: string; policy: "restored" | "unrecorded" }>;

/** The Task outside attestation mode, and what leaving it did: null for a Task that was not in it, which is returned as it is. */
export type AttestationExit = Readonly<{ task: Task; left: LeftAttestation | null }>;

/**
 * An armed Task back as one that owes a normal attempt: pending under
 * `policyOutsideAttestation` and the fresh Proof it derives, and awaiting
 * revalidation, so no evidence of the attesting attempts is carried into it.
 * Its attempt history and the retry it is owed stay.
 */
export function leaveAttestation(task: Task, scope: RedThenGreenScope): AttestationExit {
  if (!isAttesting(task)) return Object.freeze({ task, left: null });
  const { implementation_attestation: _ended, attestation_replaced_policy: replaced, ...rest } = task;
  const outside: Task = { ...rest, verification_policy: serializeVerificationPolicy(policyOutsideAttestation(task)) };
  return Object.freeze({
    task: Object.freeze({ ...outside, status: "pending", proof: pendingProofUnder(outside, scope), revalidation_required: true }),
    left: Object.freeze({ taskId: task.id, policy: replaced === undefined ? "unrecorded" : "restored" }),
  });
}

/** What leaving did to each Task an operation took out of the mode. */
export const leftAttestations = (exits: readonly AttestationExit[]): readonly LeftAttestation[] =>
  Object.freeze(exits.flatMap(({ left }) => (left === null ? [] : [left])));

/** One operator line per kind of exit: which Tasks left the mode, and what each owes now. Nothing when none did. */
export function leftAttestationNote(left: readonly LeftAttestation[]): string {
  const named = (policy: LeftAttestation["policy"]) => left.filter((exit) => exit.policy === policy).map(({ taskId }) => taskId);
  const restored = named("restored");
  const unrecorded = named("unrecorded");
  return [
    ...(restored.length === 0 ? [] : [`Left attestation mode: ${restored.join(", ")}. The verification policy attest replaced is back, and a normal ` +
      "attempt is owed under it. If the files already carry the finished work when that attempt is due, arm attest again instead.\n"]),
    ...(unrecorded.length === 0 ? [] : [`Left attestation mode: ${unrecorded.join(", ")}. The engine that armed it did not record the verification ` +
      "policy it replaced, so new tests stay waived and no red-then-green order is owed. Check by hand that the next attempt brings the tests its change needs.\n"]),
  ].join("");
}
