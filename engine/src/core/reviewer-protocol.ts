/** Bounded current wire codec. Version/issuance/scope joins belong to review-output. */
import { printParseErrorCode, visit } from "jsonc-parser";
import {
  CITATION_FORMS, REVIEWER_PAYLOAD_LIMITS, REVIEWER_PAYLOAD_SCHEMA_V6, REVIEWER_IMPACT_RUBRIC_V1,
  REVIEWER_OUTPUT_CONTRACT, REVIEWER_WIRE_CONTRACT_EXAMPLE_V6, reviewerPayloadV2Schema,
  reviewerEmissionToolContract, REVIEWER_EMISSION_TOOL_CONTRACT_PLACEHOLDER, REVIEWER_EMISSION_TOOL_CONTRACT_TEMPLATE,
  WAVE_REVIEWER_WIRE_CONTRACT_EXAMPLE_V4, waveReviewerPayloadV4Schema,
  WAVE_REVIEWER_WIRE_CONTRACT_EXAMPLE_V5, waveReviewerPayloadV5Schema, waveReviewerPayloadV5TemplateSchema, priorRosterOmission,
  WAVE_REVIEWER_WIRE_CONTRACT_EXAMPLE_V6, reviewerPayloadV6Schema, reviewerPayloadV6TemplateSchema,
  type CitingField, type ReviewerPayloadV2, type ReviewerPayloadV6, type ReviewerProtocolDefectCode, type ReviewerProtocolFailure, type ReviewRosterV6,
  type WaveReviewerPayloadV4, type WaveReviewerPayloadV5,
} from "./reviewer-contract";
import {
  REVIEWER_WIRE_CONTRACT_EXAMPLE_V3, STANDALONE_SUCCESSOR_ROSTER_RULE, standaloneReviewerPayloadV3Schema,
  type StandaloneReviewerPayloadV3,
} from "./standalone-lineage-contract";
import { canonicalRecord, failure, nonEmpty, success, type DomainResult } from "./orchestration-contract/identity";
import { isRecord } from "./plain-record";

const encoder = new TextEncoder();
const pointer = (path: readonly PropertyKey[]): string =>
  path.map((key) => `/${String(key).replace(/~/g, "~0").replace(/\//g, "~1")}`).join("");
const rejected = (
  code: ReviewerProtocolDefectCode, message: string, path = "", byteOffset?: number,
): DomainResult<never, ReviewerProtocolFailure> => failure(canonicalRecord({
  kind: "reviewer-protocol-failed", code, path, message,
  ...(byteOffset === undefined ? {} : { byteOffset }),
}));

/**
 * The schema violation in words, bounded. A retry preamble that names only
 * WHERE (`/findings/2/basis/evidence/preconditions`) leaves the agent guessing
 * WHAT — `expected tuple, received string`, the actual defect, sat one field
 * away in the zod issue and was discarded. Bounded because a refinement message
 * may interpolate payload text: the preamble travels to an agent and an
 * operator, so it must not be able to grow with the input.
 */
function violationReason(message: string): string {
  const flat = message.replace(/[\p{Cc}\p{Cf}\p{Cs}]+/gu, " ").trim();
  return flat.length > 240 ? `${flat.slice(0, 240)}…` : flat;
}

/**
 * What a top-level v3 refusal adds (issue #185): reviewers that copied the v2
 * example were told only "expected 3 at /schemaVersion" and copied it again.
 * The successor envelope is named whole, so the retry can rebuild it.
 */
export const STANDALONE_V3_ENVELOPE_HINT =
  'A successor payload is one object with exactly "schemaVersion": 3, "kind": "standalone-successor-review", ' +
  '"lineageDigest", "snapshotDigest", "priorAssessments" and "findings", as the wire contract\'s Successor review section shows.';

/**
 * What a top-level Wave v4 refusal adds (ADR-0084): a reviewer that copied
 * packetId and generation, or the v2 envelope, is told the whole v4 envelope.
 */
export const WAVE_V4_ENVELOPE_HINT =
  'A Wave payload is one object with exactly "schemaVersion": 4, "kind": "wave-review", "prior_findings" and "findings"; ' +
  'never include "packetId" or "generation" — the engine binds them from the issued request.';

/**
 * What a top-level refusal of a keyed Wave payload adds (v5, ADR-0128; v6,
 * ADR-0182): v5 and v6 share the keyed roster, which v4 lacks, so the hint
 * names it beside the envelope. `citationHint` adds v6's citation forms.
 */
const keyedWaveEnvelopeHint = (version: 5 | 6): string =>
  `A Wave payload is one object with exactly "schemaVersion": ${version}, "kind": "wave-review", "prior_findings" and "findings"; ` +
  '"prior_findings" is an object whose keys are exactly the issued prior Finding IDs, as your task\'s skeleton shows; ' +
  'never include "packetId" or "generation" — the engine binds them from the issued request.';
