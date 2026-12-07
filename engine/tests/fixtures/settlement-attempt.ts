/**
 * Builders for one implementation attempt settled through the Oracle
 * (`settleImplementationAttempt`): a pending Proof, the attempt's authority,
 * and the raw observations a shell hands it. Shared by the suites that drive
 * settlement histories (the Environment Block Cap, the settlement remedy and
 * the retry lineage), so a change to the authority or observation shape is
 * made once.
 */

import type { AttemptFault } from "../../src/core/attempt-fault";
import {
  createImplementationAttemptAuthority,
  type ImplementationAttemptAuthority,
} from "../../src/core/implementation-completion";
import { TRUSTED_LEDGER_ONLY_POLICY, derivePendingTaskProof } from "../../src/core/proof-obligations";
import { value } from "./parse-result";
import { observedEvidence } from "./task-lifecycle";

/** A pending Proof that owes a changed declared-artifact set and no new tests. */
export const pendingProof = () => derivePendingTaskProof({
  declaredArtifactExpectation: "changed",
  newTestsRequired: false,
  declaredArtifacts: [],
});

/** The authority of one attempt at `semanticAttempt`, with empty baselines. */
export function attemptAuthority(
  semanticAttempt: 1 | 2,
  reservationId: string,
  reservedAt: string,
  taskId = "T1",
): ImplementationAttemptAuthority {
  return value(createImplementationAttemptAuthority({
    taskId,
    wave: 1,
    semanticAttempt,
    reservationId,
    headSha: "a".repeat(40),
    reservedAt,
    taskScopeBaseline: [],
    dirtySetBaseline: [],
  }));
}

/** An observed attempt with a trusted pass that did or did not complete its Task. */
export const observedImplementation = (observedAt: string, taskCompleted: boolean) => ({
  schemaVersion: 1,
  kind: "implementation-observed",
  observedAt,
  evidence: observedEvidence({
    taskCompleted,
    testResult: { verdict: "trusted-pass" },
    filesModified: [],
    newTestsWritten: false,
    newTestEvidence: "waived",
  }),
  proofEvaluationPolicy: TRUSTED_LEDGER_ONLY_POLICY,
});

/** The observation a shell settles an Attempt Fault on, by the fault's party (ADR-0130). */
export const faultObservation = (fault: AttemptFault, observedAt: string) =>
  fault.party === "agent"
    ? { schemaVersion: 1, kind: "implementation-agent-fault", observedAt, fault }
    : { schemaVersion: 1, kind: "implementation-observation-unavailable", observedAt, failure: { kind: "observation-unavailable", fault } };
