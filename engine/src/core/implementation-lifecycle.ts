import type { Task } from "../types";
import {
  createEscalationRemediationReceipt,
  type EscalationRemediatedSettlementReceipt,
  type ImplementationAuthorityDigest,
  type ImplementationSettlementReceiptId,
} from "./implementation-completion";
import {
  deriveImplementationAttestationContext,
  deriveImplementationRetryDisposition,
  type ImplementationRetryDisposition,
} from "./implementation-retry";
import { enterAttestation, isAttesting, leaveAttestation, type LeftAttestation } from "./attestation-mode";
import type { RedThenGreenScope } from "./proof-obligations";
import { taskRolePolicy } from "./distill-task";
import { canonicalJson } from "./review-packet";
import { sha256Hex } from "./digest";

export type AttestationPlan = Readonly<{
  taskId: string;
  obligations: readonly string[];
  attestationProofDigest: string;
  promptAppendix: string;
}>;

export type AttestationCommand = Readonly<{
  task: Task;
  plan: AttestationPlan;
}>;

export type ImplementationLifecycleError =
  | Readonly<{ kind: "task-not-pending"; taskId: string; status: Task["status"] }>
  | Readonly<{ kind: "live-attempt"; taskId: string; operation: "attestation" | "remediation" }>
  | Readonly<{ kind: "invalid-lineage"; taskId: string; errors: readonly string[] }>
  | Readonly<{ kind: "terminal-escalation"; taskId: string }>
  | Readonly<{ kind: "already-attested"; taskId: string }>
  | Readonly<{ kind: "distill-task-not-attestable"; taskId: string }>
  /** A tests-only reopening is in force (ADR-0093): it owes changed test files, attestation owes none. */
  /** A Task under a reopen scope, tests-only (ADR-0093) or comments-only (ADR-0149). */
  | Readonly<{ kind: "tests-only-not-attestable"; taskId: string }>
  | Readonly<{ kind: "proof-already-satisfied"; taskId: string }>
  | Readonly<{ kind: "attestation-context-invalid"; taskId: string; detail: string }>
  | Readonly<{ kind: "task-already-settled"; taskId: string; status: "completed" | "implemented" }>
  | Readonly<{
      kind: "not-escalated";
      taskId: string;
      disposition: Extract<ImplementationRetryDisposition, { kind: "initial" | "retry" }>["kind"];
    }>
  | Readonly<{ kind: "terminal-receipt-mismatch"; taskId: string; expected: string; received: string }>
  | Readonly<{ kind: "terminal-receipt-missing"; taskId: string; receiptId: string }>
  | Readonly<{ kind: "remediation-receipt-invalid"; taskId: string; errors: readonly string[] }>;

type LifecycleResult<T> =
  | Readonly<{ ok: true; value: T }>
  | Readonly<{ ok: false; error: ImplementationLifecycleError }>;

const lifecycleFailure = (error: ImplementationLifecycleError): Readonly<{ ok: false; error: ImplementationLifecycleError }> =>
  Object.freeze({ ok: false, error: Object.freeze(error) });

/** Pure aggregate command: eligibility, rewritten Task and audit plan are one result. */
export function armImplementationAttestation(
  task: Task,
  input: Readonly<{ executing: boolean }>,
): LifecycleResult<AttestationCommand> {
  // A Distill Task's Proof is `behaviour-preserved`; attestation would rewrite
  // it into a state the State File refuses to load (ADR-0068).
  if (!taskRolePolicy(task).attestable) return lifecycleFailure({ kind: "distill-task-not-attestable", taskId: task.id });
  if (task.reopen_scope !== undefined) return lifecycleFailure({ kind: "tests-only-not-attestable", taskId: task.id });
  if (task.status !== "pending") {
    return lifecycleFailure({ kind: "task-not-pending", taskId: task.id, status: task.status });
  }
  if (task.active_implementation_attempt !== undefined || task.reserved_at !== undefined || input.executing) {
    return lifecycleFailure({ kind: "live-attempt", taskId: task.id, operation: "attestation" });
  }
  // Reads the lineage's kind only; the stamp shapes nothing but a retry appendix.
  const disposition = deriveImplementationRetryDisposition(task, undefined);
  if (disposition.kind === "invalid") {
    return lifecycleFailure({ kind: "invalid-lineage", taskId: task.id, errors: Object.freeze([...disposition.errors]) });
  }
  if (disposition.kind === "escalated") {
    return lifecycleFailure({ kind: "terminal-escalation", taskId: task.id });
  }
  if (isAttesting(task)) {
    return lifecycleFailure({ kind: "already-attested", taskId: task.id });
  }
  if (task.proof.state === "satisfied") {
    return lifecycleFailure({ kind: "proof-already-satisfied", taskId: task.id });
  }
  const { task: rewritten, proof } = enterAttestation(task);
  const context = deriveImplementationAttestationContext(rewritten);
  if (!context.ok) {
    return lifecycleFailure({ kind: "attestation-context-invalid", taskId: task.id, detail: context.error });
  }
  return Object.freeze({
    ok: true,
    value: Object.freeze({
      task: rewritten,
      plan: Object.freeze({
        taskId: task.id,
        obligations: Object.freeze(proof.obligations.map((obligation) =>
          "artifact" in obligation ? `${obligation.kind}:${obligation.artifact}` : obligation.kind)),
        attestationProofDigest: context.context.attestationProofDigest,
        promptAppendix: context.promptAppendix,
      }),
    }),
  });
}

