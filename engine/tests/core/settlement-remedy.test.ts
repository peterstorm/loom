/**
 * ADR-0130 (loom#332 C3): every settlement that spends an attempt names what
 * follows; running out of attempts names the fix and the exact remediation.
 */

import { describe, expect, it } from "vitest";
import { agentFault, environmentFault, environmentFaultFix, type AttemptFault } from "../../src/core/attempt-fault";
import {
  createImplementationAttemptAuthority,
  observedByteScope,
  settleImplementationAttempt,
  type ImplementationAttemptSettlementReceipt,
} from "../../src/core/implementation-completion";
import { TRUSTED_LEDGER_ONLY_POLICY, derivePendingTaskProof } from "../../src/core/proof-obligations";
import { reportSettlement, settlementRemedy, type SettledTransition } from "../../src/core/settlement-remedy";
import { value } from "../fixtures/parse-result";
import { observedEvidence } from "../fixtures/task-lifecycle";

const proof = () => derivePendingTaskProof({ declaredArtifactExpectation: "changed", newTestsRequired: false, declaredArtifacts: [] });

const authority = (semanticAttempt: 1 | 2, step: number) => value(createImplementationAttemptAuthority({
  taskId: "T1",
  wave: 1,
  semanticAttempt,
  reservationId: `remedy-${step}`,
  headSha: "a".repeat(40),
  reservedAt: `2026-09-01T00:00:${String(step).padStart(2, "0")}.000Z`,
  taskScopeBaseline: [],
  dirtySetBaseline: [],
}));

const faultObservation = (fault: AttemptFault, step: number) => {
  const observedAt = `2026-09-01T00:01:${String(step).padStart(2, "0")}.000Z`;
  return fault.party === "agent"
    ? { schemaVersion: 1, kind: "implementation-agent-fault", observedAt, fault }
    : { schemaVersion: 1, kind: "implementation-observation-unavailable", observedAt, failure: { kind: "observation-unavailable", fault } };
};

const completed = (taskCompleted: boolean, step: number) => ({
  schemaVersion: 1,
  kind: "implementation-observed",
  observedAt: `2026-09-01T00:01:${String(step).padStart(2, "0")}.000Z`,
  evidence: observedEvidence({
    taskCompleted,
    testResult: { verdict: "trusted-pass" },
    filesModified: [],
    newTestsWritten: false,
    newTestEvidence: "waived",
  }),
  proofEvaluationPolicy: TRUSTED_LEDGER_ONLY_POLICY,
});

function settle(
  history: readonly ImplementationAttemptSettlementReceipt[],
  semanticAttempt: 1 | 2,
  step: number,
  observation: unknown,
): SettledTransition {
  const attempt = authority(semanticAttempt, step);
  const result = settleImplementationAttempt({
    id: "T1",
    status: "pending",
    proof: proof(),
    active_implementation_attempt: attempt,
    implementation_attempt_history: history,
  }, attempt, attempt, observation, observedByteScope([]));
  if (!result.ok || result.value.kind === "ignored") throw new Error(`settlement fixture failed: ${JSON.stringify(result)}`);
  return result.value;
}

const TRANSCRIPT = environmentFault("transcript-unavailable", "no resolvable transcript path");
const remediateCommand = (receiptId: string) =>
  `helper orchestration remediate --task 'T1' --receipt '${receiptId}' --reason '<why a fresh attempt is now sanctioned>'`;

describe("settlementRemedy", () => {
  it("names nothing after an implemented settlement or a judged retry: the lineage simply goes on", () => {
    expect(settlementRemedy("T1", settle([], 1, 1, completed(true, 1)))).toBeNull();
    expect(settlementRemedy("T1", settle([], 1, 2, completed(false, 2)))).toBeNull();
  });

  it("counts down the environment blocks below the cap and names the fix for each recorded fault", () => {
    const first = settle([], 1, 1, faultObservation(TRANSCRIPT, 1));
    expect(settlementRemedy("T1", first)).toBe(
      "T1 may be dispatched again; 2 more consecutive environment block(s) escalate it. " +
      `If the block persists, fix transcript-unavailable: ${environmentFaultFix("transcript-unavailable")}`,
    );
    const second = settle([first.receipt], 1, 2, faultObservation(TRANSCRIPT, 2));
    expect(settlementRemedy("T1", second)).toContain("T1 may be dispatched again; 1 more consecutive environment block(s) escalate it");
  });

  it("at the cap names the Task escalated, each fault's fix, and the exact remediate command", () => {
    const blocks: ImplementationAttemptSettlementReceipt[] = [];
    let last: SettledTransition | undefined;
    for (const step of [1, 2, 3]) {
      last = settle(blocks, 1, step, faultObservation(TRANSCRIPT, step));
      blocks.push(last.receipt);
    }
    expect(last).toMatchObject({ kind: "infrastructure-blocked", environmentBlocks: { kind: "cap-reached" } });
    expect(settlementRemedy("T1", last!)).toBe(
      "T1 is escalated: after fixing each environment fault " +
      `(transcript-unavailable: ${environmentFaultFix("transcript-unavailable")}), remediate it: ${remediateCommand(last!.receipt.receiptId)}`,
    );
  });

  it("names an agent fault's consumed attempt, and its escalation's remediate command on attempt 2", () => {
    const fault = agentFault("malformed-tool-call", "messages[1].content[0].arguments must be an object");
    const retry = settle([], 1, 1, faultObservation(fault, 1));
    expect(settlementRemedy("T1", retry))
      .toBe("the agent's own fault consumed semantic attempt 1 of T1; its retry's appendix names the fault");
    const escalation = settle([retry.receipt], 2, 2, faultObservation(fault, 2));
    expect(escalation).toMatchObject({ kind: "escalation-required", basis: "agent-fault" });
    expect(settlementRemedy("T1", escalation))
      .toBe(`T1 is escalated: after fixing the cause, remediate it: ${remediateCommand(escalation.receipt.receiptId)}`);
  });

  it("reports the settlement and its remedy as one sentence pair", () => {
    const blocked = settle([], 1, 1, faultObservation(TRANSCRIPT, 1));
    expect(reportSettlement("T1", blocked)).toBe(
      "infrastructure-blocked: implementation-observation-unavailable (transcript-unavailable: no resolvable transcript path); " +
      `environment block 1 of 3 on semantic attempt 1. ${settlementRemedy("T1", blocked)}`,
    );
    expect(reportSettlement("T1", settle([], 1, 2, completed(true, 2)))).toBe("implemented");
  });
});
