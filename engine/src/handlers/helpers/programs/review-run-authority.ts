/**
 * What the registration of a review run says of its reviews (ADR-0195): what Loom
 * decided about an answer, and which runs it carried reviews from. A standalone
 * review keeps that decision in its checkpoint. A Wave Gate keeps it in the Task
 * graph, which moves on, so an answer of a gate that is not done is put to its
 * admission again.
 */
import { boundedThrownCause } from '../../../core/orchestration-contract';
import { failure, success, type DomainResult } from '../../../core/orchestration-contract/identity';
import { isRecord } from '../../../core/plain-record';
import { standaloneAdmissions, type ReviewAdmission } from '../../../core/review-comparison';
import { resolveIssuedTaskReviewFindings, type IssuedWaveReviewerProtocol } from '../../../core/review-output';
import { registeredCarry } from '../../../core/wave-review-carry-plan';
import { readCheckpointNow, type RunDirHandle } from '../../../orchestration/run-directory-handle';
import type { ReviewRunAuthority } from '../../../orchestration/run-reviews';
import { parseRegisteredFacadeProgram } from './registration';
import { issuedWaveProtocol } from './wave-review-context';

function waveAdmission(protocol: IssuedWaveReviewerProtocol, answer: Uint8Array): ReviewAdmission {
  if (resolveIssuedTaskReviewFindings(protocol, answer).kind === "bound-findings") return "admitted";
  // Of an archived v1 answer that this decoder refuses, the Task as it stood then decided.
  return protocol.protocolVersion === 1 ? "undecided" : "refused";
}

function waveAuthority(handle: RunDirHandle, registration: unknown, checkpoint: unknown): DomainResult<ReviewRunAuthority, string> {
  const parsed = parseRegisteredFacadeProgram(registration);
  if (parsed.kind !== "registered" || parsed.program.kind !== "wave-gate") return failure(parsed.kind === "invalid" ? parsed.message : "its registration is not a Wave Gate's");
  const { program } = parsed;
  // A gate is done only when it took the last answer of every slot. Asking again is slow.
  const done = isRecord(checkpoint) && checkpoint.kind === "wave-gate-done";
  return success({
    admission: (request, answer) => done ? "admitted" : waveAdmission(issuedWaveProtocol(handle, program, request), answer),
    carriedFrom: registeredCarry(program)?.audit.lineage.map(({ runId }) => runId) ?? [],
  });
}

function standaloneAuthority(checkpoint: unknown): DomainResult<ReviewRunAuthority, string> {
  if (checkpoint === null) return success(NOTHING_DECIDED);
  const admissions = standaloneAdmissions(checkpoint);
  return admissions === null
    ? failure("its checkpoint is not a standalone review's")
    : success({ admission: ({ requestId }) => admissions(requestId), carriedFrom: [] });
}

const NOTHING_DECIDED: ReviewRunAuthority = Object.freeze({ admission: () => "undecided", carriedFrom: Object.freeze([]) });

/** The authority of `handle`'s reviews, or why it cannot be read. A run of another program has none to judge. */
export function readReviewRunAuthority(handle: RunDirHandle): DomainResult<ReviewRunAuthority, string> {
  try {
    const stored = handle.readProgramRegistration();
    const saved = readCheckpointNow(handle);
    if (!stored.ok) return failure(stored.error.message);
    if (!saved.ok) return failure(saved.error.message);
    const registration = stored.value;
    const checkpoint: unknown = saved.value === null ? null : JSON.parse(saved.value);
    const kind = isRecord(registration) ? registration.kind : null;
    if (kind === "wave-gate") return waveAuthority(handle, registration, checkpoint);
    // Its checkpoint says all; the registration of an old run may no longer pass the rules of today.
    return kind === "standalone-review" ? standaloneAuthority(checkpoint) : success(NOTHING_DECIDED);
  } catch (thrown) {
    return failure(boundedThrownCause(thrown, "review run authority").message);
  }
}
