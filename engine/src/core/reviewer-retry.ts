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
import { frameText, type DiagnosticFrame } from "./retry-appendix-frame";
import { escapedPrefix } from "./json-escaped-bytes";
import { REFUSAL_DIAGNOSTIC_BYTES, REJECTED_ATTEMPT_NOTE_BYTES } from "./rejected-attempt-findings";

export { frameText, type DiagnosticFrame } from "./retry-appendix-frame";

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

/** What a v6 retry adds (ADR-0182): the third admission rule. The diagnostic
 *  already names each citation that did not hold; a retry refused for another
 *  reason still has to hear that its citations are checked. */
const CITED_STANDALONE_RETRY_RULE =
  "Every citation is checked as well: it holds against the frozen scope, or the whole payload is refused.";

/** What a successor (schema-3) retry adds: the envelope and the roster rule its
 *  prior assessments are admitted by (issue #185, ADR-0078), in the wording the
 *  spawn task and wire contract carry. Without it, attempt 2 hears the v2-era
 *  rules and a reviewer that copied the v2 shape or a made-up digest repeats it. */
const SUCCESSOR_STANDALONE_RETRY_RULE = [
  "A successor payload also has \"schemaVersion\": 3 and \"kind\": \"standalone-successor-review\".",
  STANDALONE_SUCCESSOR_ROSTER_RULE,
].join("\n");

/**
 * One retry appendix's fixed frame and its one joiner live in the leaf module
 * `retry-appendix-frame.ts` — shared with the dispatch reader that may not
 * import this module (the emission-capability seam would close a cycle). This
 * module owns the WRITERS: every frame a retry appendix can carry.
 */
const rawDiagnostic = (diagnostic: string): string => diagnostic;
const jsonDiagnostic = (diagnostic: string): string => JSON.stringify(diagnostic);

/** A frame from the line blocks on either side of the diagnostic's own line:
 *  each block joins by newline and the diagnostic sits between them after
 *  exactly one newline, so a block's leading blank line is the blank line the
 *  appendix opens with. */
const lineFrame = (
  before: readonly string[],
  after: readonly string[],
  encode: (diagnostic: string) => string = rawDiagnostic,
): DiagnosticFrame => Object.freeze({
  before: `${before.join("\n")}\n`,
  after: `\n${after.join("\n")}`,
  encode,
});

/** The Reviewer Protocol versions a standalone review can be registered under; 1 is a registration without a descriptor. */
export type StandaloneRetryProtocolVersion = 1 | 2 | 3 | 6;

/** The rule each current version's retry adds to the shared two, or null. A new version has to say which. */
const VERSION_RETRY_RULE: Readonly<Record<Exclude<StandaloneRetryProtocolVersion, 1>, string | null>> = Object.freeze({
  2: null, 3: SUCCESSOR_STANDALONE_RETRY_RULE, 6: CITED_STANDALONE_RETRY_RULE,
});

/**
 * The standalone retry appendix: a current attempt states the rules the
 *  admission enforces, an archived v1 one restates the Machine Summary and
 *  scope contract.
 *
 * The frame must NOT presume which admission rule failed. It used to name the
 * frozen-scope validator unconditionally, so a transcript refused for a missing
 * `### Machine Summary` block told the reviewer to fix its scope — the retried
 * agent then re-emitted the same unparseable shape and exhausted the slot. Both
 * failure classes are now stated, with the engine's own diagnostic always
 * present: the caller re-observes it from the run's durable rejection record
 * before rendering, so an appendix with no cause is unrepresentable. `route` is
 * the issued route the attempt-2 render was handed; it selects the closing
 * final action.
 */
