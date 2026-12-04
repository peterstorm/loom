/**
 * The Prior Assessment Ledger (ADR-0110): one reviewer's record of every prior
 * Finding ID its Review Run issued it, in issued order.
 *
 * The engine owns it. A Wave payload's `prior_findings` may be partial, empty
 * or in any order, because the engine already knows the issued IDs: it keeps
 * every judged assessment exactly, puts them in issued order, and records each
 * omitted ID as `not_assessed`. That record says the vote was defaulted, not
 * judged, and it weighs as a `still_present` with no counter-evidence, so an
 * omission can never retire a Finding.
 *
 * Only an assessment the engine cannot bind refuses the ledger: an ID that was
 * not issued (the reviewer may have meant a real one) or a second assessment
 * of one ID (which verdict it meant is not the engine's to choose). Whether a
 * completed ledger with omissions is admitted depends on the attempt
 * (`decidePriorCoverage`, ADR-0126): attempt 1 is refused and retried naming
 * the omitted IDs, and only the final attempt's omissions stand.
 *
 * Pure module: no I/O, no clock, no randomness.
 */
import {
  NOT_ASSESSED_REASON,
  PRIOR_FINDING_VERDICTS,
  type JudgedPriorFindingAssessment,
  type NotAssessedPriorFinding,
  type PriorFindingAssessment,
} from "./findings-shape";
import { REVIEWER_PAYLOAD_LIMITS, boundedText, priorFindingAssessmentSchema } from "./reviewer-contract";
import { failure, nonEmpty, success, type DomainResult, type NonEmpty, type SemanticAttempt } from "./orchestration-contract/identity";
import { hasExactKeys, isRecord } from "./plain-record";
import { escapedByteLength } from "./json-escaped-bytes";

/** Why a payload's prior assessments cannot be bound to the issued IDs. */
export type PriorLedgerDefect = Readonly<{ kind: "unissued" | "duplicate"; index: number; findingId: string }>;

/** The engine's record of one prior Finding the payload left out: the only way to mint one. */
export const notAssessed = (findingId: string): NotAssessedPriorFinding =>
  Object.freeze({ finding_id: findingId, verdict: "not_assessed", reason: NOT_ASSESSED_REASON }) as NotAssessedPriorFinding;

/**
 * The complete ledger for `issued`, in issued order: each judged assessment as
 * given, each omitted ID `not_assessed`. Total over any subset of the issued
 * IDs in any order; refuses only an unissued or repeated ID, at its index.
 */
export function completePriorAssessmentLedger(
  issued: readonly string[],
  assessed: readonly JudgedPriorFindingAssessment[],
): DomainResult<readonly PriorFindingAssessment[], PriorLedgerDefect> {
  const issuedIds = new Set(issued);
  const judged = new Map<string, JudgedPriorFindingAssessment>();
  for (const [index, assessment] of assessed.entries()) {
    const findingId = assessment.finding_id;
    if (!issuedIds.has(findingId)) return failure({ kind: "unissued", index, findingId });
    if (judged.has(findingId)) return failure({ kind: "duplicate", index, findingId });
    judged.set(findingId, assessment);
  }
  return success(Object.freeze(issued.map((id) => judged.get(id) ?? notAssessed(id))));
}

/** The prior Finding IDs a ledger records as not assessed, in ledger order: what admission defaulted. */
export function notAssessedFindingIds(ledger: readonly PriorFindingAssessment[]): readonly string[] {
  return Object.freeze(ledger.flatMap((entry) => entry.verdict === "not_assessed" ? [entry.finding_id] : []));
}

/**
 * What admission does with a completed ledger on the attempt that sent it
 * (ADR-0126, loom#299). The ledger itself is total, but an omitted issued prior
 * is still a malformed payload while a retry remains: only an owner's vote
 * retires a Finding, so an accepted omission leaves a Finding the rest of the
 * roster resolved open until the next advisory pause.
 *
 * - `admit`: every issued ID was judged, or this is the final attempt and the
 *   omitted IDs stand as `not_assessed` (so a gate never deadlocks on them;
 *   the ledger itself names them, `notAssessedFindingIds`).
 * - `refuse`: attempt 1 omitted these IDs, in issued order; its retry is told
 *   exactly which.
 */
