/**
 * The Change Gate side of a remediation start (ADR-0163). Suites about the
 * rest of remediation spread `ALLOWED_GATE` into the start; a suite that goes
 * through the CLI runs the real gate with `recordGateAnswer`, whose receipt
 * lands where the child process looks for it.
 */

import type { GateException } from "../../src/core/gate-exception";
import type { RemediationGateEvidence } from "../../src/core/remediation-gate";
import { createChangeCheckHandler } from "../../src/handlers/helpers/change-check";
import type { ObserveRemediationGate } from "../../src/orchestration/change-gate-evidence";
import type { HookResult } from "../../src/types";

export const GATE_RECEIPT: Extract<RemediationGateEvidence, { kind: "receipt" }> = Object.freeze({
  kind: "receipt", base: "a".repeat(40), digest: "b".repeat(64), mode: "fix", startedAt: "2026-12-22T00:00:00.000Z", exceptions: [],
});

export const GATE_EVIDENCE: RemediationGateEvidence = GATE_RECEIPT;

const NO_EXCEPTIONS: readonly GateException[] = Object.freeze([]);
const allow: ObserveRemediationGate = () => ({ ok: true, value: GATE_EVIDENCE });

export const ALLOWED_GATE = Object.freeze({ changeGateExceptions: NO_EXCEPTIONS, observeGate: allow });

/** Run the real gate over what differs from HEAD in `repository`, as an operator would before `start remediation`. */
export const recordGateAnswer = (repository: string, receipts?: string): Promise<HookResult> =>
  Promise.resolve(createChangeCheckHandler({
    cwd: () => repository, write: () => {}, ...(receipts === undefined ? {} : { receiptDirectory: () => receipts }),
  })("", ["--base", "HEAD"]));