export const WAVE_V5_ENVELOPE_HINT = keyedWaveEnvelopeHint(5);
export const WAVE_V6_ENVELOPE_HINT = keyedWaveEnvelopeHint(6);
export const STANDALONE_V6_ENVELOPE_HINT =
  'A standalone payload is one object with exactly "schemaVersion": 6, "kind": "standalone-review" and "findings".';

/** The issued contracts a payload can be refused under: what a top-level refusal of each adds, and whether its references are citations. */
const ISSUED_CONTRACTS = Object.freeze({
  "v2": { envelope: null, isCited: false },
  "standalone v3": { envelope: STANDALONE_V3_ENVELOPE_HINT, isCited: false },
  "Wave v4": { envelope: WAVE_V4_ENVELOPE_HINT, isCited: false },
  "Wave v5": { envelope: WAVE_V5_ENVELOPE_HINT, isCited: false },
  "standalone v6": { envelope: STANDALONE_V6_ENVELOPE_HINT, isCited: true },
  "Wave v6": { envelope: WAVE_V6_ENVELOPE_HINT, isCited: true },
  "v6": { envelope: `${STANDALONE_V6_ENVELOPE_HINT} ${WAVE_V6_ENVELOPE_HINT}`, isCited: true },
});
type IssuedContract = keyof typeof ISSUED_CONTRACTS;

/** The v6 payload fields that hold citations: exactly the ones {@link CITATION_FORMS} has forms for. */
export const CITING_FIELDS = Object.keys(CITATION_FORMS) as readonly CitingField[];

/** What a verdict's `outside-scope` may name, said beside the form: `citationDefects` in review-citation.ts holds it to this. */
const VERDICT_OUTSIDE_SCOPE_LIMIT = " (only the prior Finding's own file, when the frozen source has no entry for it)";

/** Every form `field` admits, as one example each: the one wording the wire contract, the task and a refusal share (ADR-0182). */
export function citationFormsText(field: CitingField): string {
  const inVerdict = field === "fixedAt" || field === "counterEvidence";
  const forms = CITATION_FORMS[field].map((form) =>
    `${JSON.stringify(form)}${inVerdict && form.kind === "outside-scope" ? VERDICT_OUTSIDE_SCOPE_LIMIT : ""}`);
  return `${inVerdict ? "a non-empty list of" : "one of"} ${forms.join(" or ")}`;
}

/**
 * What a v6 refusal inside a citing field adds: the forms that field admits.
 * The field is read from its place, `/prior_findings/<ID>/<field>` or
 * `/findings/<index>/basis/<field>`, because a Finding ID can spell a field's name.
 */
function citationHint([list, , ...inside]: readonly PropertyKey[]): string {
  const name = (list === "prior_findings" ? inside.slice(0, 1) : inside.slice(1, 3)).map(String).join(".");
  const field = CITING_FIELDS.find((candidate) => candidate === name);
  return field === undefined ? "" : ` "${field}" takes ${citationFormsText(field)}.`;
}

/** What a refusal at `path` adds: the whole envelope at the top level, else the forms of the citing field it stands in. */
function refusalHint(contract: IssuedContract, path: readonly PropertyKey[]): string {
  const { envelope, isCited } = ISSUED_CONTRACTS[contract];
  if (envelope !== null && path.length <= 1) return ` ${envelope}`;
  return isCited ? citationHint(path) : "";
}

type SchemaIssue = Readonly<{ path: readonly PropertyKey[]; message: string }>;

/** The ONE wording of a schema refusal: WHERE (pointer), WHY (the defect) and, where it helps, the envelope or citation forms. */
function schemaRefusal(contract: IssuedContract, issue: SchemaIssue | undefined): DomainResult<never, ReviewerProtocolFailure> {
  const path = issue?.path ?? [];
  return rejected(
    "invalid-payload",
    `Reviewer payload does not conform to the issued ${contract} schema: ${violationReason(issue?.message ?? "no violation reported")}${refusalHint(contract, path)}`,
    pointer(path),
  );
}

/**
 * The characters of `text` that lie OUTSIDE JSON string literals, with their
 * indices. The one place the quote/escape rules live: both scans below consume
 * it, so the depth precheck and candidate extraction cannot disagree about
 * what is inside a string. A quote that opens or closes a string is itself
 * string syntax and is never yielded. Local state never escapes.
 */
function* structuralCharacters(text: string): Generator<readonly [index: number, char: string]> {
  let quoted = false;
  let escaped = false;
  for (let index = 0; index < text.length; index++) {
    const char = text.charAt(index);
    if (quoted) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') quoted = false;
    } else if (char === '"') quoted = true;
    else yield [index, char];
  }
}

