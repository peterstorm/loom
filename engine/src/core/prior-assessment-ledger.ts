/**
 * The Prior Assessment Ledger (ADR-0110): one reviewer's record of every prior
 * Finding ID its Review Run issued it, in issued order.
 *
 * The engine owns it. A Wave payload's `prior_findings` may be partial, empty
 * or in any order, because the engine already knows the issued IDs: it keeps
 * every judged assessment exactly, puts them in issued order, and records each
 * omitted ID as `not_assessed`. That record says the vote was defaulted, not
 * judged, and it weighs as a `still_present` with no counter-evidence, so an
 * omission can never retire a Finding. Because an omission is recorded rather
 * than refused, it never costs the payload its new findings.
 *
 * Only an assessment the engine cannot bind still refuses: an ID that was not
 * issued (the reviewer may have meant a real one) or a second assessment of
 * one ID (which verdict it meant is not the engine's to choose).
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
import { failure, success, type DomainResult } from "./orchestration-contract/identity";
import { hasExactKeys, isRecord } from "./plain-record";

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

/** The refusal sentence for a ledger defect: where, which ID, and what to do instead. */
export function priorLedgerDefectMessage(defect: PriorLedgerDefect, issued: readonly string[]): string {
  const at = `prior_findings[${defect.index}].finding_id ${JSON.stringify(defect.findingId)}`;
  return defect.kind === "unissued"
    ? `${at} was not issued to this review (issued: ${issued.length === 0 ? "none" : issued.join(", ")}); ` +
      "omit an ID you did not assess rather than guess one — the engine records it as not_assessed"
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
