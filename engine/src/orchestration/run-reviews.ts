/**
 * The reviews one Run Directory holds, read for a comparison of the models that
 * did them (ADR-0195). The rules are `core/review-comparison.ts`. Read-only.
 */
import { capturedOutcome, verifiedCriticals, type ReviewAdmission, type ReviewAttempt, type RunReviews, type VerifierBallot } from "../core/review-comparison";
import { success, type DomainResult } from "../core/orchestration-contract/identity";
import type { AgentRequestAuthority } from "../core/orchestration-contract";
import { isChildFailure } from "../core/request-attempt";
import { isLaterAttempt, slotAttemptOrder } from "../core/standalone-slot-restart";
import { readAttemptBackend } from "./attempt-backend-store";
import type { RunDirectoryError, RunDirHandle } from "./run-directory-handle";

type ReviewRun = Pick<RunDirHandle, "runId" | "readIssuedRequests" | "readRequestAttempt" | "readTranscriptBytes" | "readArtifactBytes" | "readContext">;

/** What a run's registration says of its reviews: how Loom judges an answer to one, and the runs it carried reviews from, oldest first. */
export type ReviewRunAuthority = Readonly<{
  admission: (request: AgentRequestAuthority, answer: Uint8Array) => ReviewAdmission;
  carriedFrom: readonly string[];
}>;

const isReview = ({ program, role }: AgentRequestAuthority): boolean =>
  (program === "standalone-review" || program === "wave-gate") && role !== "spec-check-invoker";
const isBallot = ({ program }: AgentRequestAuthority): boolean => program === "refutation-panel";
const isPanelBrief = ({ label }: Readonly<{ label: string }>): boolean => label === "refutation-authority" || label === "wave-refutation-authority";

/** One reviewer attempt, or null while nothing can be said of its answer. */
function readReview(run: ReviewRun, authority: ReviewRunAuthority, request: AgentRequestAuthority, retried: boolean): DomainResult<ReviewAttempt | null, RunDirectoryError> {
  const attempt = run.readRequestAttempt(request);
  if (!attempt.ok) return attempt;
  const review = (outcome: ReviewAttempt["outcome"] | null): DomainResult<ReviewAttempt | null, RunDirectoryError> =>
    success(outcome === null ? null : { role: request.role, backend: readAttemptBackend(run, request), outcome });
  if (attempt.value.kind === "rejected") return review({ kind: isChildFailure(attempt.value.diagnostic) ? "failed" : "refused" });
  if (attempt.value.kind !== "captured") return review(null);
  const answer = run.readTranscriptBytes(request);
  return answer.ok ? review(capturedOutcome(answer.value, authority.admission(request, answer.value), retried)) : answer;
}

/** One verifier's brief and answer, or null for a packet without a brief. */
function readBallot(run: ReviewRun, request: AgentRequestAuthority): DomainResult<VerifierBallot | null, RunDirectoryError> {
  const packet = run.readContext(request.contextDigest);
  if (!packet.ok) return packet;
  const brief = packet.value.fixedContext.find(isPanelBrief);
  if (brief === undefined) return success(null);
  const attempt = run.readRequestAttempt(request);
  if (!attempt.ok) return attempt;
  const answer = attempt.value.kind === "captured" ? run.readTranscriptBytes(request) : null;
  if (answer?.ok === false) return answer;
  // The packet is stored under its digest, so a brief in it is as it was written.
  const parsed: unknown = JSON.parse(Buffer.from(brief.bytes).toString("utf8"));
  return success({ brief: parsed, answer: answer === null ? null : Buffer.from(answer.value).toString("utf8") });
}

/** What `read` makes of each request in order, less its nulls, or the first failure. */
function readEach<T>(requests: readonly AgentRequestAuthority[], read: (request: AgentRequestAuthority) => DomainResult<T | null, RunDirectoryError>): DomainResult<readonly T[], RunDirectoryError> {
  const values: T[] = [];
  for (const request of requests) {
    const value = read(request);
    if (!value.ok) return value;
    if (value.value !== null) values.push(value.value);
  }
  return success(values);
}

/** The run's reviewer attempts and what its panels said of their criticals; both empty for a run without reviews. */
export function readRunReviews(run: ReviewRun, authority: ReviewRunAuthority): DomainResult<RunReviews, RunDirectoryError> {
  const issued = run.readIssuedRequests();
  if (!issued.ok) return issued;
  const requests = [...issued.value].sort((one, other) => slotAttemptOrder(one) - slotAttemptOrder(other));
  const attempts = readEach(requests.filter(isReview), (request) =>
    readReview(run, authority, request, requests.some((other) => isLaterAttempt(other, request))));
  if (!attempts.ok) return attempts;
  const ballots = readEach(requests.filter(isBallot), (request) => readBallot(run, request));
  return ballots.ok
    ? success({ runId: run.runId, carriedFrom: authority.carriedFrom, attempts: attempts.value, verified: verifiedCriticals(ballots.value) })
    : ballots;
}
