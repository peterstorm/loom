/**
 * What a rejected review attempt says, as data and as words: the attempt-2
 * appendix every review program appends (standalone reviewers, Wave reviewers,
 * Wave spec-check, Refutation Panel verifiers), the byte-exact parse of a
 * persisted Wave retry diagnostic, and the classification of a refutation
 * transcript read. Pure — the program volume reads the bytes; `appendixText`
 * (`issued-request-task.ts`) is the one caller that turns these into text, so
 * this module decides the words and nothing here joins them onto a task. The
 * reviewer retry route is DATA: the render that produced the attempt-2 task
 * hands over its own issued route, so nothing here re-derives the route from
 * rendered prose.
 */
import { canonicalRecord, type DomainResult } from "./orchestration-contract";
import type { PersistentRefutationPanelEvent } from "./persistent-panel";
import { emissionToolPrimaryInstruction, type IssuedSpawnEmissionRoute } from "./issued-emission-capability";
import { VERIFICATION_RESULT_KIND } from "./security-verification";
import { STANDALONE_SUCCESSOR_ROSTER_RULE } from "./standalone-lineage-contract";

/**
 * The extraction-only final-action wording for a reviewer retry whose route
 * is not emission: archived schema-1 and protocol-v1 routes, and any
 * extraction-only retry route, close attempt 2 with exactly this instruction
 * so their required final message stays byte-identical to attempt 1's
 * contract.
 */
export const REVIEWER_EXTRACTION_RETRY_INSTRUCTION =
  "Emit exactly one JSON object conforming to the unchanged reviewer-payload-schema and reviewer-impact-rubric sections.";

/** Retry final-action wording for the request's issued route. Attempt 2 is a
 *  fresh spawn, so an emission route's one-call budget is fresh. */
export function reviewerRetryInstruction(route: IssuedSpawnEmissionRoute): string {
  return route.kind === "emission"
    ? `This is a fresh spawn with a fresh one-call budget. ${emissionToolPrimaryInstruction(route.binding)}`
    : REVIEWER_EXTRACTION_RETRY_INSTRUCTION;
}

/** The two admission rules a current standalone retry must satisfy, and the
 *  escape hatch that keeps a reviewer from inventing an unfrozen path.
 *
 *  `pr-test-analyzer` is the role whose remit pushes it toward test files that
 *  are frequently NOT in the frozen slice, and it was the role behind both live
 *  rejections of the six-slice campaign. The scope rule alone told it only that
 *  a location was refused; the frozen file that should have carried the
 *  assertion — or an honest null — is what it needed to hear. */
const CURRENT_STANDALONE_RETRY_RULES = [
  "Satisfy BOTH admission rules:",
  "1. Every finding's file is either null or a path inside the frozen scope.",
  "2. The payload conforms exactly to the issued reviewer-payload-schema and reviewer-impact-rubric.",
  "When the evidence lies outside the frozen scope, name the frozen file that should have carried",
  "the assertion, or emit an honest null location — never an unfrozen path.",
].join("\n");

/** What a successor (schema-3) retry adds: the envelope and the roster rule its
 *  prior assessments are admitted by (issue #185, ADR-0078), in the wording the
 *  spawn task and wire contract carry. Without it, attempt 2 hears the v2-era
 *  rules and a reviewer that copied the v2 shape or a made-up digest repeats it. */
const SUCCESSOR_STANDALONE_RETRY_RULE = [
  "A successor payload also has \"schemaVersion\": 3 and \"kind\": \"standalone-successor-review\".",
  STANDALONE_SUCCESSOR_ROSTER_RULE,
].join("\n");

/**
 * The admission diagnostic, surfaced on the retry spawn task.
 *
 * The text must NOT presume which admission rule failed. It used to name the
 * frozen-scope validator unconditionally, so a transcript refused for a missing
 * `### Machine Summary` block told the reviewer to fix its scope — the retried
 * agent then re-emitted the same unparseable shape and exhausted the slot. Both
 * failure classes are now stated, with the engine's own diagnostic first
 * whenever one survived to here. `route` is the issued route the attempt-2
 * render was handed; it selects the closing final action.
 *
 * Returns the appendix only — the bytes a render appends after one newline — so
 * the task text and this diagnostic cannot be joined in two different shapes.
 */
