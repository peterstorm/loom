/**
 * The Prior Assessment Ledger (ADR-0110, ADR-0128): one reviewer's verdict on
 * every prior Finding ID its Review Run issued it, in issued order.
 *
 * An issued prior closes only on the reviewer's own answer. A ledger binds
 * when the payload answered every issued ID exactly once and named no other;
 * an omitted, unissued or repeated ID is a defect, refused on every attempt.
 * Wave v5 states this in its wire shape (`prior_findings` keyed by the issued
 * IDs, each required), so its parse already refuses every defect; a live v4
 * run's array is checked here. Order carries no meaning: the ledger is always
 * rebuilt in issued order.
 *
 * A final attempt that still leaves an issued ID out ends its slot as
 * {@link PriorUnassessed}, which blocks the Wave Gate until the slot is
 * re-issued. The engine never writes a verdict in the reviewer's place: the
 * `not_assessed` record ADR-0110 minted is only read back, from stored
 * history, by `parseStoredPriorAssessments`.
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
import { REVIEWER_PAYLOAD_LIMITS, boundedText, priorFindingAssessmentSchema, type PriorFindingVerdictV5 } from "./reviewer-contract";
import { failure, nonEmpty, success, type DomainResult, type NonEmpty } from "./orchestration-contract/identity";
import { quoteShellArgument } from "./shell-quoting";
import { hasExactKeys, isRecord } from "./plain-record";
import { escapedByteLength } from "./json-escaped-bytes";

/**
 * The parse refusal of a roster whose only defect is omission, at
 * `/prior_findings`: the v5 parse and the v4 binding both refuse with it, and
 * admission replaces it with the IDs and what the attempt's omission costs
 * (`isPriorRosterOmission`).
 */
export const PRIOR_ROSTER_OMISSION = "prior_findings leaves out an issued prior Finding ID";

/** Whether a reviewer protocol refusal is exactly the omission-only roster refusal. */
export function isPriorRosterOmission(refusal: Readonly<{ code: string; path: string; message: string }>): boolean {
  return refusal.code === "invalid-prior-assessments" && refusal.path === "/prior_findings" && refusal.message === PRIOR_ROSTER_OMISSION;
}

/** Why a payload's prior assessments cannot be bound to the issued IDs. */
export type PriorLedgerDefect =
  | Readonly<{ kind: "unissued" | "duplicate"; index: number; findingId: string }>
  | Readonly<{ kind: "omitted"; omitted: NonEmpty<string> }>;

/**
 * The ledger for `issued`, in issued order, from the reviewer's own
 * assessments in any order. Refuses an unissued or repeated ID at its index,
 * then any issued ID left without an assessment, naming every one in issued
 * order. Never fills a gap.
 */
export function bindPriorAssessmentLedger(
  issued: readonly string[],
  assessed: readonly JudgedPriorFindingAssessment[],
): DomainResult<readonly JudgedPriorFindingAssessment[], PriorLedgerDefect> {
  const issuedIds = new Set(issued);
  const judged = new Map<string, JudgedPriorFindingAssessment>();
  for (const [index, assessment] of assessed.entries()) {
    const findingId = assessment.finding_id;
    if (!issuedIds.has(findingId)) return failure({ kind: "unissued", index, findingId });
    if (judged.has(findingId)) return failure({ kind: "duplicate", index, findingId });
    judged.set(findingId, assessment);
  }
  const omitted = nonEmpty(issued.filter((id) => !judged.has(id)));
  if (omitted !== null) return failure({ kind: "omitted", omitted: Object.freeze(omitted) });
  return success(Object.freeze(issued.flatMap((id) => {
    const assessment = judged.get(id);
    return assessment === undefined ? [] : [assessment];
  })));
}

/** A v5 keyed roster as the assessments it holds, each under its key's Finding ID. */
export function keyedPriorAssessments(keyed: Readonly<Record<string, PriorFindingVerdictV5>>): readonly JudgedPriorFindingAssessment[] {
  return Object.freeze(Object.entries(keyed).map(([finding_id, { verdict, reason }]) => Object.freeze({ finding_id, verdict, reason })));
}

/**
 * The issued prior Finding IDs a refused payload left out, read leniently from
 * its decoded JSON, in issued order: the IDs an array roster's entries name
 * (`finding_id`, v2/v4) or a keyed roster's own keys (v5) are answered, every
 * other issued ID is omitted. Null when the payload decoded to no JSON object,
 * so what it answered cannot be told. Lenient as the Rejected-Attempt Findings
 * read is: the retry wants to know what to add, not an admissible ledger.
 */
export function omittedIssuedPriorIds(issued: readonly string[], decoded: unknown): readonly string[] | null {
  if (!isRecord(decoded)) return null;
  const roster = decoded.prior_findings;
  const answered = new Set<unknown>(Array.isArray(roster)
    ? roster.map((entry: unknown) => isRecord(entry) ? entry.finding_id : undefined)
    : isRecord(roster) ? Object.keys(roster) : []);
  return Object.freeze(issued.filter((id) => !answered.has(id)));
}

