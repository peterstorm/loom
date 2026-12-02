/**
 * Rejected-Attempt Findings (ADR-0110): the findings a refused reviewer attempt
 * reported, as far as the engine can still read them.
 *
 * Admission refuses a reviewer payload whole, and a refused payload's findings
 * are never recorded, so the refusal names them. Its diagnostic is the one
 * sentence that reaches both the attempt-2 retry ("the refused attempt also
 * reported …") and the operator's status (`review_error`), so this note rides
 * on it rather than on a second channel that could drift from it.
 *
 * The read is deliberately lenient where admission is strict: it wants the
 * claim and its location, not an admissible draft. It reads only bytes that
 * decode as one JSON object the way admission decodes them, and finds each
 * entry's draft where admission does (`findingsEntryDraft`); a payload that is
 * not JSON yields nothing, and the refusal's own diagnostic says why.
 *
 * Pure module: no I/O, no clock, no randomness.
 */
import { match } from "ts-pattern";
import { REVIEWER_PAYLOAD_LIMITS } from "./reviewer-contract";
import { findingsEntryDraft, parseBoundedReviewerJson } from "./reviewer-protocol";
import { isRecord } from "./plain-record";
import { escapedByteLength, escapedPrefix } from "./json-escaped-bytes";

/** Where a refused attempt's finding points: a file, and its line when one was stated. A line without a file is no location. */
export type RejectedAttemptLocation = Readonly<{ file: string; line: number | null }>;

/** One finding of a refused attempt: its claim, and what the engine could read of its severity and location. */
export type RejectedAttemptFinding = Readonly<{
  severity: "critical" | "advisory" | "unstated";
  location: RejectedAttemptLocation | null;
  claim: string;
}>;

/**
 * Every findings entry a refused attempt reported: each one the engine can
 * read, and how many carried no readable claim. Both count, so the note can
 * list or count every entry.
 */
export type RejectedAttemptFindings = Readonly<{ readable: readonly RejectedAttemptFinding[]; unreadable: number }>;

/**
 * The note's whole budget, in bytes of its JSON string escape: it rides in a
 * retry prompt (which stores the reason JSON-escaped) and in `review_error`, so
 * it cannot grow with the payload. The escape is never smaller than the UTF-8
 * text, so the raw note fits too.
 */
export const REJECTED_ATTEMPT_NOTE_BYTES = 4096;
/**
 * What the refusal's own diagnostic may keep in front of a note, in escaped
 * bytes. With the note's budget it makes up the current Wave retry reason's
 * whole budget (`WAVE_REVIEWER_RETRY_REASON_BYTES` is their sum), so the note
 * is never the part a bounded retry reason cuts.
 */
export const REFUSAL_DIAGNOSTIC_BYTES = 4096;
/** A listed claim's display length in code points; the transcript keeps the whole claim. */
const CLAIM_DISPLAY_CHARACTERS = 200;

const NO_FINDINGS: RejectedAttemptFindings = Object.freeze({ readable: Object.freeze([]), unreadable: 0 });

const nonEmptyText = (raw: unknown): string | null =>
  typeof raw === "string" && raw.trim() !== "" ? raw.trim() : null;

function readLocation(file: unknown, line: unknown): RejectedAttemptLocation | null {
  const path = nonEmptyText(file);
  if (path === null) return null;
  return Object.freeze({ file: path, line: typeof line === "number" && Number.isSafeInteger(line) && line >= 1 ? line : null });
}

function readEntry(entry: unknown): RejectedAttemptFinding | null {
  const draft = findingsEntryDraft(entry);
  if (!isRecord(draft)) return null;
  const claim = nonEmptyText(draft.claim);
  if (claim === null) return null;
  return Object.freeze({
    severity: draft.severity === "critical" || draft.severity === "advisory" ? draft.severity : "unstated",
    location: readLocation(draft.file, draft.line),
    claim,
  });
}

function rejectedAttemptFindingsOf(entries: readonly unknown[]): RejectedAttemptFindings {
  const readable = entries.flatMap((entry) => {
    const finding = readEntry(entry);
    return finding === null ? [] : [finding];
  });
  return Object.freeze({ readable: Object.freeze(readable), unreadable: entries.length - readable.length });
}

/** Every findings entry of bytes admission refused, read or counted. */
export function readRejectedAttemptFindings(rawBytes: Uint8Array): RejectedAttemptFindings {
  const decoded = parseBoundedReviewerJson(rawBytes, REVIEWER_PAYLOAD_LIMITS.bytes);
  if (!decoded.ok || !isRecord(decoded.value) || !Array.isArray(decoded.value.findings)) return NO_FINDINGS;
  return rejectedAttemptFindingsOf(decoded.value.findings);
}

/** `text` cut to `budget` escaped bytes, ending in an ellipsis when it was cut. */
function within(text: string, budget: number): string {
  return escapedByteLength(text) <= budget ? text : `${escapedPrefix(text, budget - escapedByteLength("…"))}…`;
}

/** One line of display text: control characters and runs of whitespace become one space, then the length is capped. */
function displayText(text: string): string {
  const flat = text.replace(/[\p{Cc}\p{Cf}\p{Cs}\s]+/gu, " ").trim();
  const characters = [...flat];
  return characters.length > CLAIM_DISPLAY_CHARACTERS ? `${characters.slice(0, CLAIM_DISPLAY_CHARACTERS).join("")}…` : flat;
}