export function standaloneRetryAppendix(
  route: IssuedSpawnEmissionRoute,
  diagnostic: string | null,
  schemaVersion: 1 | 2 | 3,
): string {
  if (schemaVersion !== 1) {
    return ["", "Your previous attempt was rejected by the engine's admission check.",
      ...(diagnostic === null ? [] : [JSON.stringify(diagnostic)]), "",
      CURRENT_STANDALONE_RETRY_RULES, "",
      ...(schemaVersion === 3 ? [SUCCESSOR_STANDALONE_RETRY_RULE, ""] : []),
      `This is your final attempt. ${reviewerRetryInstruction(route)}`].join("\n");
  }
  const marker = diagnostic === null
    ? ["Your previous attempt was rejected by the engine's admission check."]
    : ["Your previous attempt was rejected by the engine's admission check:", "", diagnostic];
  return [
    "",
    ...marker,
    "",
    "Re-emit the exact required reviewer result. It must satisfy BOTH admission rules:",
    "1. End with a `### Machine Summary` block carrying literal `CRITICAL_COUNT:` and",
    "   `ADVISORY_COUNT:` lines and a fenced ```findings``` block — even when both counts are 0.",
    "2. Every structured finding must name a path strictly inside the frozen scope.",
  ].join("\n");
}

/**
 * The verdict-parse diagnostic, surfaced on a Refutation Panel retry task.
 *
 * A verifier's attempt-2 prompt used to be BYTE-IDENTICAL to attempt 1 — no
 * notice that anything was refused, no reason. The engine re-asked the identical
 * question and got the identical malformed shape back, exhausting the slot and
 * terminal-blocking whole runs. Naming the defect is what makes the retry worth
 * spending. Appendix bytes only, like every other retry writer here.
 */
export function refutationRetryAppendix(diagnostic: string | null): string {
  return [
    "",
    ...(diagnostic === null
      ? ["Your previous attempt was rejected: its verdict payload could not be parsed."]
      : ["Your previous attempt was rejected:", "", diagnostic]),
    "",
    "Your FINAL message must be exactly one JSON object and nothing else — no preamble,",
    "no postscript, no code fences, no second object. Re-emit the verdict for the same",
    "criterion covering every finding id you were given.",
  ].join("\n");
}

/** Deterministic rejection detail recovered from the Refutation Panel event prefix. */
export function refutationRejectionDiagnostic(event: PersistentRefutationPanelEvent | undefined): string | null {
  return event !== undefined && event.type === "refutation-verdict-rejected" ? event.message : null;
}

/**
 * The security verification retry appendix: the refutation retry's shape,
 * closing on the verifier's own one-JSON-object contract instead of the
 * reviewer's final-payload rule. The verifier program used to compose this
 * block itself — the last hand-authored appendix — so its retry sentence and
 * the admission gate's wording could drift apart.
 */
export function securityVerifierRetryAppendix(diagnostic: string | null): string {
  return [
    "",
    "Your previous attempt was rejected:",
    "",
    diagnostic ?? "its result could not be admitted",
    "",
    `Your FINAL message must be exactly one ${VERIFICATION_RESULT_KIND} JSON object and nothing else, with one verdict per fingerprint in the brief.`,
  ].join("\n");
}

export type RefutationTranscriptReadDecision =
  | Readonly<{ kind: "verdict"; transcript: string }>
  | Readonly<{ kind: "capture-rejection"; diagnostic: string }>
  | Readonly<{ kind: "infrastructure-failure"; message: string }>;

/**
 * Classify one refutation transcript read without conflating storage failure
 * with semantic evidence. Only a durable capture-rejection tombstone may
 * advance the panel through its rejection transition; an unreadable captured
 * transcript remains infrastructure failure and blocks resume.
 */
export function decideRefutationTranscriptRead(
  bytes: DomainResult<Uint8Array, Readonly<{ message: string }>>,
  tombstone: string | undefined,
): RefutationTranscriptReadDecision {
  if (bytes.ok) {
    return canonicalRecord({
      kind: "verdict" as const,
      transcript: Buffer.from(bytes.value).toString("utf8"),
    });
  }
  return tombstone === undefined
    ? canonicalRecord({ kind: "infrastructure-failure" as const, message: bytes.error.message })
    : canonicalRecord({ kind: "capture-rejection" as const, diagnostic: tombstone });
}