/** Only a resource precheck, not another JSON grammar. Local state never escapes. */
function excessiveDepthOffset(text: string): number | null {
  let depth = 0;
  for (const [index, char] of structuralCharacters(text)) {
    if (char === "{" || char === "[") {
      depth++;
      if (depth > REVIEWER_PAYLOAD_LIMITS.depth) return index;
    } else if (char === "}" || char === "]") depth--;
  }
  return null;
}

/**
 * Deterministic extraction for prose-wrapped payloads: the outermost balanced
 * JSON object when exactly one candidate parses as strict JSON. A reviewer's
 * final message that wraps its payload in prose or a code fence still carries
 * the reviewer's own work; the engine extracts it without the orchestrator
 * hand-editing bytes, and the original transcript stays immutable audit
 * evidence. Zero candidates (no JSON) and ambiguity (two or more balanced,
 * parseable objects) fail closed to the bounded retry — only genuinely
 * ambiguous output burns a retry.
 *
 * The scan records spans only from a depth-0 `{` to its matching `}`, so
 * nested payload objects never create additional candidates, and braces
 * inside JSON string values or quoted prose never affect candidate
 * selection. Each candidate must itself JSON.parse — a prose brace pair that
 * forms no valid object is excluded. Local state never escapes: the scan
 * reads its argument and returns the extracted payload bytes.
 */
function extractStrictObject(text: string): { value: unknown; text: string } | null {
  const spans: Array<[number, number]> = [];
  let depth = 0;
  let objectStart = -1;
  for (const [index, char] of structuralCharacters(text)) {
    if (char === "{") {
      if (objectStart === -1) objectStart = index;
      depth += 1;
      continue;
    }
    if (char === "}" && depth > 0) {
      depth -= 1;
      if (depth === 0 && objectStart !== -1) {
        spans.push([objectStart, index + 1]);
        objectStart = -1;
      }
    }
  }
  // Parse each candidate exactly once: a candidate that survives is the
  // reviewer's own payload bytes, already decoded.
  const candidates = spans.flatMap(([start, end]): Array<{ value: unknown; text: string }> => {
    try { return [{ value: JSON.parse(text.slice(start, end)), text: text.slice(start, end) }]; }
    catch { return []; }
  });
  return candidates.length === 1 ? candidates[0] : null;
}

function uniqueMembers(text: string): DomainResult<true, ReviewerProtocolFailure> {
  const objects: Set<string>[] = [];
  let problem: DomainResult<never, ReviewerProtocolFailure> | undefined;
  const visited = visit(text, {
    onObjectBegin: () => { objects.push(new Set()); },
    onObjectEnd: () => { objects.pop(); },
    onObjectProperty: (name, offset, _length, _line, _character, getPath) => {
      const names = objects.at(-1);
      if (names === undefined) {
        problem ??= rejected("invalid-json", "Object member has no enclosing object.");
      } else if (names.has(name)) {
        problem ??= rejected("duplicate-key", "Duplicate decoded object member name.", pointer([...getPath(), name]), encoder.encode(text.slice(0, offset)).byteLength);
      } else names.add(name);
    },
    onError: (_error, offset) => {
      problem ??= rejected("invalid-json", "JSON visitor rejected the payload.", "", encoder.encode(text.slice(0, offset)).byteLength);
    },
  }, { disallowComments: true, allowTrailingComma: false, allowEmptyContent: false });
  if (problem !== undefined) return problem;
  return visited && objects.length === 0
    ? success(true)
    : rejected("invalid-json", "JSON visitor did not complete.");
}

/**
 * First strict-grammar error reported by the same scanner the companion
 * duplicate check uses, or `null` for text the scanner accepts (JSONC-legal
 * single quotes are the only gap; they fall back to the legacy message).
 * Runtime-independent: it never depends on the host engine's JSON.parse
 * error wording (the CLI runs under bun/JSC, whose messages carry no
 * position at all), so the retry diagnostic is identical on every host.
 * Local state never escapes: the scan reads its argument and returns data.
 */
function firstStrictJsonGrammarError(text: string): Readonly<{ code: number; offset: number }> | null {
  let first: Readonly<{ code: number; offset: number }> | null = null;
  visit(text, {
    onError: (code, offset) => {
      first ??= Object.freeze({ code, offset });
    },
  }, { disallowComments: true, allowTrailingComma: false, allowEmptyContent: false });
  return first;
}

/** The payload bytes as text: within the byte budget, BOM-free, valid UTF-8. */
function decodeBoundedUtf8(rawBytes: Uint8Array, maximumBytes: number): DomainResult<string, ReviewerProtocolFailure> {
  if (!Number.isSafeInteger(maximumBytes) || maximumBytes < 1 || rawBytes.byteLength > maximumBytes) {
    return rejected("payload-too-large", `Reviewer payload exceeds ${maximumBytes} UTF-8 bytes.`);
  }
  if (rawBytes[0] === 0xef && rawBytes[1] === 0xbb && rawBytes[2] === 0xbf) {
    return rejected("invalid-utf8", "Reviewer payload must not start with a UTF-8 BOM.", "", 0);
  }
  try {
    return success(new TextDecoder("utf-8", { fatal: true }).decode(rawBytes));
  } catch {
    return rejected("invalid-utf8", "Reviewer payload must contain valid UTF-8.");
  }
}