function locationText(location: RejectedAttemptLocation | null): string {
  if (location === null) return "(no location)";
  return location.line === null ? displayText(location.file) : `${displayText(location.file)}:${location.line}`;
}

function severityCounts(findings: RejectedAttemptFindings): string {
  const count = (severity: RejectedAttemptFinding["severity"]) => findings.readable.filter((finding) => finding.severity === severity).length;
  return [
    [count("critical"), "critical"], [count("advisory"), "advisory"], [count("unstated"), "of unstated severity"],
    [findings.unreadable, "without a readable claim"],
  ].flatMap(([n, label]) => n === 0 ? [] : [`${n} ${label}`]).join(", ");
}

const NOTE_TAIL =
  "A retry must re-emit in \"findings\" each one that still holds, corrected where the reason above requires; only an admitted payload's findings are recorded.";

/**
 * The refusal's account of a refused attempt's findings: "" when it reported
 * none; otherwise the count by severity, then each readable finding on one
 * line (in payload order) while the byte budget allows, then how many more the
 * transcript keeps, then how many could not be read, then what a retry must
 * do. Every entry is either listed or counted.
 */
export function rejectedAttemptFindingsNote(findings: RejectedAttemptFindings): string {
  const total = findings.readable.length + findings.unreadable;
  if (total === 0) return "";
  const header = `\n\nThe refused attempt also reported ${total} finding(s) (${severityCounts(findings)}); ` +
    "none was recorded, because the whole attempt was refused:";
  const more = (remaining: number) => remaining === 0 ? ""
    : `\n…and ${remaining} more not listed here; the refused attempt's transcript keeps every one.`;
  const unreadable = findings.unreadable === 0 ? ""
    : `\n${findings.unreadable} more carried no readable claim, so none of them can be listed; the transcript keeps them.`;
  const tail = `${unreadable}\n${NOTE_TAIL}`;
  const lines: string[] = [];
  let used = escapedByteLength(header) + escapedByteLength(tail);
  for (const [index, finding] of findings.readable.entries()) {
    const line = `\n${index + 1}. [${finding.severity}] ${locationText(finding.location)} — ${displayText(finding.claim)}`;
    const remainingAfter = findings.readable.length - index - 1;
    if (used + escapedByteLength(line) + escapedByteLength(more(remainingAfter)) > REJECTED_ATTEMPT_NOTE_BYTES) break;
    lines.push(line);
    used += escapedByteLength(line);
  }
  return `${header}${lines.join("")}${more(findings.readable.length - lines.length)}${tail}`;
}

/** A diagnostic followed by its findings note, the diagnostic cut to {@link REFUSAL_DIAGNOSTIC_BYTES} when a note follows. */
function withRejectedAttemptFindings(diagnostic: string, findings: RejectedAttemptFindings): string {
  const note = rejectedAttemptFindingsNote(findings);
  return note === "" ? diagnostic : `${within(diagnostic, REFUSAL_DIAGNOSTIC_BYTES)}${note}`;
}

/**
 * The issued reviewer protocol a refusal answers to: archived v1, current v2
 * (standalone review, and Wave review decoded as v2 or v4), or successor v3.
 */
export type RefusalProtocolVersion = 1 | 2 | 3;

/**
 * Where a refused attempt's findings can still be read: the payload bytes
 * admission refused, or the drafts admission accepted before a Review Run
 * transition refused them.
 */
export type RefusedAttemptSource =
  | Readonly<{ kind: "payload-bytes"; bytes: Uint8Array }>
  | Readonly<{ kind: "admitted-drafts"; drafts: readonly unknown[] }>;

/** Whether a refusal under this protocol names its findings: archived v1 keeps its exact historical wording. */
const namesRefusedFindings = (protocolVersion: RefusalProtocolVersion): boolean => match(protocolVersion)
  .with(1, () => false)
  .with(2, 3, () => true)
  .exhaustive();

const refusedFindingsOf = (source: RefusedAttemptSource): RejectedAttemptFindings => match(source)
  .with({ kind: "payload-bytes" }, ({ bytes }) => readRejectedAttemptFindings(bytes))
  .with({ kind: "admitted-drafts" }, ({ drafts }) => rejectedAttemptFindingsOf(drafts))
  .exhaustive();

/**
 * The one rule for what a reviewer refusal says (ADR-0110): under a current
 * protocol the diagnostic is followed by the note naming every finding the
 * refused attempt reported, cut so the two fit a Wave retry reason; under
 * archived v1 the diagnostic is returned byte-exact.
 */
export function refusalDiagnostic(protocolVersion: RefusalProtocolVersion, diagnostic: string, source: RefusedAttemptSource): string {
  return namesRefusedFindings(protocolVersion) ? withRejectedAttemptFindings(diagnostic, refusedFindingsOf(source)) : diagnostic;
}

/**
 * {@link refusalDiagnostic} over a standalone refusal's problem list: the list
 * is joined into the one rejection message a standalone retry reads, so the
 * note closes its last problem exactly as it closes a Wave refusal.
 */
export function refusalProblems(
  protocolVersion: RefusalProtocolVersion,
  problems: readonly string[],
  source: RefusedAttemptSource,
): readonly string[] {
  const last = problems.at(-1);
  if (last === undefined) return problems;
  const closed = refusalDiagnostic(protocolVersion, last, source);
  return closed === last ? problems : Object.freeze([...problems.slice(0, -1), closed]);
}