export type PriorCoverageDecision =
  | Readonly<{ kind: "admit" }>
  | Readonly<{ kind: "refuse"; omitted: NonEmpty<string> }>;

/** An attempt-1 refusal for omitted issued priors: the only input {@link priorOmissionMessage} accepts. */
export type PriorOmissionRefusal = Extract<PriorCoverageDecision, { kind: "refuse" }>;

const ADMIT: PriorCoverageDecision = Object.freeze({ kind: "admit" });

/** The one rule both deciders share: omitted IDs refuse attempt 1 and only attempt 1. */
function coverageOf(omittedIds: readonly string[], attempt: SemanticAttempt): PriorCoverageDecision {
  const omitted = nonEmpty(omittedIds);
  return omitted !== null && attempt === 1 ? Object.freeze({ kind: "refuse", omitted: Object.freeze(omitted) }) : ADMIT;
}

/** Pure and total over any completed ledger and either attempt. */
export function decidePriorCoverage(
  ledger: readonly PriorFindingAssessment[],
  attempt: SemanticAttempt,
): PriorCoverageDecision {
  return coverageOf(notAssessedFindingIds(ledger), attempt);
}

/**
 * The prior Finding IDs a payload admission refused for another defect still
 * assessed, read leniently from its decoded JSON (each `prior_findings` entry's
 * string `finding_id`), or null when it decoded to no JSON object, so what it
 * assessed cannot be told. Lenient as the Rejected-Attempt Findings read is:
 * the retry wants to know what to add, not an admissible ledger.
 */
export function refusedPayloadAssessedPriorIds(decoded: unknown): ReadonlySet<string> | null {
  if (!isRecord(decoded)) return null;
  const entries: unknown[] = Array.isArray(decoded.prior_findings) ? decoded.prior_findings : [];
  return new Set(entries.flatMap((entry) => isRecord(entry) && typeof entry.finding_id === "string" ? [entry.finding_id] : []));
}

/**
 * The coverage decision for a payload admission refused for another defect
 * (ADR-0126): its issued IDs it did not assess, under the same attempt rule,
 * so an attempt 1 refused for anything is still told which priors to add.
 */
export function decideRefusedPayloadPriorCoverage(
  issued: readonly string[],
  assessed: ReadonlySet<string>,
  attempt: SemanticAttempt,
): PriorCoverageDecision {
  return coverageOf(issued.filter((id) => !assessed.has(id)), attempt);
}

/**
 * How many escaped bytes the omitted ID list may take. With the fixed
 * sentences the whole message stays far under the refusal diagnostic's budget
 * (`REFUSAL_DIAGNOSTIC_BYTES`), even behind a payload diagnostic, so no bound
 * ever cuts its guidance.
 */
export const PRIOR_OMISSION_ID_LIST_BYTES = 1024;

/** The omitted IDs, in order, while they fit {@link PRIOR_OMISSION_ID_LIST_BYTES}; the rest counted as "(and N more)". */
function omittedIdList(omitted: NonEmpty<string>): string {
  const listed: string[] = [];
  let used = 0;
  for (const [index, id] of omitted.entries()) {
    const remaining = omitted.length - index - 1;
    const tail = remaining === 0 ? "" : ` (and ${remaining} more)`;
    const cost = escapedByteLength(index === 0 ? id : `, ${id}`);
    if (used + cost + escapedByteLength(tail) > PRIOR_OMISSION_ID_LIST_BYTES) break;
    listed.push(id);
    used += cost;
  }
  const unlisted = omitted.length - listed.length;
  return `${listed.join(", ")}${unlisted === 0 ? "" : ` (and ${unlisted} more)`}`;
}

/**
 * The refusal sentence for an attempt 1 that omitted issued priors: what to
 * do and what the final attempt records first, then the IDs, capped, so a
 * byte bound can only ever cut the end of the list.
 */
