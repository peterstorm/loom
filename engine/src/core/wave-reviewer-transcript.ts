/**
 * How one captured Wave reviewer transcript resolves against its Task's current
 * Review Packet, under the protocol the request was ISSUED with, and whether
 * that resolution counts as accepted packet evidence. Pure: the program volume
 * reads the captured bytes and the issued protocol; this decides.
 */
import type { Task } from "../types";
import {
  applyReviewResolution,
  constrainReviewResolutionToScope,
  parseReviewerEvidence,
  resolveIssuedTaskReviewFindings,
  resolveTaskReviewFindings,
  type IssuedWaveReviewerProtocol,
  type ReviewResolution,
} from "./review-output";
import { notAssessedFindingIds } from "./prior-assessment-ledger";

export function resolveWaveReviewerTranscript(
  task: Task, agent: string, bytes: Uint8Array, protocol: IssuedWaveReviewerProtocol,
) {
  if (protocol.subject.taskId !== task.id || protocol.request.role !== agent ||
      task.review_run?.packet_id !== protocol.subject.packetId ||
      (task.review_generation ?? 0) !== protocol.subject.generation) {
    return { kind: "ignored-stale" as const, agent, message: "issued reviewer protocol differs from the current Task Review Packet" };
  }
  if (protocol.protocolVersion === 1) {
    const admitted = parseReviewerEvidence(protocol, bytes);
    // Only genuinely issued v1 may retain its original diagnostic/retry bytes.
    // Authority failure is never an invitation to the historical parser.
    if (admitted.ok || admitted.error.code === "legacy-evidence-failed") {
      return constrainReviewResolutionToScope(resolveTaskReviewFindings(
        Buffer.from(bytes).toString("utf8"), agent, task.review_run, task.review_generation,
      ), protocol.subject.scope);
    }
  }
  return resolveIssuedTaskReviewFindings(protocol, bytes);
}

/** Whether applying an agent's resolution to `task` recorded its packet evidence, including as the final valid slot that closes the roster. */
function evidenceAccepted(task: Task, applied: Task, agent: string): boolean {
  return applied.review_run?.evidence.some((evidence) => evidence.agent === agent) === true ||
    // A final valid slot closes the roster and `finalizeReviewRun` removes the
    // packet entirely. That terminal transition is acceptance, not rejection.
    (task.review_run !== undefined && applied.review_run === undefined &&
      applied.review_error === undefined && applied.review_status !== "evidence_capture_failed");
}

/** Why a captured attempt did NOT produce accepted packet evidence, or `null`
 *  when it did (including the final valid slot that closes the roster). */
export function reviewerRejectionReason(
  task: Task, agent: string, bytes: Uint8Array, protocol: IssuedWaveReviewerProtocol,
): string | null {
  const resolution = resolveWaveReviewerTranscript(task, agent, bytes, protocol);
  if (resolution.kind === "evidence-failed" || resolution.kind === "ignored-stale") return resolution.message;
  const slot = task.review_run?.slot_authority?.find((candidate) => candidate.agent === agent);
  const applied = applyReviewResolution(task, resolution, slot);
  if (evidenceAccepted(task, applied, agent)) return null;
  return applied.review_error ?? "attempt did not produce accepted packet evidence";
}

/**
 * The prior Finding IDs an accepted Wave reviewer payload left unassessed, which
 * the engine recorded as `not_assessed` (ADR-0110); empty when the evidence
 * was not accepted or assessed every issued ID. Only a final attempt can be
 * accepted with an omission (ADR-0126). What admission defaulted, so
 * the shell can report it the moment it happens.
 */
export function acceptedNotAssessedPriorFindings(task: Task, agent: string, resolution: ReviewResolution, applied: Task): readonly string[] {
  return resolution.kind === "bound-findings" && evidenceAccepted(task, applied, agent)
    ? notAssessedFindingIds(resolution.bound.priorAssessments)
    : [];
}