export type RemediationPlan = Readonly<{
  taskId: string;
  terminalReceiptId: ImplementationSettlementReceiptId;
  terminalAuthorityDigest: ImplementationAuthorityDigest;
  failureKinds: readonly [string, ...string[]];
}>;

function escalationRemediationPlan(
  task: Task,
  input: Readonly<{ executing: boolean; terminalReceiptId: string }>,
): LifecycleResult<RemediationPlan> {
  if (task.status === "completed" || task.status === "implemented") {
    return lifecycleFailure({ kind: "task-already-settled", taskId: task.id, status: task.status });
  }
  if (task.active_implementation_attempt !== undefined || task.reserved_at !== undefined || input.executing) {
    return lifecycleFailure({ kind: "live-attempt", taskId: task.id, operation: "remediation" });
  }
  // Reads the lineage's kind and terminal receipt only; the stamp shapes nothing but a retry appendix.
  const disposition = deriveImplementationRetryDisposition(task, undefined);
  if (disposition.kind === "invalid") {
    return lifecycleFailure({ kind: "invalid-lineage", taskId: task.id, errors: Object.freeze([...disposition.errors]) });
  }
  if (disposition.kind !== "escalated") {
    return lifecycleFailure({ kind: "not-escalated", taskId: task.id, disposition: disposition.kind });
  }
  if (disposition.receiptId !== input.terminalReceiptId) {
    return lifecycleFailure({
      kind: "terminal-receipt-mismatch",
      taskId: task.id,
      expected: disposition.receiptId,
      received: input.terminalReceiptId,
    });
  }
  const terminal = (task.implementation_attempt_history ?? [])
    .find((receipt) => receipt.receiptId === input.terminalReceiptId);
  if (terminal === undefined) {
    return lifecycleFailure({ kind: "terminal-receipt-missing", taskId: task.id, receiptId: input.terminalReceiptId });
  }
  return Object.freeze({
    ok: true,
    value: Object.freeze({
      taskId: task.id,
      terminalReceiptId: disposition.receiptId,
      terminalAuthorityDigest: terminal.authorityDigest,
      failureKinds: disposition.failureKinds,
    }),
  });
}

export type EscalationRemediationCommand = Readonly<{
  task: Task;
  plan: RemediationPlan;
  receipt: EscalationRemediatedSettlementReceipt;
  /** What ending attestation mode did, or null when the escalated Task was not armed. */
  leftAttestation: LeftAttestation | null;
}>;

/**
 * Pure aggregate command: terminal eligibility, exact receipt and updated Task
 * are inseparable. An armed Task leaves attestation mode (ADR-0188), as an
 * escalation ends a reopen scope: an attestation that escalated did not prove
 * the bytes, and an attempt that may change nothing cannot repair them.
 * `scope` is the graph's, from which the Task's fresh Proof is derived.
 */
export function remediateImplementationEscalation(
  task: Task,
  input: Readonly<{ executing: boolean; terminalReceiptId: string; observedAt: string; scope: RedThenGreenScope }>,
): LifecycleResult<EscalationRemediationCommand> {
  const plan = escalationRemediationPlan(task, input);
  if (!plan.ok) return plan;
  const reservationId = `remediation-${sha256Hex(canonicalJson({
    kind: "escalation-remediation",
    taskId: task.id,
    terminalReceiptId: input.terminalReceiptId,
    observedAt: input.observedAt,
  }))}`;
  const receipt = createEscalationRemediationReceipt({
    taskId: task.id,
    reservationId,
    authorityDigest: plan.value.terminalAuthorityDigest,
    observedAt: input.observedAt,
    failureKinds: plan.value.failureKinds,
  });
  if (!receipt.ok) {
    return lifecycleFailure({
      kind: "remediation-receipt-invalid",
      taskId: task.id,
      errors: Object.freeze([...receipt.error.errors]),
    });
  }
  const exit = leaveAttestation(task, input.scope);
  return Object.freeze({
    ok: true,
    value: Object.freeze({
      task: Object.freeze({
        ...exit.task,
        implementation_attempt_history: Object.freeze([
          ...(task.implementation_attempt_history ?? []),
          receipt.value,
        ]),
      }),
      plan: plan.value,
      receipt: receipt.value,
      leftAttestation: exit.left,
    }),
  });
}