export function priorOmissionMessage(refusal: PriorOmissionRefusal): string {
  return `prior_findings omits ${refusal.omitted.length} issued prior Finding ID(s); ` +
    "assess each one as resolved_by_remediation or still_present with a reason. " +
    "This retry is the final attempt: an ID it omits again is recorded as not_assessed, which never retires its Finding. " +
    `Omitted: ${omittedIdList(refusal.omitted)}`;
}

/** The refusal sentence for a ledger defect: where, which ID, and what to do instead. */
export function priorLedgerDefectMessage(defect: PriorLedgerDefect, issued: readonly string[]): string {
  const at = `prior_findings[${defect.index}].finding_id ${JSON.stringify(defect.findingId)}`;
  return defect.kind === "unissued"
    ? `${at} was not issued to this review (issued: ${issued.length === 0 ? "none" : issued.join(", ")}); ` +
      "assess each issued ID by its exact finding_id rather than guess one"
    : `${at} is assessed more than once; assess each issued ID at most once`;
}

const findingReference = boundedText(REVIEWER_PAYLOAD_LIMITS.reference);

/** One stored judged entry exactly as the wire carries it. */
export function parseWireAssessment(raw: unknown): JudgedPriorFindingAssessment | null {
  const judged = priorFindingAssessmentSchema.safeParse(raw);
  return judged.success ? judged.data : null;
}

/** One entry of an engine-completed ledger: an exact wire assessment, or exactly the engine's `not_assessed` record. */
export function parseCompletedLedgerEntry(raw: unknown): PriorFindingAssessment | null {
  if (isRecord(raw) && raw.verdict === "not_assessed") {
    if (!hasExactKeys(raw, ["finding_id", "verdict", "reason"]) || raw.reason !== NOT_ASSESSED_REASON) return null;
    const findingId = findingReference.safeParse(raw.finding_id);
    return findingId.success ? notAssessed(findingId.data) : null;
  }
  return parseWireAssessment(raw);
}

/**
 * One historical (protocol v1) entry, with the historical lenient read: the ID
 * and reason trimmed and required non-blank, a judged verdict, extra fields
 * ignored. A v1 ledger was never completed, so `not_assessed` is refused.
 */
export function parseHistoricalAssessment(raw: unknown): JudgedPriorFindingAssessment | null {
  if (!isRecord(raw)) return null;
  const findingId = typeof raw.finding_id === "string" ? raw.finding_id.trim() : "";
  const reason = typeof raw.reason === "string" ? raw.reason.trim() : "";
  const verdict = PRIOR_FINDING_VERDICTS.find((candidate) => candidate === raw.verdict);
  return findingId === "" || reason === "" || verdict === undefined ? null : { finding_id: findingId, verdict, reason };
}

/**
 * Which ingress wrote a stored ledger. A current (protocol v2/v4) run's ledger
 * is engine-completed: exact wire assessments and the engine's own
 * `not_assessed` records. A historical (protocol v1) run's holds judged entries
 * read leniently.
 */
export type StoredLedgerProtocol = "current" | "historical";

/** A stored ledger's entries, or null when any entry is not one its ingress could have written. */
export function parseStoredPriorAssessments(raw: unknown, protocol: "historical"): readonly JudgedPriorFindingAssessment[] | null;
export function parseStoredPriorAssessments(raw: unknown, protocol: StoredLedgerProtocol): readonly PriorFindingAssessment[] | null;
export function parseStoredPriorAssessments(raw: unknown, protocol: StoredLedgerProtocol): readonly PriorFindingAssessment[] | null {
  if (!Array.isArray(raw)) return null;
  const entries: unknown[] = raw;
  if (protocol === "current" && entries.length > REVIEWER_PAYLOAD_LIMITS.priorFindings) return null;
  const assessments = entries.map(protocol === "current" ? parseCompletedLedgerEntry : parseHistoricalAssessment);
  return assessments.every((entry) => entry !== null) ? Object.freeze(assessments) : null;
}