/** The no-candidate refusal, naming the strict scanner's first grammar error when it has one. */
function strictGrammarRefusal(text: string): DomainResult<never, ReviewerProtocolFailure> {
  const grammar = firstStrictJsonGrammarError(text);
  if (grammar === null) {
    return rejected("invalid-json", "Reviewer payload must be exactly one strict JSON object.");
  }
  const prefix = text.slice(0, grammar.offset);
  const line = (prefix.match(/\n/g)?.length ?? 0) + 1;
  const column = grammar.offset - prefix.lastIndexOf("\n");
  return rejected(
    "invalid-json",
    `Reviewer payload must be exactly one strict JSON object. Parse error: ${printParseErrorCode(grammar.code)} at position ${grammar.offset} (line ${line}, column ${column})`,
    "",
    encoder.encode(prefix).byteLength,
  );
}

/** The decoded payload and the exact bytes it was decoded from: the whole
 *  text when it is strict JSON, else the one extractable object. */
function strictPayload(text: string): DomainResult<{ value: unknown; text: string }, ReviewerProtocolFailure> {
  try {
    return success({ value: JSON.parse(text), text });
  } catch {
    // A prose-wrapped payload still carries the reviewer's own final message;
    // deterministic extraction admits it without hand-editing the original
    // transcript bytes, which stay immutable audit evidence. Zero candidates
    // and ambiguity fail closed to the bounded retry. The retry preamble names
    // the underlying grammar failure so the next attempt can self-correct: the
    // strict scanner reports the exact offending position, which is exactly
    // what an agent needs to find the unescaped quote or unbalanced bracket.
    const extracted = extractStrictObject(text);
    return extracted === null ? strictGrammarRefusal(text) : success(extracted);
  }
}

/** Shared strict byte grammar; callers select a schema explicitly after this parse. */
export function parseBoundedReviewerJson(rawBytes: Uint8Array, maximumBytes: number): DomainResult<unknown, ReviewerProtocolFailure> {
  const decoded = decodeBoundedUtf8(rawBytes, maximumBytes);
  if (!decoded.ok) return decoded;
  const text = decoded.value;
  const depthOffset = excessiveDepthOffset(text);
  if (depthOffset !== null) {
    return rejected("depth-exceeded", "Reviewer payload exceeds 32 nested containers.", "", encoder.encode(text.slice(0, depthOffset)).byteLength);
  }
  const payload = strictPayload(text);
  if (!payload.ok) return payload;
  try {
    const unique = uniqueMembers(payload.value.text);
    if (!unique.ok) return unique;
    return success(payload.value.value);
  } catch {
    return rejected("invalid-payload", "Reviewer payload could not be inspected safely.");
  }
}

/**
 * The retry-facing diagnostic for a rejected reviewer payload. The strict
 * parse already knows WHY (code/message/path/byteOffset) and the caller knows
 * HOW BIG the captured bytes were; the attempt-2 preamble must name both so
 * the next emission can self-correct instead of re-emitting the same shape.
 *
 * The pointer and the byte offset are INDEPENDENT facts: a schema violation
 * reports a JSON pointer and no offset, a grammar violation an offset and no
 * pointer. Rendering the pointer only beside an offset silently dropped it for
 * every schema failure — the rejection an agent most needs located.
 * Above the model-reliability ceiling the guidance tells the agent to compress
 * (long re-verification reasons are the usual size driver); below it, to
 * validate before finalizing. Pure; the caller hands it the failure and the
 * captured byte length.
 */
export function renderReviewerPayloadDiagnostic(
  failure: ReviewerProtocolFailure,
  payloadByteLength: number,
): string {
  const located = `${failure.message}${failure.path === "" ? "" : ` at ${failure.path}`}` +
    (failure.byteOffset === undefined ? "" : ` (byte ${failure.byteOffset})`);
  const guidance = payloadByteLength > REVIEWER_PAYLOAD_LIMITS.retryGuidanceBytes
    ? `keep the final JSON under ${REVIEWER_PAYLOAD_LIMITS.retryGuidanceBytes} bytes — compress re-verification reasons to one sentence per prior finding and escape every quote inside prose`
    : `validate the emitted JSON with JSON.parse before finalizing`;
  return `${located} (payload ${payloadByteLength} bytes; ${guidance})`;
}