export function standaloneRetryAppendixFrame(
  route: IssuedSpawnEmissionRoute,
  protocolVersion: StandaloneRetryProtocolVersion,
): DiagnosticFrame {
  if (protocolVersion === 1) {
    return lineFrame([
      "", "Your previous attempt was rejected by the engine's admission check:", "",
    ], [
      "",
      ...standaloneAdmissionRules(1),
    ]);
  }
  return lineFrame([
    "", "Your previous attempt was rejected by the engine's admission check.",
  ], [
    "", ...standaloneAdmissionRules(protocolVersion), "",
    `This is your final attempt. ${reviewerRetryInstruction(route)}`,
  ], jsonDiagnostic);
}

/** The admission rules a standalone reviewer's result is refused by, as its protocol version states them. */
function standaloneAdmissionRules(protocolVersion: StandaloneRetryProtocolVersion): readonly string[] {
  if (protocolVersion === 1) {
    return [
      "Re-emit the exact required reviewer result. It must satisfy BOTH admission rules:",
      "1. End with a `### Machine Summary` block carrying literal `CRITICAL_COUNT:` and",
      "   `ADVISORY_COUNT:` lines and a fenced ```findings``` block — even when both counts are 0.",
      "2. Every structured finding must name a path strictly inside the frozen scope.",
    ];
  }
  const added = VERSION_RETRY_RULE[protocolVersion];
  return [CURRENT_STANDALONE_RETRY_RULES, ...(added === null ? [] : ["", added])];
}

/**
 * What a restarted reviewer slot's first request says (ADR-0204): that every
 * attempt before it was refused, why, and what those attempts reported, so the
 * fresh reviewer neither repeats the refusal nor loses a finding. It has both
 * its attempts, so it is not told that this one is final.
 */
export function standaloneRestartAppendixFrame(protocolVersion: StandaloneRetryProtocolVersion): DiagnosticFrame {
  return lineFrame([
    "", "Earlier attempts at this review were rejected by the engine's admission check, and none of their findings counted.",
  ], [
    "", "Make your own review. Report each finding named above that holds.",
    "", ...standaloneAdmissionRules(protocolVersion),
  ], jsonDiagnostic);
}

/**
 * The verdict-parse diagnostic, surfaced on a Refutation Panel retry task.
 *
 * A verifier's attempt-2 prompt used to be BYTE-IDENTICAL to attempt 1 — no
 * notice that anything was refused, no reason. The engine re-asked the identical
 * question and got the identical malformed shape back, exhausting the slot and
 * terminal-blocking whole runs. Naming the defect is what makes the retry worth
 * spending.
 */
export const refutationRetryAppendixFrame = (route: IssuedSpawnEmissionRoute): DiagnosticFrame =>
  verdictRetryAppendixFrame(route, "criterion covering every finding id you were given.");

/** The same for an architecture judge (ADR-0213): its verdict ranks candidates.
 *  The reason quotes the judge's own words, so it is encoded: Pi proves this
 *  frame around exactly one line. */
export const panelJudgeRetryAppendixFrame = (route: IssuedSpawnEmissionRoute): DiagnosticFrame =>
  verdictRetryAppendixFrame(route, "criterion ranking every candidate you were given exactly once.", boundedRetryReason);

