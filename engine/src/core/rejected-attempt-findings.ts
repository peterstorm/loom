/**
 * Rejected-Attempt Findings (ADR-0110): the findings a refused reviewer attempt
 * reported, as far as the engine can still read them.
 *
 * Admission refuses a reviewer payload whole, and a refused payload's findings
 * are never recorded. They used to vanish with it: the retry heard only the
 * parser's complaint and often omitted them, so a real finding could exist only
 * in a refused transcript. The refusal now names them. Its diagnostic is the
 * one sentence that reaches both the attempt-2 retry ("the refused attempt also
 * reported …") and the operator's status (`review_error`), so this note rides
 * on it rather than on a second channel that could drift from it.
 *
 * The read is deliberately lenient where admission is strict: it wants the
 * claim and its location, not an admissible draft. It reads only bytes that
 * decode as one JSON object the way admission decodes them; a payload that
 * is not JSON yields nothing, and the refusal's own diagnostic says why.
 *
 * Pure module: no I/O, no clock, no randomness.
 */
import { REVIEWER_PAYLOAD_LIMITS } from "./reviewer-contract";
import { parseBoundedReviewerJson } from "./reviewer-protocol";
import { isRecord } from "./plain-record";

/** One finding of a refused attempt: its claim, and what the engine could read of its severity and location. */
export type RejectedAttemptFinding = Readonly<{
  severity: "critical" | "advisory" | "unstated";
  file: string | null;
  line: number | null;
  claim: string;
}>;

/**
 * The note's whole budget, in bytes of its JSON string escape: it rides in a
 * retry prompt (which stores the reason JSON-escaped) and in `review_error`, so
 * it cannot grow with the payload. The escape is never smaller than the UTF-8
 * text, so the raw note fits too.
 */
export const REJECTED_ATTEMPT_NOTE_BYTES = 4096;
/** What the refusal's own diagnostic may keep in front of a note, in escaped bytes, so the note is never the part a bounded retry reason cuts. */
export const REFUSAL_DIAGNOSTIC_BYTES = 3072;
/** A listed claim's display length in code points; the transcript keeps the whole claim. */
const CLAIM_DISPLAY_CHARACTERS = 200;

const nonEmptyText = (raw: unknown): string | null =>
  typeof raw === "string" && raw.trim() !== "" ? raw.trim() : null;

function readEntry(entry: unknown): RejectedAttemptFinding | null {
  const draft = isRecord(entry) && Object.hasOwn(entry, "draft") ? entry.draft : entry;
  if (!isRecord(draft)) return null;
  const claim = nonEmptyText(draft.claim);
  if (claim === null) return null;
  const line = draft.line;
  return Object.freeze({
    severity: draft.severity === "critical" || draft.severity === "advisory" ? draft.severity : "unstated",
    file: nonEmptyText(draft.file),
    line: typeof line === "number" && Number.isSafeInteger(line) && line >= 1 ? line : null,
    claim,
  });
}

/** Every entry (a draft, or a successor entry's `draft`) that carries a claim, in order. */
export function rejectedAttemptFindingsOf(entries: readonly unknown[]): readonly RejectedAttemptFinding[] {
  return Object.freeze(entries.flatMap((entry) => {
    const finding = readEntry(entry);
    return finding === null ? [] : [finding];
  }));
}

/** Every findings entry (or successor `draft`) with a claim, from bytes admission refused. */
export function readRejectedAttemptFindings(rawBytes: Uint8Array): readonly RejectedAttemptFinding[] {
  const decoded = parseBoundedReviewerJson(rawBytes, REVIEWER_PAYLOAD_LIMITS.bytes);
  if (!decoded.ok || !isRecord(decoded.value) || !Array.isArray(decoded.value.findings)) return [];
  return rejectedAttemptFindingsOf(decoded.value.findings);
}

const encoder = new TextEncoder();
/** The UTF-8 size of `text`'s JSON string escape: what it costs inside a bounded retry reason. */
const size = (text: string): number => encoder.encode(JSON.stringify(text).slice(1, -1)).byteLength;

