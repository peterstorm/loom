/**
 * Review Request Marker — `LOOM_REVIEW_REQUEST: <request-id>` as the whole
 * task of a spawn (loom#258).
 *
 * A run-issued review request's task is a pure function of protected state
 * (`renderIssuedRequestTask`, the one composition), so the orchestrator never
 * has to author it: the façade may print the marker instead of the text, and a
 * spawn boundary recomposes the text from the run and replaces the marker with
 * it. No copy is trusted, because no copy exists.
 *
 * This module is the marker's one grammar: its writer
 * (`renderReviewRequestMarker`), its reader (`parseReviewRequestMarker`), which
 * requests may carry it (`reviewRequestMarkerLicense`), and the emission
 * projection that swaps a request's text for its marker under a parent harness
 * that expands it (`projectReviewRequestMarkers`). Every other module reads
 * the marker through this reader (lint inv-12), so the harnesses cannot
 * disagree about what a marker claims.
 *
 * Grammar. Any line whose first token is `LOOM_REVIEW_REQUEST` is a claim of
 * the marker, wherever it sits, so a malformed or misplaced marker is refused,
 * never mistaken for an ordinary prompt. A well-formed marker is the only
 * non-blank line of the task, appears once, reads exactly
 * `LOOM_REVIEW_REQUEST: <id>` and its id parses as a canonical request id.
 *
 * Pure module: no I/O, no clock, no randomness.
 */
import { match } from "ts-pattern";
import { licensedAppendixKind, type RunObservedRetryAppendixKind } from "./issued-request-task";
import type { Harness } from "./model-profiles";
import { canonicalRecord, parseRequestId } from "./orchestration-contract";
import type { AgentRequestAuthority, RequestId } from "./orchestration-contract";

/** The marker token. */
export const REVIEW_REQUEST_MARKER = "LOOM_REVIEW_REQUEST";

/**
 * What one spawn's task says about the marker:
 *  - `none`: no line claims it — an ordinary prompt;
 *  - `malformed`: a line claims it, but the task is not exactly one canonical
 *    marker; the reason names the rule it broke;
 *  - `marker`: the whole task is the marker for `requestId`.
 */
export type ReviewRequestMarkerParse =
  | Readonly<{ kind: "none" }>
  | Readonly<{ kind: "malformed"; reason: string }>
  | Readonly<{ kind: "marker"; requestId: RequestId }>;

const NONE: ReviewRequestMarkerParse = canonicalRecord({ kind: "none" as const });
const malformed = (reason: string): ReviewRequestMarkerParse => canonicalRecord({ kind: "malformed" as const, reason });

/** A line that claims the marker: its first token is the marker token. */
const CLAIM_LINE = new RegExp(`^${REVIEW_REQUEST_MARKER}(?![A-Za-z0-9_])`);
/** The one well-formed marker line: the token, one colon and space, one value. */
const MARKER_LINE = new RegExp(`^${REVIEW_REQUEST_MARKER}: (\\S+)$`);

const GRAMMAR = `the review request marker must be the whole task, exactly "${REVIEW_REQUEST_MARKER}: <request-id>"`;

/** Parse `task` (see `ReviewRequestMarkerParse`). Total: every string has one answer. */
export function parseReviewRequestMarker(task: string): ReviewRequestMarkerParse {
  const lines = task.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== "");
  const claims = lines.filter((line) => CLAIM_LINE.test(line));
  if (claims.length === 0) return NONE;
  if (claims.length > 1) return malformed(`${GRAMMAR}; this task claims it ${claims.length} times`);
  if (lines.length > 1) return malformed(`${GRAMMAR}; this task carries ${lines.length - 1} other line(s) beside it`);
  const value = MARKER_LINE.exec(lines[0])?.[1];
  if (value === undefined) return malformed(`${GRAMMAR}; this line is ${JSON.stringify(lines[0].slice(0, 120))}`);
  const requestId = parseRequestId(value);
  return requestId.ok
    ? canonicalRecord({ kind: "marker" as const, requestId: requestId.value })
    : malformed(`${GRAMMAR}; ${requestId.error.message}`);
}

