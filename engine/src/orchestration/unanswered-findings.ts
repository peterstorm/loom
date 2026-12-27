/**
 * What a finished review run's refused attempts reported and their admitted
 * retries do not answer for (loom#433). A refused attempt's findings reach its
 * retry (ADR-0110), but nothing makes the retry repeat or withdraw them, so
 * whoever reads the result is told which ones are still open. Read from the
 * run's own transcripts, so every reading of a finished run says the same. The
 * attempts a restarted slot of a standalone review had before (ADR-0204) are
 * refused ones too, and its last answer is compared with every one of them. A
 * Wave Gate slot that `orchestration restart` carried over has its refused
 * attempt in the earlier run, and is not looked at.
 */
import { captureKey } from "../core/harness-capture";
import { nonEmpty, success, type DomainResult, type NonEmpty } from "../core/orchestration-contract/identity";
import type { AgentRequestAuthority } from "../core/orchestration-contract";
import { oneLine } from "../core/json-escaped-bytes";
import { locationText, unansweredFindings, type UnansweredFindings } from "../core/rejected-attempt-findings";
import { isLaterAttempt, slotAttemptOrder } from "../core/standalone-slot-restart";
import type { RunDirectoryError, RunDirHandle } from "./run-directory-handle";

/** One refused reviewer attempt, where the run keeps its answer, and what its own slot's retry does not account for. */
export type UnansweredAttempt = Readonly<Pick<AgentRequestAuthority, "role" | "requestId">> & Readonly<{ transcript: string; open: UnansweredFindings }>;

/** What a finished run says about its refused attempts, when there is anything to say. */
export type UnansweredReport =
  | Readonly<{ kind: "open"; attempts: NonEmpty<UnansweredAttempt> }>
  | Readonly<{ kind: "not-read"; reason: string }>;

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
  for (const last of reviews.filter((review) => !reviews.some((other) => isLaterAttempt(other, review)))) {
    for (const refused of reviews.filter((review) => isLaterAttempt(last, review)).sort((one, other) => slotAttemptOrder(one) - slotAttemptOrder(other))) {
      const reported = run.readTranscriptBytes(refused);
      if (!reported.ok) return reported;
      const answer = run.readTranscriptBytes(last);
      if (!answer.ok) return answer;
      const left = unansweredFindings(reported.value, answer.value);
      if (left !== null) open.push(Object.freeze({ role: refused.role, requestId: refused.requestId, transcript: refused.outputSlot.path, open: left }));
    }
  }
  return success(nonEmpty(open));
}

/** The same as a finished run reports it: null when nothing is open, and a run that cannot be read says so. */
export function unansweredReport(run: ReviewTranscripts): UnansweredReport | null {
  const attempts = unansweredAttempts(run);
  if (!attempts.ok) return Object.freeze({ kind: "not-read", reason: attempts.error.message });
  return attempts.value === null ? null : Object.freeze({ kind: "open", attempts: attempts.value });
}

/** The report in lines for an operator, each claim whole. */
export function renderUnansweredReport(report: UnansweredReport): string {
  if (report.kind === "not-read") return `Whether a refused reviewer attempt left a finding open could not be read: ${report.reason}`;
  const lines = report.attempts.flatMap(({ role, transcript, open }) => [
    ...(open.kind === "findings" ? open.findings : []).map((finding) =>
      `- [${finding.severity}] ${locationText(finding.location)} — ${oneLine(finding.claim)} (${role}, ${transcript})`),
    ...(open.kind === "unread" || open.unreadable > 0 ? [`- ${role}: read ${transcript}; it reports what could not be told apart`] : []),
  ]);
  return ["Unconfirmed: reported by a refused attempt and left out by its accepted retry", ...lines].join("\n");
}

/** `action` as printed: a finished run's also carries the report, when there is one. */
export function withUnansweredFindings<Action extends Readonly<{ kind: string }>>(
  run: ReviewTranscripts,
  action: Action,
): Action | (Action & Readonly<{ unansweredFindings: UnansweredReport }>) {
  if (action.kind !== "done") return action;
  const report = unansweredReport(run);
  return report === null ? action : { ...action, unansweredFindings: report };
}

/** A finished review's `summary`, followed by the report when there is one. */
export function summaryWithUnanswered(run: ReviewTranscripts, summary: string): string {
  const report = unansweredReport(run);
  return report === null ? summary : `${summary}\n\n${renderUnansweredReport(report)}`;
}
