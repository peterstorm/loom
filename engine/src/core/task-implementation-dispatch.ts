import type { Task, TaskGraph, WaveImplementationDispatch } from "../types";
import {
  deriveImplementationAttestationContext,
  deriveImplementationRetryDisposition,
  type ImplementationEscalationCause,
} from "./implementation-retry";
import type { ReceiptFault } from "./attempt-fault";
import { distillPromptAppendix, taskRolePolicy } from "./distill-task";
import { canonicalRecord, type NonEmpty } from "./orchestration-contract";
import { declaredDeletions, retainedFiles } from "./declared-deletions";
import { frozenRedThenGreenEra, testsOnlyPassProof } from "./proof-obligations";
import { reopenScopeDispatchAppendix, testSupportFilesOf } from "./reopen-scope";
import { taskVerificationPolicy } from "./verification-policy";

/** What a dispatch reads of the TaskGraph besides its Task: the frozen export bindings and verification manifest. */
export type DispatchGraph = Readonly<Pick<TaskGraph, "export_bindings" | "verification_manifest">>;

export type TaskImplementationDispatchDerivation =
  | Readonly<{ kind: "dispatch"; dispatch: WaveImplementationDispatch }>
  | Readonly<{
      kind: "escalated";
      cause: ImplementationEscalationCause;
      receiptId: string;
      failureKinds: NonEmpty<string>;
      fault: ReceiptFault;
    }>
  | Readonly<{ kind: "invalid-retry"; errors: NonEmpty<string> }>
  | Readonly<{ kind: "invalid-attestation"; error: string }>;

/**
 * The ONE derivation of what implementation dispatch a Task is owed, from its
 * protected settlement history: status projects it into the Wave recovery and
 * the implementation brief renders exactly it, so a rendered brief always
 * carries the appendix the spawn gate will authorize.
 *
 * Attestation Tasks bind their dispatch to the engine-derived attestation
 * context (digest over the stored attested obligation set + policy). The load
 * boundary proved mode/obligations/policy lockstep, so derivation can only
 * fail on an in-memory graph; either way no dispatch a child could not legally
 * be admitted on is emitted.
 *
 * A Distill Task's dispatch carries the fixed distill appendix (ADR-0068),
 * which the spawn gate binds as well. A Task reopened for tests only carries
 * the tests-only appendix (ADR-0093): what its Proof owes and which files are
 * off limits. The appendices follow the retry context in one order:
 * attestation, then distill, then tests-only. The State File never holds two
 * of them on one Task.
 *
 * `graph` is the TaskGraph that holds the Task (`DispatchGraph`), so every
 * surface that derives a dispatch reads the same two frozen facts: the export
 * bindings a retry appendix measures its predecessor's contract violations
 * against (the spawn gate reads them too), and the Test-File Classification
 * that says which of a reopened Task's files are Test Support Files (ADR-0152).
 */
export function deriveTaskImplementationDispatch(
  task: Task,
  graph: DispatchGraph,
): TaskImplementationDispatchDerivation {
  const disposition = deriveImplementationRetryDisposition(task, graph.export_bindings);
  if (disposition.kind === "invalid") return canonicalRecord({ kind: "invalid-retry" as const, errors: disposition.errors });
  if (disposition.kind === "escalated") {
    return canonicalRecord({
      kind: "escalated" as const,
      cause: disposition.cause,
      receiptId: disposition.receiptId,
      failureKinds: disposition.failureKinds,
      fault: disposition.fault,
    });
  }
  const appendices: string[] = [];
  if (task.implementation_attestation === true) {
    const attestation = deriveImplementationAttestationContext(task);
    if (!attestation.ok) return canonicalRecord({ kind: "invalid-attestation" as const, error: attestation.error });
    appendices.push(attestation.promptAppendix);
  }
  if (taskRolePolicy(task).dispatchAppendix === "distill") appendices.push(distillPromptAppendix(task));
  if (task.reopen_scope !== undefined) {
    const support = testSupportFilesOf(task.file_list ?? [], frozenRedThenGreenEra(graph.verification_manifest));
    // The section names files the attempt may change; one it deletes is not among them.
    const supportFiles = retainedFiles(support, declaredDeletions(task));
    appendices.push(reopenScopeDispatchAppendix(task.reopen_scope, testsOnlyPassProof(taskVerificationPolicy(task)), supportFiles));
  }
  const dispatch: WaveImplementationDispatch = disposition.kind === "initial"
    ? canonicalRecord({
        kind: "initial-implementation",
        taskId: task.id,
        semanticAttempt: 1,
        promptAppendix: appendices.length === 0 ? null : appendices.join("\n"),
      })
    : canonicalRecord({
        kind: "retry-implementation",
        taskId: task.id,
        semanticAttempt: 2,
        promptAppendix: [disposition.promptAppendix, ...appendices].join("\n"),
      });
  return canonicalRecord({ kind: "dispatch" as const, dispatch });
}