/** The marker for `requestId`: the inverse of `parseReviewRequestMarker`. */
export function renderReviewRequestMarker(requestId: RequestId): string {
  return `${REVIEW_REQUEST_MARKER}: ${requestId}`;
}

/**
 * Whether `authority`'s task may travel as its marker: only when a spawn
 * boundary can recompose the WHOLE text from the run. Attempt 1 always can. An
 * attempt-2 retry can when its appendix's words are a run-directory fact (Wave
 * reviewer, Refutation Panel verifier, standalone reviewer). A spec-check,
 * security-verifier or judge retry cannot: its diagnostic is a decision under state a
 * spawn boundary may not re-read, so only its frame is knowable there, and its
 * text keeps travelling in full.
 *
 * A licence names the appendix the spawn boundary must observe to recompose
 * the text: `null` for an attempt 1 that carries none, else the run-observed
 * appendix the request licenses, a restarted slot's attempt 1 included. A frame-only appendix is never
 * licensed, so an expansion never meets one.
 */
export type ReviewRequestMarkerLicense =
  | Readonly<{ kind: "licensed"; appendix: RunObservedRetryAppendixKind | null }>
  | Readonly<{ kind: "unlicensed"; reason: string }>;

const licensed = (appendix: RunObservedRetryAppendixKind | null): ReviewRequestMarkerLicense =>
  canonicalRecord({ kind: "licensed" as const, appendix });

export function reviewRequestMarkerLicense(authority: AgentRequestAuthority): ReviewRequestMarkerLicense {
  const appendix = licensedAppendixKind(authority);
  if (authority.attempt === 1 && appendix === null) return licensed(null);
  const unlicensed = (why: string): ReviewRequestMarkerLicense =>
    canonicalRecord({ kind: "unlicensed" as const, reason: `request ${authority.requestId} (attempt 2) ${why}` });
  return match(appendix)
    .with("wave-reviewer-retry", "refutation-retry", "standalone-retry", "standalone-restart", (observed) => licensed(observed))
    .with("spec-check-retry", "security-verifier-retry", "panel-judge-retry", (license) =>
      unlicensed(`carries a ${license} appendix whose diagnostic a spawn boundary cannot re-read`))
    .with(null, () => unlicensed("belongs to a program that licenses no retry"))
    .exhaustive();
}

/**
 * The parent harnesses whose spawn boundary expands the marker: Pi's spawn
 * preparation (`pi/review-request-expansion.ts`) and Claude Code's PreToolUse
 * hooks (`handlers/pre-tool-use/review-request-marker.ts`). A marker printed to
 * a parent that cannot expand it would reach the child as its whole task, so a
 * harness joins with its expansion, never before it. Both directions are
 * checked by the compiler: `expandReviewRequest` takes only a
 * `ReviewRequestExpandingHarness`, so no boundary can expand for a harness
 * outside this list; and the boundary contract test holds a
 * `Record<ReviewRequestExpandingHarness, …>` of production boundaries, each
 * driven on a real marker, so no harness is listed without one.
 */
const EXPANDING_HARNESSES = Object.freeze(["pi", "claude-code", "agy"] as const satisfies readonly Harness[]);

/** A parent harness whose spawn boundary expands the marker. */
export type ReviewRequestExpandingHarness = (typeof EXPANDING_HARNESSES)[number];

export const REVIEW_REQUEST_EXPANDING_HARNESSES: ReadonlySet<Harness> = new Set<Harness>(EXPANDING_HARNESSES);

/**
 * The emitted requests with each licensed request's task replaced by its
 * marker, when `parent` is a harness in `expanders`; otherwise `requests`
 * unchanged. Every other field (the role, the context) is kept, so nothing but
 * the task changes shape.
 */
export function projectReviewRequestMarkers<R extends Readonly<{ authority: AgentRequestAuthority; task: string }>>(
  requests: readonly R[],
  parent: Harness | null,
  expanders: ReadonlySet<Harness>,
): readonly R[] {
  if (parent === null || !expanders.has(parent)) return requests;
  return Object.freeze(requests.map((request) =>
    reviewRequestMarkerLicense(request.authority).kind === "licensed"
      ? Object.freeze({ ...request, task: renderReviewRequestMarker(request.authority.requestId) })
      : request));
}
