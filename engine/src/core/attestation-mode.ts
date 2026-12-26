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

/** The Task in attestation mode, the policy it had recorded, with the attested Proof its next attempt owes. */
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
 * The Task's fields outside attestation mode: the flag and the record gone,
 * and the policy `attest` replaced back in force. Its Proof is still the
 * attested one, so a caller derives a fresh one. A Task armed by an engine
 * that recorded no policy keeps the attestation's: what it replaced is lost.
 * A Task outside the mode is returned as it is.
 */
export function outsideAttestation(task: Task): Task {
  if (!isAttesting(task)) return task;
  const { implementation_attestation: _ended, attestation_replaced_policy: replaced, ...rest } = task;
  return replaced === undefined ? rest : { ...rest, verification_policy: replaced };
}

/**
 * An armed Task back as one that owes a normal attempt: outside attestation
 * mode, pending under a fresh Proof its own policy derives, and awaiting
 * revalidation, so no evidence of the attesting attempts is carried into it.
 * Its attempt history and the retry it is owed stay. A Task outside the mode
 * is returned as it is.
 */
export function leaveAttestation(task: Task, scope: RedThenGreenScope): Task {
  if (!isAttesting(task)) return task;
  const left = outsideAttestation(task);
  return Object.freeze({ ...left, status: "pending", proof: pendingProofUnder(left, scope), revalidation_required: true });
}

/** What an operator reads of the Tasks an operation took out of attestation mode, as one sentence line, or nothing. */
export const leftAttestationNote = (taskIds: readonly string[]): string => taskIds.length === 0
  ? ""
  : `${taskIds.join(", ")} left attestation mode and ${taskIds.length === 1 ? "owes" : "owe"} a normal attempt under the ` +
    "verification policy attest had replaced. If the files already carry the finished work when that attempt is due, " +
    "arm attest again instead of dispatching it.\n";