/**
 * The draft one `findings` entry carries: a successor (v3) entry's `draft`,
 * or the entry itself (v2, Wave v4). The one statement of where a draft lives
 * in a findings envelope, shared by admission's decoders and the lenient read
 * of a refused attempt (`rejected-attempt-findings`), so the two cannot
 * disagree about it. A v2 or v4 entry that carries `draft` is refused by its
 * strict schema either way.
 */
export function findingsEntryDraft(entry: unknown): unknown {
  return isRecord(entry) && Object.hasOwn(entry, "draft") ? entry.draft : entry;
}

/**
 * An advisory draft whose `basis` is null, read as one without a basis
 * (ADR-0110). An advisory's basis is optional, and a null one says "none" as
 * plainly as an absent key; refusing the whole payload over it would discard
 * every finding beside it. A critical's basis is its evidence, so a null one is
 * left for the schema to refuse.
 */
function withoutNullAdvisoryBasis(draft: unknown): unknown {
  if (!isRecord(draft) || draft.severity !== "advisory" || draft.basis !== null) return draft;
  const { basis: _none, ...rest } = draft;
  return rest;
}

/**
 * A decoded reviewer payload with every findings entry's null advisory basis
 * dropped (ADR-0110): the one tolerance every raw-JSON ingress (the v2, Wave
 * v4 and successor v3 decoders) applies before its schema runs, so the issued
 * schema and every decoder agree on what admission accepts beyond it. The
 * transcript bytes stay the immutable record of what the reviewer wrote.
 */
export function withoutNullAdvisoryBases(payload: unknown): unknown {
  if (!isRecord(payload) || !Array.isArray(payload.findings)) return payload;
  const entries: unknown[] = payload.findings;
  return { ...payload, findings: entries.map((entry) => {
    const draft = findingsEntryDraft(entry);
    const normalized = withoutNullAdvisoryBasis(draft);
    if (normalized === draft) return entry;
    return isRecord(entry) && draft !== entry ? { ...entry, draft: normalized } : normalized;
  }) };
}

export function parseStandaloneReviewerPayloadV3(rawBytes: Uint8Array): DomainResult<StandaloneReviewerPayloadV3, ReviewerProtocolFailure> {
  const decoded = parseBoundedReviewerJson(rawBytes, REVIEWER_PAYLOAD_LIMITS.bytes);
  if (!decoded.ok) return decoded;
  const value = decoded.value;
  if (typeof value === "object" && value !== null && (
    ("priorAssessments" in value && Array.isArray(value.priorAssessments) && value.priorAssessments.length > REVIEWER_PAYLOAD_LIMITS.priorFindings) ||
    ("findings" in value && Array.isArray(value.findings) && value.findings.length > REVIEWER_PAYLOAD_LIMITS.findings))) {
    return rejected("invalid-payload", "Standalone v3 inventory exceeds its pre-copy count budget.");
  }
  const parsed = standaloneReviewerPayloadV3Schema.safeParse(withoutNullAdvisoryBases(value));
  if (parsed.success) return success(parsed.data);
  return schemaRefusal("standalone v3", parsed.error.issues[0]);
}

/** All a decoder needs of a payload schema: its parse. */
type PayloadSchema<P> = Readonly<{
  safeParse(payload: unknown):
    | Readonly<{ success: true; data: P }>
    | Readonly<{ success: false; error: Readonly<{ issues: readonly SchemaIssue[] }> }>;
}>;

/**
 * The one decode of a reviewer payload under a schema: the bounded byte parse,
 * the one tolerance, the schema, then the refusal in its one wording. `issued`
 * is the keyed roster of a request that has one: a payload whose only defect
 * is leaving some of it out is refused as the typed `PriorRosterOmission`.
 */
function decodeUnder<P>(
  contract: IssuedContract, schema: PayloadSchema<P>, rawBytes: Uint8Array, issued: readonly string[] = [],
): DomainResult<P, ReviewerProtocolFailure> {
  const decoded = parseBoundedReviewerJson(rawBytes, REVIEWER_PAYLOAD_LIMITS.bytes);
  if (!decoded.ok) return decoded;
  try {
    const payload = withoutNullAdvisoryBases(decoded.value);
    const parsed = schema.safeParse(payload);
    if (parsed.success) return success(parsed.data);
    const { issues } = parsed.error;
    const roster = isRecord(payload) ? payload.prior_findings : undefined;
    const missing = isRecord(roster) ? issued.filter((id) => !Object.hasOwn(roster, id)) : [];
    // An omission is an issue at an issued key the roster does not have. Any other issue is a defect of its own.
    const omissions = new Set(missing.map((id) => pointer(["prior_findings", id])));
    const defect = issues.find(({ path }) => !omissions.has(pointer(path)));
    const omitted = defect === undefined ? nonEmpty(missing) : null;
    return omitted === null ? schemaRefusal(contract, defect) : failure(priorRosterOmission(omitted));
  } catch {
    // Never expose a dependency exception: it can contain the complete input.
    return rejected("invalid-payload", "Reviewer payload could not be inspected safely.");
  }
}