/** A verdict's retry, closing on what the verdict must `cover`. */
function verdictRetryAppendixFrame(
  route: IssuedSpawnEmissionRoute, cover: string, encode?: DiagnosticFrame["encode"],
): DiagnosticFrame {
  return lineFrame(["", "Your previous attempt was rejected:", ""], route.kind === "emission"
    ? ["", "Re-emit the verdict for the same", cover, reviewerRetryInstruction(route)]
    : [
      "",
      "Your FINAL message must be exactly one JSON object and nothing else — no preamble,",
      "no postscript, no code fences, no second object. Re-emit the verdict for the same",
      cover,
    ], encode);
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
export function securityVerifierRetryAppendixFrame(): DiagnosticFrame {
  return lineFrame(["", "Your previous attempt was rejected:", ""], [
    "",
    `Your FINAL message must be exactly one ${VERIFICATION_RESULT_KIND} JSON object and nothing else, with one verdict per fingerprint in the brief.`,
  ], boundedRetryReason);
}

export type RefutationTranscriptReadDecision =
  | Readonly<{ kind: "verdict"; captured: Uint8Array }>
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
  if (bytes.ok) return Object.freeze({ kind: "verdict" as const, captured: bytes.value });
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

/** A retry reason's escaped-byte budget everywhere but the current Wave reviewer retry. */
const RETRY_REASON_BYTES = 2048;

/**
 * A current Wave reviewer retry reason's escaped-byte budget (ADR-0110): the
 * refusal's diagnostic budget plus the refused attempt's findings note budget,
 * each bounded on its own (`refusalDiagnostic`), so the retry hears every
 * finding the refused attempt reported and the note is never what this bound
 * cuts. Defined as their sum, so neither part can grow past it. A section an
 * earlier engine bounded at 2048 bytes is still canonical: its decoded reason
 * re-encodes to the same bytes.
 */
export const WAVE_REVIEWER_RETRY_REASON_BYTES = REFUSAL_DIAGNOSTIC_BYTES + REJECTED_ATTEMPT_NOTE_BYTES;

/** The bounded JSON escape of a retry reason: raw characters are admitted
 *  while their escape fits the budget, then the collected prefix is encoded
 *  whole. The stored bytes are therefore ALWAYS one valid JSON string — the
 *  old escape-then-truncate could cut mid-escape and store bytes no parse
 *  could invert — and `parseWaveRetryDiagnosticSection` inverts them exactly. */
const boundedJsonReason = (budget: number) => (reason: string): string => JSON.stringify(escapedPrefix(reason, budget));

const boundedRetryReason = boundedJsonReason(RETRY_REASON_BYTES);
const boundedWaveReviewerReason = boundedJsonReason(WAVE_REVIEWER_RETRY_REASON_BYTES);

/** The fixed footer contract a rejected spec-check must follow on retry: the
 *  parser reads finding lines only inside the WAVE…VERDICT block, so findings
 *  written above `SPEC_CHECK_WAVE` never count and the totals cannot match. */
export const SPEC_CHECK_RETRY_TAIL = [
  "Emit the spec-check footer in exactly this order:",
  "SPEC_CHECK_WAVE: <wave>",
  "then every CRITICAL:, HIGH: and MEDIUM: finding line,",
  "then SPEC_CHECK_CRITICAL_COUNT, SPEC_CHECK_HIGH_COUNT, SPEC_CHECK_MEDIUM_COUNT and SPEC_CHECK_VERDICT last.",
  "Finding lines above SPEC_CHECK_WAVE are not read, and each count must equal its finding lines.",
  "Begin each CRITICAL: line you add yourself with the FR-, AS- or OOS- id it is about.",
].join("\n");

/** The attempt-2 instruction a rejected spec-check sees. Like the reviewer
 *  retry, it names the exact complaint: without it the final attempt is a
 *  blind repeat that reproduces the same defect. */
export function specCheckRetryAppendixFrame(): DiagnosticFrame {
  return Object.freeze({
    before: WAVE_RETRY_PREAMBLE,
    after: `\n\n${SPEC_CHECK_RETRY_TAIL}`,
    encode: boundedRetryReason,
  });
}

/** The persisted Wave reviewer retry diagnostic's frame for an issued protocol
 *  version: archived v1 restates the review_lifecycle schema verbatim; current
 *  v2 bounds the reason and closes with the unchanged extraction instruction. */
export function waveRetryDiagnosticFrame(protocolVersion: 1 | 2): DiagnosticFrame {
  return Object.freeze({
    before: WAVE_RETRY_PREAMBLE,
    after: `\n\n${protocolVersion === 1 ? WAVE_RETRY_FIXED_TAIL : CURRENT_WAVE_RETRY_TAIL}`,
    encode: protocolVersion === 1 ? rawDiagnostic : boundedWaveReviewerReason,
  });
}

/** The persisted Wave reviewer retry diagnostic for an issued protocol version. */
export function waveRetryDiagnostic(reason: string, protocolVersion: 1 | 2): string {
  return frameText(waveRetryDiagnosticFrame(protocolVersion), reason);
}

/**
 * Compose the attempt-2 appendix for the request's issued route from the
 * rejection reason the retry packet durably carries. An extraction route
 * carries the canonical diagnostic unchanged. An emission route closes with the
 * fresh-spawn tool rule instead of the extraction instruction: a current (v2)
 * rejection keeps its preamble and bounded reason and swaps only the closing
 * action; a v1 rejection gains the tool rule after its archived schema tail.
 *
 * There is no fallback diagnostic. A retry spawn no outstanding retry named
 * used to close with a fixed notice; that arm existed only because the caller
 * could not observe the reason it had already persisted, and a generic notice
 * on a final attempt is a blind repeat with extra words. A caller with no
 * rejection record refuses instead (`retry-appendix-observation.ts`).
 */
export function waveReviewerRetryAppendixFrame(
  route: IssuedSpawnEmissionRoute,
  protocolVersion: 1 | 2,
): DiagnosticFrame {
  const canonical = waveRetryDiagnosticFrame(protocolVersion);
  if (route.kind !== "emission") return canonical;
  return Object.freeze({
    before: WAVE_RETRY_PREAMBLE,
    after: protocolVersion === 2
      ? `\n\n${reviewerRetryInstruction(route)}`
      : `\n\n${WAVE_RETRY_FIXED_TAIL}\n\n${reviewerRetryInstruction(route)}`,
    encode: canonical.encode,
  });
}

/**
 * Parse the persisted `wave-review-attempt-1-rejection` section back into its
 * canonical shape. The label alone is not authority — an attacker who can write
 * to the run directory could reuse it — so compatibility with a persisted
 * attempt-2 context requires the section bytes to be exactly
 * `<fixed preamble><encoded reason>\n\n<fixed schema tail>`, where the encoded
 * reason is what `waveRetryDiagnostic` writes for that protocol version.
 *
 * Parse is the encode's inverse: an archived v1 section carries the raw reason
 * behind the fixed tail, and a current v2 section carries its bounded JSON
 * escape, so v2 returns the DECODED reason — re-rendering it through the same
 * frame must reproduce the persisted bytes exactly. Reading the escape verbatim
 * instead made a re-observation escape the reason a second time, and the words
 * Pi's dispatch check derived never equalled the bytes the drive issued.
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
  const tailMarker = waveRetryDiagnosticFrame(protocolVersion).after;
  const markerIndex = remainder.indexOf(tailMarker);
  if (markerIndex < 0 || remainder.slice(markerIndex + tailMarker.length) !== "") {
    return { ok: false, message: "wave attempt-1 rejection section is not one canonical diagnostic-rich retry" };
  }
  const encoded = remainder.slice(0, markerIndex);
  if (protocolVersion === 1) {
    if (encoded.trim().length === 0) {
      return { ok: false, message: "wave attempt-1 rejection section carries an empty parser rejection reason" };
    }
    return { ok: true, reason: encoded };
  }
  // The v2 section bytes are the bounded JSON escape of the raw reason; the
  // canonical form is the one string whose re-encode is byte-identical, which
  // also enforces the WAVE_REVIEWER_RETRY_REASON_BYTES bound without a
  // separate length check.
  let decoded: unknown;
  try {
    decoded = JSON.parse(encoded);
  } catch {
    return { ok: false, message: "current Wave retry diagnostic is not one bounded JSON escape" };
  }
  if (typeof decoded !== "string" || boundedWaveReviewerReason(decoded) !== encoded) {
    return { ok: false, message: "current Wave retry diagnostic is not one canonical bounded JSON escape" };
  }
  if (decoded.trim().length === 0) {
    return { ok: false, message: "wave attempt-1 rejection section carries an empty parser rejection reason" };
  }
  return { ok: true, reason: decoded };
}