/**
 * A Wave reviewer slot whose final attempt left issued prior Findings without
 * a verdict (ADR-0128): the typed failed state its resolution carries. The
 * slot stays outstanding and failed, so the Wave Gate cannot pass until the
 * exhausted-reviewer restart re-issues it.
 */
export type PriorUnassessed = Readonly<{
  kind: "prior-unassessed";
  taskId: string;
  agent: string;
  slotId: string;
  omitted: NonEmpty<string>;
}>;

/** Where the slot's Wave Gate run lives: what its restart names. */
export type WaveGateRunLocation = Readonly<{ runsRoot: string; runId: string }>;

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
 * The refusal sentence for an attempt 1 that left issued priors out: what to
 * do and what a second omission costs first, then the IDs, capped, so a byte
 * bound can only ever cut the end of the list.
 */
export function priorOmissionMessage(omitted: NonEmpty<string>): string {
  return `prior_findings leaves out ${omitted.length} issued prior Finding ID(s); ` +
    "give each one a verdict, resolved_by_remediation or still_present, and a reason. " +
    "This retry is the final attempt: if it leaves an issued ID out again, the slot fails as prior-unassessed " +
    "and the Wave Gate cannot pass until the slot is re-issued. " +
    `Omitted: ${omittedIdList(omitted)}`;
}

/** The exact command that re-issues an exhausted Wave reviewer slot (ADR-0089), for the run at `run`. */
export function exhaustedSlotRestartCommand(run: WaveGateRunLocation): string {
  return `helper orchestration restart --runs-root ${quoteShellArgument(run.runsRoot)} --run ${quoteShellArgument(run.runId)} --new-run <fresh-run-id>`;
}

/**
 * The failed slot's sentence, which status shows for it: the slot, the
 * Findings left without a verdict, that the gate cannot pass, and the exact
 * restart that re-issues the slot. The IDs are capped as in the retry.
 */
export function priorUnassessedMessage(failed: PriorUnassessed, run: WaveGateRunLocation): string {
  return `prior-unassessed: Wave reviewer slot ${failed.slotId} (Task ${failed.taskId}, ${failed.agent}) ended its final attempt ` +
    `without a verdict for ${failed.omitted.length} issued prior Finding(s): ${omittedIdList(failed.omitted)}. ` +
    "The engine records no verdict the reviewer did not give, so the Wave Gate cannot pass while this slot stands. " +
    `Re-issue it: ${exhaustedSlotRestartCommand(run)}`;
}

/** The refusal sentence for a ledger defect: where, which ID, and what to do instead. */
export function priorLedgerDefectMessage(defect: Exclude<PriorLedgerDefect, { kind: "omitted" }>, issued: readonly string[]): string {
  const at = `prior_findings[${defect.index}].finding_id ${JSON.stringify(defect.findingId)}`;
  return defect.kind === "unissued"
    ? `${at} was not issued to this review (issued: ${issued.length === 0 ? "none" : issued.join(", ")}); ` +
      "assess each issued ID by its exact finding_id rather than guess one"
    : `${at} is assessed more than once; assess each issued ID exactly once`;
}

const findingReference = boundedText(REVIEWER_PAYLOAD_LIMITS.reference);

/** One stored judged entry exactly as the wire carries it. */
export function parseWireAssessment(raw: unknown): JudgedPriorFindingAssessment | null {
  const judged = priorFindingAssessmentSchema.safeParse(raw);
  return judged.success ? judged.data : null;
}

/**
 * One entry of a current (protocol v2/v4/v5) run's stored ledger: an exact
 * wire assessment, or exactly the `not_assessed` record an engine before
 * ADR-0128 wrote for an omitted prior. Reading that history is the only place
 * the record is constructed; nothing writes a new one.
 */
export function parseCompletedLedgerEntry(raw: unknown): PriorFindingAssessment | null {
  if (isRecord(raw) && raw.verdict === "not_assessed") {
    if (!hasExactKeys(raw, ["finding_id", "verdict", "reason"]) || raw.reason !== NOT_ASSESSED_REASON) return null;
    const findingId = findingReference.safeParse(raw.finding_id);
    return findingId.success
      ? Object.freeze({ finding_id: findingId.data, verdict: "not_assessed", reason: NOT_ASSESSED_REASON }) as NotAssessedPriorFinding
      : null;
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
 * Which ingress wrote a stored ledger. A current (protocol v2/v4/v5) run's
 * ledger holds exact wire assessments, and, when an engine before ADR-0128
 * wrote it, `not_assessed` records. A historical (protocol v1) run's holds
 * judged entries read leniently.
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