export function parseReviewerPayloadV2(rawBytes: Uint8Array): DomainResult<ReviewerPayloadV2, ReviewerProtocolFailure> {
  return decodeUnder("v2", reviewerPayloadV2Schema, rawBytes);
}

/** The Wave v4 decoder (ADR-0084): the strict v4 object, no packet identity. */
export function parseWaveReviewerPayloadV4(rawBytes: Uint8Array): DomainResult<WaveReviewerPayloadV4, ReviewerProtocolFailure> {
  return decodeUnder("Wave v4", waveReviewerPayloadV4Schema, rawBytes);
}

/**
 * The Wave v5 decoder one request admits with (ADR-0128): the request's own
 * schema over its issued prior Finding IDs, so a payload missing an issued
 * key, or carrying an unissued one, does not parse. A duplicate key never
 * reaches the schema: the byte parse refuses it. When the only defect is
 * omission, the refusal is the typed {@link PriorRosterOmission} naming the
 * omitted IDs in issued order; any other defect is refused as itself, first.
 */
export function parseWaveReviewerPayloadV5(
  rawBytes: Uint8Array,
  issuedPriorFindingIds: readonly string[],
): DomainResult<WaveReviewerPayloadV5, ReviewerProtocolFailure> {
  return decodeUnder("Wave v5", waveReviewerPayloadV5Schema(issuedPriorFindingIds), rawBytes, issuedPriorFindingIds);
}

/**
 * The Wave v5 family decoder: what the emission tool edge admits, where no
 * request's roster is known. It refuses everything the family refuses
 * (duplicate keys, malformed entries, a wrong envelope); completeness is
 * decided by {@link parseWaveReviewerPayloadV5} at admission.
 */
export function parseWaveReviewerPayloadV5Template(rawBytes: Uint8Array): DomainResult<WaveReviewerPayloadV5, ReviewerProtocolFailure> {
  return decodeUnder("Wave v5", waveReviewerPayloadV5TemplateSchema, rawBytes);
}

/**
 * The v6 decoder one request admits with (ADR-0182): the request's own schema,
 * keyed by its issued prior Finding IDs for a Wave review. It decides shape
 * and completeness; whether the citations hold is `citationDefects`' question,
 * asked at admission beside this parse.
 */
export function parseReviewerPayloadV6(rawBytes: Uint8Array, roster: ReviewRosterV6): DomainResult<ReviewerPayloadV6, ReviewerProtocolFailure> {
  const [contract, issued] = roster.kind === "wave-review" ? ["Wave v6", roster.priorRoster] as const : ["standalone v6", []] as const;
  return decodeUnder(contract, reviewerPayloadV6Schema(roster), rawBytes, issued);
}

/** The v6 family decoder: what the emission tool edge admits, where no request's roster is known. */
export function parseReviewerPayloadV6Template(rawBytes: Uint8Array): DomainResult<ReviewerPayloadV6, ReviewerProtocolFailure> {
  return decodeUnder("v6", reviewerPayloadV6TemplateSchema, rawBytes);
}

/**
 * The stamper consumes this same executable schema, parsed example and exact
 * rubric. The lead contract line stays the retained final-message wording
 * (`REVIEWER_OUTPUT_CONTRACT` — extraction-only requests and the tool
 * fallback); beneath it sits the frozen emission-wording template over its
 * placeholder (FR-020/AS-012; AD-7), which itself states the one-call rule and
 * the final-message fallback, so no second wording restates them. The leading
 * example is the standalone arm at a real file and line. A Wave reviewer that
 * copies it is refused, so the text beneath says so, and each Wave version has
 * its own section and example, conditional on the task's schemaVersion.
 *
 * The schema is shown minified: every reviewer spawn pays for this fragment,
 * and the issued Context Packet already carries the digest-bound bytes. Only
 * this rendering is compact; the schema value, the rubric and the packet
 * sections are untouched, so the protocol descriptor digests are unaffected.
 */
export function renderReviewerWireContract(): string {
  const compactSchema = JSON.stringify(JSON.parse(REVIEWER_PAYLOAD_SCHEMA_V6));
  return [
    REVIEWER_OUTPUT_CONTRACT,
    `If your task names an emission tool, this wording applies instead, with that tool's name in place of ${REVIEWER_EMISSION_TOOL_CONTRACT_PLACEHOLDER}:`,
    `\`\`\`\n${REVIEWER_EMISSION_TOOL_CONTRACT_TEMPLATE}\n\`\`\``,
    `## reviewer-payload-schema\n\nThe schemaVersion 6 \`reviewer-payload-schema\` section in compact form; the packet copy governs, and an older request's packet carries an older schema.\n\n\`\`\`json\n${compactSchema}\n\`\`\``,
    `## Example (standalone-review only)\n\n\`\`\`json\n${JSON.stringify(REVIEWER_WIRE_CONTRACT_EXAMPLE_V6, null, 2)}\n\`\`\``,
    "A Wave request is refused this shape: its payload is `\"kind\": \"wave-review\"` with `prior_findings`, and your task states whether `packetId` and `generation` are required. A request has the `schemaVersion` its packet's `reviewer-payload-schema` names.",
    CITATION_WIRE_SECTION,
    WAVE_V6_WIRE_SECTION,
    V2_WIRE_SECTION,
    WAVE_V5_WIRE_SECTION,
    WAVE_V4_WIRE_SECTION,
    STANDALONE_SUCCESSOR_WIRE_SECTION,
    `## reviewer-impact-rubric\n\n${REVIEWER_IMPACT_RUBRIC_V1}`,
  ].join("\n\n");
}