/** `text` cut to `budget` escaped bytes, ending in an ellipsis when it was cut. */
function within(text: string, budget: number): string {
  if (size(text) <= budget) return text;
  let kept = "";
  let used = size("…");
  for (const character of text) {
    const cost = size(character);
    if (used + cost > budget) break;
    kept += character;
    used += cost;
  }
  return `${kept}…`;
}

/** One line of display text: control characters and runs of whitespace become one space, then the length is capped. */
function displayText(text: string): string {
  const flat = text.replace(/[\p{Cc}\p{Cf}\p{Cs}\s]+/gu, " ").trim();
  const characters = [...flat];
  return characters.length > CLAIM_DISPLAY_CHARACTERS ? `${characters.slice(0, CLAIM_DISPLAY_CHARACTERS).join("")}…` : flat;
}

function location(finding: RejectedAttemptFinding): string {
  if (finding.file === null) return "(no location)";
  return finding.line === null ? displayText(finding.file) : `${displayText(finding.file)}:${finding.line}`;
}

function severityCounts(findings: readonly RejectedAttemptFinding[]): string {
  const count = (severity: RejectedAttemptFinding["severity"]) => findings.filter((finding) => finding.severity === severity).length;
  return [
    [count("critical"), "critical"], [count("advisory"), "advisory"], [count("unstated"), "of unstated severity"],
  ].flatMap(([n, label]) => n === 0 ? [] : [`${n} ${label}`]).join(", ");
}

const NOTE_TAIL =
  "A retry must re-emit in \"findings\" each one that still holds, corrected where the reason above requires; only an admitted payload's findings are recorded.";

/**
 * The refusal's account of a refused attempt's findings: "" when it reported
 * none; otherwise the count by severity, then each finding on one line (in
 * payload order) while the byte budget allows, then how many more the
 * transcript keeps, then what a retry must do. Every finding is either listed
 * or counted.
 */
export function rejectedAttemptFindingsNote(findings: readonly RejectedAttemptFinding[]): string {
  if (findings.length === 0) return "";
  const header = `\n\nThe refused attempt also reported ${findings.length} finding(s) (${severityCounts(findings)}); ` +
    "none was recorded, because the whole attempt was refused:";
  const more = (remaining: number) => remaining === 0 ? ""
    : `\n…and ${remaining} more not listed here; the refused attempt's transcript keeps every one.`;
  const lines: string[] = [];
  let used = size(header) + size(`\n${NOTE_TAIL}`);
  for (const [index, finding] of findings.entries()) {
    const line = `\n${index + 1}. [${finding.severity}] ${location(finding)} — ${displayText(finding.claim)}`;
    const remainingAfter = findings.length - index - 1;
    if (used + size(line) + size(more(remainingAfter)) > REJECTED_ATTEMPT_NOTE_BYTES) break;
    lines.push(line);
    used += size(line);
  }
  return `${header}${lines.join("")}${more(findings.length - lines.length)}\n${NOTE_TAIL}`;
}

/**
 * A refusal's diagnostic followed by its findings note. With no findings the
 * diagnostic is returned unchanged. Otherwise the diagnostic keeps at most
 * {@link REFUSAL_DIAGNOSTIC_BYTES}, so diagnostic and note together fit a Wave
 * retry reason's budget and the note is never what that bound cuts.
 */
export function withRejectedAttemptFindings(diagnostic: string, findings: readonly RejectedAttemptFinding[]): string {
  const note = rejectedAttemptFindingsNote(findings);
  return note === "" ? diagnostic : `${within(diagnostic, REFUSAL_DIAGNOSTIC_BYTES)}${note}`;
}

/**
 * A refusal's problem list with the findings note after its last problem: the
 * list is joined into the one rejection message a standalone retry reads, so
 * the note closes that message exactly as it closes a Wave refusal.
 */
export function namingRejectedAttemptFindings(
  problems: readonly string[],
  findings: readonly RejectedAttemptFinding[],
): readonly string[] {
  const last = problems.at(-1);
  if (last === undefined || findings.length === 0) return problems;
  return Object.freeze([...problems.slice(0, -1), withRejectedAttemptFindings(last, findings)]);
}
