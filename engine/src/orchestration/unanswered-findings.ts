/**
 * What a finished review run's refused attempts reported and their admitted
 * retries do not answer for (loom#433). A refused attempt's findings reach its
 * retry (ADR-0110), but nothing makes the retry repeat or withdraw them, so
 * whoever reads the result is told which ones are still open. Read from the
 * run's own transcripts, so every reading of a finished run says the same.
 */
import { captureKey } from "../core/harness-capture";
import { nonEmpty, success, type DomainResult, type NonEmpty } from "../core/orchestration-contract/identity";
import { unansweredFindings, type RejectedAttemptFindings } from "../core/rejected-attempt-findings";
import type { RunDirectoryError, RunDirHandle } from "./run-directory-handle";

/** One refused reviewer attempt, by its request, and its findings no admitted answer accounts for. */
export type UnansweredAttempt = Readonly<{ role: string; requestId: string }> & RejectedAttemptFindings;

type ReviewTranscripts = Pick<RunDirHandle, "readIssuedRequests" | "readCapturedAttempts" | "readTranscriptBytes">;

/** Every refused attempt of the run with findings left open, or null when there is none. */
export function unansweredAttempts(run: ReviewTranscripts): DomainResult<NonEmpty<UnansweredAttempt> | null, RunDirectoryError> {
  const issued = run.readIssuedRequests();
  if (!issued.ok) return issued;
  const captured = run.readCapturedAttempts();
  if (!captured.ok) return captured;
  const reviews = issued.value.filter(({ program, role, slotId, attempt }) =>
    (program === "standalone-review" || program === "wave-gate") && role !== "spec-check-invoker" && captured.value.has(captureKey(slotId, attempt)));
  const open: UnansweredAttempt[] = [];
  for (const retry of reviews.filter(({ attempt }) => attempt === 2)) {
    const refused = reviews.find(({ slotId, attempt }) => slotId === retry.slotId && attempt === 1);
    if (refused === undefined) continue;
    const reported = run.readTranscriptBytes(refused);
    if (!reported.ok) return reported;
    const answer = run.readTranscriptBytes(retry);
    if (!answer.ok) return answer;
    const left = unansweredFindings(reported.value, answer.value);
    if (left !== null) open.push(Object.freeze({ role: refused.role, requestId: refused.requestId, ...left }));
  }
  return success(nonEmpty(open));
}