/**
 * The one statement, in the v6 Wave arm of the wire contract, whose rules the
 * v5 and v4 arms keep, and in both Wave task lines, of what an omitted issued prior costs (ADR-0128): never a default.
 */
export const WAVE_PRIOR_OMISSION_RULE =
  "A payload that leaves an issued prior Finding ID out is refused on every attempt: the first is retried naming the IDs, " +
  "and a final attempt that still leaves one out fails your slot as prior-unassessed, which blocks the Wave Gate until the slot is re-issued. " +
  "The engine never records a verdict you did not give.";

/**
 * The one statement, in the wire contract and the v6 task text, of what the
 * engine does with a citation (ADR-0182).
 */
export const CITATION_RULE =
  "The engine checks a citation into the frozen scope against the frozen bytes, and a requirement ID against the issued list, if any. " +
  "Anything else is checked by form only, so read it yourself. " +
  "A citation that fails refuses the whole payload, and the retry names it. Never invent a place.";

/** The typed citations of a v6 payload: which field takes which forms, read off the schema itself, and what is checked of each form. */
const CITATION_WIRE_SECTION = [
  "## Citations (schemaVersion 6)",
  CITATION_RULE,
  [
    "- Verified: `line`, `absent-file` (the frozen source must list the file as absent; a path without an entry is refused), " +
      "`removed-code` (only that the file no longer has the text, line endings and a leading byte order mark ignored: copy it from the old source yourself), " +
      "a scoped `document` (a .md, .mdx or .markdown file that is text, with that ATX `#` heading outside code blocks), and `requirement` when the packet has a `citable-requirements` section.",
    "- By form only: `outside-scope` (never a path in the frozen scope, but for the exception of a verdict below), any other `document`, `unanchored`, and `requirement` without that section.",
  ].join("\n"),
  [
    `- \`fixedAt\`, required with \`resolved_by_remediation\`: ${citationFormsText("fixedAt")}.`,
    `- \`counterEvidence\`, required with \`still_present\`: ${citationFormsText("counterEvidence")}.`,
    `- \`basis.evidence.reference\`: ${citationFormsText("evidence.reference")}.`,
    `- \`basis.violatedContract.reference\`: ${citationFormsText("violatedContract.reference")}.`,
  ].join("\n"),
].join("\n\n");

/**
 * What a schema-2 payload differs in: the one definition of the "v2 `findings`
 * entry" the older sections below refer to. Its schema is not repeated; a v2
 * request's packet carries it.
 */
const V2_WIRE_SECTION = [
  "## Earlier versions (schemaVersion 2, 3, 4 and 5)",
  "A v2 `findings` entry is the entry above, except that `basis.evidence.reference` and `basis.violatedContract.reference` are plain strings. " +
    "A schemaVersion 2 standalone payload is otherwise the example above.",
].join("\n\n");

/**
 * The Wave v6 arm of the wire contract (ADR-0182). Live v2, v4 and v5 Wave
 * runs share one stamped contract with v6 runs, so each Wave arm is
 * conditional on the task, which names its schemaVersion.
 */
const WAVE_V6_WIRE_SECTION = [
  "## Wave review v6 (wave-review, schemaVersion 6)",
  "Only when your task says the Wave payload is schemaVersion 6. The engine binds the Review Packet ID and Review Generation from your issued request: a payload that carries `packetId` or `generation` is refused.",
  [
    '- `"schemaVersion": 6` and `"kind": "wave-review"`.',
    '- `prior_findings` is an object: one key per issued prior Finding ID, each `{"verdict": "resolved_by_remediation", "reason": "…", "fixedAt": […]}` or `{"verdict": "still_present", "reason": "…", "counterEvidence": […]}`. Your task gives the skeleton with every issued ID already present, and the packet\'s `reviewer-payload-schema` requires exactly those keys; an empty roster takes `{}`. A key that was not issued, or a key written twice, is refused.',
    `- ${WAVE_PRIOR_OMISSION_RULE}`,
    "- `findings` holds only new Findings, each one `findings` entry as above.",
  ].join("\n"),
  `\`\`\`json\n${JSON.stringify(WAVE_REVIEWER_WIRE_CONTRACT_EXAMPLE_V6, null, 2)}\n\`\`\``,
].join("\n\n");