/**
 * The attempt-2 diagnostic a rejected Wave reviewer sees. It names the parser's
 * exact complaint AND restates the exact wire schema, because the failure this
 * exists to break is a model inferring `{id, status}` from prose and repeating
 * it on retry. Concrete keys, not description.
 *
 * The template is split into a FIXED preamble (through the reason separator)
 * and a FIXED schema tail; only the parser rejection reason is variable, so
 * persisted attempt-2 contexts can be re-validated byte-exactly instead of
 * trusting a section label (see parseWaveRetryDiagnosticSection).
 */
export const WAVE_RETRY_PREAMBLE = [
  "YOUR PREVIOUS ATTEMPT WAS REJECTED. This is your final attempt.",
  "",
  "Parser rejection reason: ",
].join("\n");

export const WAVE_RETRY_FIXED_TAIL = [
  "Emit the review_lifecycle block with these EXACT keys — the parser accepts",
  "`finding_id` (NOT `id`), `verdict` (NOT `status`), and `reason`. The only",
  "legal verdict values are `resolved_by_remediation` and `still_present`:",
  "",
  "```review_lifecycle",
  "{",
  '  "prior_findings": [',
  '    { "finding_id": "<exact id from task.priorFindings>", "verdict": "still_present", "reason": "<concrete non-empty reason>" }',
  "  ]",
  "}",
  "```",
  "",
  "Also emit the REVIEW_GENERATION and REVIEW_PACKET_ID marker lines copied",
  "verbatim from the packet, and assess every task.priorFindings id exactly",
  "once in packet order. Use an empty array when there are no prior findings.",
].join("\n");

const CURRENT_WAVE_RETRY_TAIL = REVIEWER_EXTRACTION_RETRY_INSTRUCTION;

function boundedRetryReason(reason: string): string {
  const escaped = JSON.stringify(reason);
  let bounded = "";
  let length = 0;
  for (const character of escaped) {
    const size = new TextEncoder().encode(character).length;
    if (length + size > 2048) break;
    bounded += character;
    length += size;
  }
  return bounded;
}

/** The fixed footer contract a rejected spec-check must follow on retry: the
 *  parser reads finding lines only inside the WAVE…VERDICT block, so findings
 *  written above `SPEC_CHECK_WAVE` never count and the totals cannot match. */
export const SPEC_CHECK_RETRY_TAIL = [
  "Emit the spec-check footer in exactly this order:",
  "SPEC_CHECK_WAVE: <wave>",
  "then every CRITICAL:, HIGH: and MEDIUM: finding line,",
  "then SPEC_CHECK_CRITICAL_COUNT, SPEC_CHECK_HIGH_COUNT and SPEC_CHECK_VERDICT last.",
  "Finding lines above SPEC_CHECK_WAVE are not read, and each count must equal its finding lines.",
].join("\n");

/** The attempt-2 instruction a rejected spec-check sees. Like the reviewer
 *  retry, it names the exact complaint: without it the final attempt is a
 *  blind repeat that reproduces the same defect. */
export function specCheckRetryDiagnostic(reason: string): string {
  return `${WAVE_RETRY_PREAMBLE}${boundedRetryReason(reason)}\n\n${SPEC_CHECK_RETRY_TAIL}`;
}

/** The diagnostic body of a v2 Wave reviewer retry: the fixed preamble and the
 *  bounded parser rejection reason, before its closing final action. */
const currentWaveRetryLead = (reason: string): string => `${WAVE_RETRY_PREAMBLE}${boundedRetryReason(reason)}`;

/** The persisted Wave reviewer retry diagnostic for an issued protocol version:
 *  archived v1 restates the review_lifecycle schema verbatim; current v2 bounds
 *  the reason and closes with the unchanged extraction instruction. */
export function waveRetryDiagnostic(reason: string, protocolVersion: 1 | 2): string {
  return protocolVersion === 2
    ? `${currentWaveRetryLead(reason)}\n\n${CURRENT_WAVE_RETRY_TAIL}`
    : `${WAVE_RETRY_PREAMBLE}${reason}\n\n${WAVE_RETRY_FIXED_TAIL}`;
}

