import { enterAttestation } from "../../src/core/attestation-mode";
import { derivePendingTaskProof, evaluateProofObligations, TRUSTED_LEDGER_ONLY_POLICY } from "../../src/core/proof-obligations";
import {
  createImplementationAttemptAuthority,
  observedByteScope,
  settleImplementationAttempt,
  type ImplementationAttemptSettlementReceipt,
} from "../../src/core/implementation-completion";
import { labelledValue } from "./parse-result";
import type { Task } from "../../src/types";
import { observedEvidence, trustedPassEvidence } from "./task-lifecycle";

/**
 * The real settlement receipt of one failed semantic implementation attempt
 * (the Task did not complete), minted through the production settlement core
 * so retry/escalation derivations see authentic history. With `redNeverShown`
 * the Task also owed red-then-green (I6) and no run ever showed red.
 */
export function semanticAttemptReceipt(
  taskId: string,
  attemptNumber: 1 | 2,
  history: readonly ImplementationAttemptSettlementReceipt[],
  shortfall: "incomplete" | "redNeverShown" = "incomplete",
): ImplementationAttemptSettlementReceipt {
  const owesRed = shortfall === "redNeverShown";
  const authority = labelledValue("implementation settlement", createImplementationAttemptAuthority({
    taskId,
    wave: 1,
    semanticAttempt: attemptNumber,
    reservationId: `status-attempt-${attemptNumber}`,
    headSha: "a".repeat(40),
    reservedAt: `2026-09-01T00:00:0${attemptNumber}.000Z`,
    taskScopeBaseline: [],
    dirtySetBaseline: [],
  }));
  const result = settleImplementationAttempt({
    id: taskId,
    status: "pending",
    proof: derivePendingTaskProof({ declaredArtifactExpectation: "changed", newTestsRequired: owesRed, declaredArtifacts: [], ...(owesRed ? { redThenGreen: "owed-if-new-tests" as const } : {}) }),
    active_implementation_attempt: authority,
    implementation_attempt_history: history,
  }, authority, authority, {
    schemaVersion: 1,
    kind: "implementation-observed",
    observedAt: `2026-09-01T00:01:0${attemptNumber}.000Z`,
    evidence: observedEvidence({
      taskCompleted: false,
      testResult: { verdict: "trusted-pass" },
      filesModified: [],
      newTestsWritten: false,
      newTestEvidence: "waived",
      ...(owesRed ? { redThenGreen: { kind: "unproven" as const, gap: { kind: "red-missing" as const, untrustedOnly: false } } } : {}),
    }),
    proofEvaluationPolicy: TRUSTED_LEDGER_ONLY_POLICY,
  }, observedByteScope([]));
  if (!result.ok || result.value.kind === "ignored") throw new Error("implementation settlement fixture failed");
  return result.value.receipt;
}

/**
 * `task` settled while armed for attestation, as this engine leaves it
 * (`recorded`), or one before it recorded the policy `attest` replaces.
 */
export function settledByAttestation(task: Task, status: "implemented" | "completed", replacedPolicy: "recorded" | "unrecorded"): Task {
  const { task: armed, proof } = enterAttestation(task);
  const { attestation_replaced_policy: replaced, ...rest } = armed;
  const evaluated = evaluateProofObligations(proof.obligations, trustedPassEvidence([]));
  return {
    ...rest, status, proof: evaluated,
    ...(replacedPolicy === "recorded" ? { attestation_replaced_policy: replaced } : {}),
  } as Task;
}