/** An older Wave arm, for a run registered before v6 that is still live: what it differs in from v6, and its example. */
const olderWaveWireSection = (version: 4 | 5, priorFindings: string, example: unknown): string => [
  `## Wave review v${version} (wave-review, schemaVersion ${version})`,
  `Only when your task says the Wave payload is schemaVersion ${version}. The v6 rules hold, so a payload that carries \`packetId\` or \`generation\` is refused, except that:`,
  [
    `- the envelope is \`"schemaVersion": ${version}\` and \`"kind": "wave-review"\`.`,
    `- ${priorFindings}`,
    "- `findings` holds v2 `findings` entries.",
  ].join("\n"),
  `\`\`\`json\n${JSON.stringify(example, null, 2)}\n\`\`\``,
].join("\n\n");

/** The Wave v5 arm (ADR-0128): keyed like v6, with uncited verdicts. */
const WAVE_V5_WIRE_SECTION = olderWaveWireSection(
  5, '`prior_findings` holds `{"verdict": "resolved_by_remediation" | "still_present", "reason": "…"}` per key, never a citation.',
  WAVE_REVIEWER_WIRE_CONTRACT_EXAMPLE_V5,
);

/** The Wave v4 arm (ADR-0084): its priors are an array. */
const WAVE_V4_WIRE_SECTION = olderWaveWireSection(
  4, "`prior_findings` is an array that assesses every issued prior Finding ID once, in any order; an empty roster takes an empty array. An unissued or repeated ID is refused.",
  WAVE_REVIEWER_WIRE_CONTRACT_EXAMPLE_V4,
);

/**
 * The successor arm of the wire contract (issue #185). An explicitly issued
 * standalone successor request is refused every v2 shape, and its payload
 * copies digests a reviewer cannot compute, so the stamped contract names the
 * v3 shape, states the roster rule in the one wording the spawn task and
 * retry also carry (`STANDALONE_SUCCESSOR_ROSTER_RULE`) and shows a parsed v3
 * example. The v3 schema itself is not repeated: the issued packet carries
 * its bytes.
 */
const STANDALONE_SUCCESSOR_WIRE_SECTION = [
  "## Successor review (standalone-successor-review only)",
  "Only when your task says it is an explicitly issued standalone successor v3 request. Every payload above is then refused: the packet's schema section holds the v3 schema, and your payload has this shape.",
  [
    "- `\"schemaVersion\": 3` and `\"kind\": \"standalone-successor-review\"`.",
    `- ${STANDALONE_SUCCESSOR_ROSTER_RULE}`,
    "- `findings` holds only new Findings, each `{\"draft\": <the fields of one v2 findings entry, never the v2 envelope>, \"relation\": {\"kind\": \"independent\"}}`, or `\"distinct-related\"` with a prior's `origin` and a `distinction`.",
  ].join("\n"),
  `\`\`\`json\n${JSON.stringify(REVIEWER_WIRE_CONTRACT_EXAMPLE_V3, null, 2)}\n\`\`\``,
].join("\n\n");

// Route-aware wire-instruction rendering (AD-7; FR-020/AS-012).

/**
 * The closed wire-instruction route of ONE reviewer request — the route
 * decision's own discriminant as data (the admission module owns the
 * route-discriminant projection; the render never re-derives it). The
 * emission arm carries the route's registry-minted tool name, typed at the
 * binding/route boundaries that feed this render; the extraction-only arm
 * its admission reason. A refused route is not representable — the shell
 * throws it fail-closed before any render.
 */
export type ReviewerWireInstructionRoute =
  | Readonly<{ kind: "emission"; toolName: string }>
  | Readonly<{ kind: "extraction-only"; reason: string }>;

/**
 * Route-aware rendered reviewer wire instructions (AD-7, FR-020/AS-012): an
 * emission route renders the frozen tool-primary wording over the exact
 * issued tool; an extraction-only request — an explicit extraction-only
 * surface, an unqualified route, or an archived (schema-1) issued claim —
 * renders the retained final-message contract VERBATIM
 * (`finalMessageContract`, defaulting to the frozen
 * `REVIEWER_OUTPUT_CONTRACT`). Archived issued contracts are never
 * rewritten: a pure route projection that touches no issued packet,
 * schema/rubric or stamped-fragment bytes.
 */
export function renderReviewerWireInstructions(
  route: ReviewerWireInstructionRoute,
  finalMessageContract: string = REVIEWER_OUTPUT_CONTRACT,
): string {
  return route.kind === "emission"
    ? reviewerEmissionToolContract(route.toolName)
    : finalMessageContract;
}