/** The fallback diagnostic of a retry spawn no outstanding retry names. */
const UNATTRIBUTED_WAVE_RETRY_DIAGNOSTIC = "Attempt 1 was rejected; correct the packet evidence contract.";

/**
 * What a Wave reviewer retry spawn tells the reviewer about attempt 1: the
 * parser rejection reason under the slot's issued protocol version, or — for
 * a retry spawn no outstanding retry names — the fixed unattributed notice.
 */
export type WaveReviewerRetryDiagnostic =
  | Readonly<{ kind: "rejected"; reason: string; protocolVersion: 1 | 2 }>
  | Readonly<{ kind: "unattributed" }>;

/** The diagnostic exactly as an extraction-route retry carries it: for a
 *  rejected attempt, the bytes `waveRetryDiagnostic` persists. */
const extractionWaveRetryDiagnostic = (diagnostic: WaveReviewerRetryDiagnostic): string =>
  diagnostic.kind === "rejected"
    ? waveRetryDiagnostic(diagnostic.reason, diagnostic.protocolVersion)
    : UNATTRIBUTED_WAVE_RETRY_DIAGNOSTIC;

/**
 * Compose the attempt-2 appendix for the request's issued route. An extraction
 * route carries the canonical extraction diagnostic unchanged. An emission
 * route closes with the fresh-spawn tool rule instead of the extraction
 * instruction: a current (v2) rejection keeps its preamble and bounded reason
 * and swaps only the closing action; any other diagnostic gains the tool rule
 * after it.
 */
export function waveReviewerRetryAppendix(
  route: IssuedSpawnEmissionRoute,
  diagnostic: WaveReviewerRetryDiagnostic,
): string {
  if (route.kind !== "emission") return extractionWaveRetryDiagnostic(diagnostic);
  const lead = diagnostic.kind === "rejected" && diagnostic.protocolVersion === 2
    ? currentWaveRetryLead(diagnostic.reason)
    : extractionWaveRetryDiagnostic(diagnostic);
  return `${lead}\n\n${reviewerRetryInstruction(route)}`;
}

/**
 * Parse the persisted `wave-review-attempt-1-rejection` section back into its
 * canonical shape. The label alone is not authority — an attacker who can write
 * to the run directory could reuse it — so compatibility with a persisted
 * attempt-2 context requires the section bytes to be exactly
 * `<fixed preamble><non-empty reason>\n\n<fixed schema tail>`.
 */
export function parseWaveRetryDiagnosticSection(
  bytes: Iterable<number>,
  protocolVersion: 1 | 2,
): Readonly<{ ok: true; reason: string }> | Readonly<{ ok: false; message: string }> {
  let text: string;
  try {
    text = new TextDecoder("utf8", { fatal: true }).decode(Uint8Array.from(bytes));
  } catch {
    return { ok: false, message: "wave attempt-1 rejection section is not valid UTF-8" };
  }
  if (!text.startsWith(WAVE_RETRY_PREAMBLE)) {
    return { ok: false, message: "wave attempt-1 rejection section lacks the canonical retry preamble" };
  }
  const remainder = text.slice(WAVE_RETRY_PREAMBLE.length);
  const tailMarker = `\n\n${protocolVersion === 1 ? WAVE_RETRY_FIXED_TAIL : CURRENT_WAVE_RETRY_TAIL}`;
  const markerIndex = remainder.indexOf(tailMarker);
  if (markerIndex < 0 || remainder.slice(markerIndex + tailMarker.length) !== "") {
    return { ok: false, message: "wave attempt-1 rejection section is not one canonical diagnostic-rich retry" };
  }
  const reason = remainder.slice(0, markerIndex);
  if (protocolVersion === 2 && new TextEncoder().encode(reason).length > 2048) {
    return { ok: false, message: "current Wave retry diagnostic exceeds its byte bound" };
  }
  if (reason.trim().length === 0) {
    return { ok: false, message: "wave attempt-1 rejection section carries an empty parser rejection reason" };
  }
  return { ok: true, reason };
}
