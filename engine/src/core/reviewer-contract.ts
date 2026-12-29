/** Reviewer wire definitions only: no issuance, Findings behavior, or shell authority. */
import { z } from "zod/v4";
import { parseReviewPath } from "./review-packet";
import { sha256Hex } from "./digest";
import { readExactDataRecord } from "./orchestration-contract/bytes";
import { canonicalRecord, failure, success, type ArtifactDigest, type DomainResult, type NonEmpty } from "./orchestration-contract/identity";

export const STANDALONE_REVIEW_SUBJECT = "standalone-review";

export const REVIEWER_PAYLOAD_LIMITS = Object.freeze({
  bytes: 1_048_576, depth: 32, findings: 128, priorFindings: 4_096,
  concise: 4_096, reference: 2_048, narrative: 8_192, traceEntries: 32,
  // Model-reliability ceiling for retry guidance: payloads above this size
  // routinely break strict JSON in agent emissions (long re-verification
  // reasons quoting source text), so the retry diagnostic tells the agent to
  // compress instead of re-emitting a shape that already failed.
  retryGuidanceBytes: 8_500,
});

/** A refusal located by a pointer and, for a grammar defect, a byte offset. */
type ReviewerProtocolDefect = Readonly<{
  kind: "reviewer-protocol-failed";
  code: "authority-unavailable" | "authority-mismatch" | "unsupported-protocol" |
    "payload-too-large" | "invalid-utf8" | "invalid-json" | "duplicate-key" |
    "depth-exceeded" | "invalid-payload" | "binding-mismatch" | "out-of-scope" |
    "invalid-prior-assessments" | "legacy-evidence-failed";
  path: string;
  message: string;
  byteOffset?: number;
  omitted?: never;
}>;

/**
 * The refusal of a prior roster whose only defect is issued prior Finding IDs
 * left out (ADR-0128). It carries them, in issued order, so admission names
 * them and decides what the attempt's omission costs by matching on `code`,
 * never on the wording of `message`. The v5 parse and the v2/v4 ledger binding
 * both produce it, through {@link priorRosterOmission}.
 */
export type PriorRosterOmission = Readonly<{
  kind: "reviewer-protocol-failed";
  code: "omitted-prior-findings";
  path: "/prior_findings";
  message: string;
  omitted: NonEmpty<string>;
  byteOffset?: never;
}>;

/**
 * Where a citation stands in a v6 payload: the claim it backs, the field that
 * holds it and, for a verdict's list, its index. The JSON pointer and the words
 * of a refusal are both rendered from this, in review-citation.ts.
 */
export type CitationPlace =
  | Readonly<{ kind: "prior-finding"; findingId: string; field: VerdictCitingField; index: number }>
  | Readonly<{ kind: "new-finding"; finding: number; field: FindingCitingField }>;

/** One citation of a v6 payload the engine's own bytes refute (ADR-0182): where it stands, the citation itself and what is wrong with it. */
export type CitationDefect = Readonly<{ place: CitationPlace; citation: ReviewCitation; problem: string }>;

/**
 * The refusal of a payload whose citations do not hold. `defects` holds every
 * one, in payload order. `message` lists those that fit its byte budget and
 * counts the rest, so a retry of a payload with very many may not be told each.
 */
export type InvalidCitationsFields = Readonly<{
  kind: "reviewer-protocol-failed";
  code: "invalid-citation";
  path: string;
  message: string;
  defects: NonEmpty<CitationDefect>;
  omitted?: never;
  byteOffset?: never;
}>;

declare const invalidCitationsBrand: unique symbol;
/**
 * {@link InvalidCitationsFields} as `invalidCitations` in review-citation.ts
 * built them, with the message and the pointer of their defects. The brand
 * stops only a value written from scratch: a spread copy keeps it, so no copy
 * may change `message`, `path` or `defects`.
 */
export type InvalidCitations = InvalidCitationsFields & Readonly<{ [invalidCitationsBrand]: true }>;

export type ReviewerProtocolFailure = ReviewerProtocolDefect | PriorRosterOmission | InvalidCitations;
/** The codes of a defect that carries nothing beyond its pointer and message. */
export type ReviewerProtocolDefectCode = ReviewerProtocolDefect["code"];

/** The one constructor of {@link PriorRosterOmission}. */
export function priorRosterOmission(omitted: NonEmpty<string>): PriorRosterOmission {
  return canonicalRecord({
    kind: "reviewer-protocol-failed", code: "omitted-prior-findings", path: "/prior_findings",
    message: `prior_findings leaves out ${omitted.length} issued prior Finding ID(s)`, omitted,
  });
}

const encoder = new TextEncoder();
export function boundedText(maxBytes: number) {
  return z.string().min(1).max(maxBytes).refine((text) =>
    text.trim().length > 0 && !text.includes("\0") &&
    !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(text) &&
    encoder.encode(text).byteLength <= maxBytes,
  ).describe(`1–${maxBytes} UTF-8 bytes; non-whitespace; no NUL or unpaired Unicode surrogates. Preserve accepted contents exactly.`);
}
const concise = boundedText(REVIEWER_PAYLOAD_LIMITS.concise);
const reference = boundedText(REVIEWER_PAYLOAD_LIMITS.reference);
const narrative = boundedText(REVIEWER_PAYLOAD_LIMITS.narrative);
const traceEntries = z.tuple([narrative]).rest(narrative).check(z.maxLength(REVIEWER_PAYLOAD_LIMITS.traceEntries)).readonly();
/*
 * One finding's grammar, built over what its two references are: free text up
 * to v5, a typed citation from v6 (ADR-0182). The v2 schemas below are these
 * builders over the free-text reference, so their bytes stay the frozen ones.
 */
const evidenceOver = <R extends z.ZodType>(cited: R) => z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("reproduction"), execution: z.enum(["not-executed", "reviewer-reported"]),
    setup: narrative, input: narrative, observed: narrative, expected: narrative, reference: cited,
  }).readonly(),
  z.strictObject({
    kind: z.literal("execution-trace"), preconditions: traceEntries, steps: traceEntries,
    observed: narrative, expected: narrative, reference: cited,
  }).readonly(),
]);
const basisOver = <E extends z.ZodType, C extends z.ZodType>(evidence: E, contract: C) => z.strictObject({
  evidence,
  violatedContract: z.strictObject({ reference: contract, statement: narrative }).readonly(),
  consequence: z.strictObject({ affected: narrative, preconditions: narrative, impact: narrative, evidenceLimits: narrative }).readonly(),
  truthConfidence: z.number().min(0).max(100),
  severityRationale: concise,
}).readonly();

export const evidenceSchema = evidenceOver(reference);
export type ReviewerEvidence = z.infer<typeof evidenceSchema>;
const basisSchema = basisOver(evidenceSchema, reference);
export type FindingBasis = z.infer<typeof basisSchema>;

const isCanonicalReviewPath = (path: string): boolean => parseReviewPath(path).ok;
const location = {
  file: reference.refine(isCanonicalReviewPath).describe(`1–${REVIEWER_PAYLOAD_LIMITS.reference} UTF-8 bytes; canonical parseReviewPath repository-relative POSIX path; must belong to issued frozen scope (checked by ingress).`).nullable(),
  line: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).nullable(),
  claim: concise,
};
const locationIsConsistent = (draft: Readonly<{ file: string | null; line: number | null }>): boolean =>
  draft.file !== null || draft.line === null;
const draftOver = <B extends z.ZodType>(basis: B) => z.discriminatedUnion("severity", [
  z.strictObject({ severity: z.literal("critical"), ...location, basis })
    .refine(locationIsConsistent, { path: ["line"] }).describe("A null file requires a null line.").readonly(),
  z.strictObject({ severity: z.literal("advisory"), ...location, reason: concise, basis: basis.optional() })
    .refine(locationIsConsistent, { path: ["line"] }).describe("A null file requires a null line. Optional basis must be complete, never null.").readonly(),
]);
export const reviewerDraftV2Schema = draftOver(basisSchema);
export type ReviewerDraftV2 = z.infer<typeof reviewerDraftV2Schema>;

const findings = z.array(reviewerDraftV2Schema).max(REVIEWER_PAYLOAD_LIMITS.findings).readonly();
/** One reviewer-judged prior assessment, as the Wave payload carries it. */
export const priorFindingAssessmentSchema = z.strictObject({
  finding_id: reference, verdict: z.enum(["resolved_by_remediation", "still_present"]), reason: narrative,
}).readonly();
/*
 * Frozen wording: ingress binds a v2/v4 roster in any order (ADR-0110) and
 * refuses an omitted, unissued or repeated ID (ADR-0128), so "in packet order"
 * below over-states what it requires. It stays because this text is part of the
 * issued schema bytes: their SHA-256 is the `schemaDigest` of
 * REVIEWER_PROTOCOL_V2 and WAVE_REVIEWER_PROTOCOL_V4, and every registration,
 * Review Run, accepted review and standalone result binds that exact digest
 * (`exactDescriptor`). Rewording it would make every stored v2/v4 record
 * unloadable. Wave Reviewer Protocol v5 replaced the array with a keyed object
 * whose schema states the obligation exactly.
 */
const priorFindings = z.array(priorFindingAssessmentSchema).max(REVIEWER_PAYLOAD_LIMITS.priorFindings).readonly()
  .describe("Every issued prior Finding ID exactly once in packet order; empty roster requires empty array. Ingress checks the issued roster.");
const standaloneSchema = z.strictObject({ schemaVersion: z.literal(2), kind: z.literal(STANDALONE_REVIEW_SUBJECT), findings }).readonly();
const waveSchema = z.strictObject({
  schemaVersion: z.literal(2), kind: z.literal("wave-review"),
  packetId: z.string().regex(/^[0-9a-f]{64}$/).describe("Must equal the issued Review Packet ID."),
  generation: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).describe("Must equal the issued Review Generation."),
  prior_findings: priorFindings,
  findings,
}).readonly();
const wholePayloadLimits = `Exactly one strict JSON object, at most ${REVIEWER_PAYLOAD_LIMITS.bytes} UTF-8 bytes, no BOM, duplicate keys or more than ${REVIEWER_PAYLOAD_LIMITS.depth} nested containers including root. Byte decoder enforces these limits before schema parsing. Evidence is reviewer-reported, never engine proof.`;
export const reviewerPayloadV2Schema = z.discriminatedUnion("kind", [standaloneSchema, waveSchema]).describe(wholePayloadLimits);
export type StandaloneReviewerPayloadV2 = z.infer<typeof standaloneSchema>;
export type WaveReviewerPayloadV2 = z.infer<typeof waveSchema>;
export type ReviewerPayloadV2 = z.infer<typeof reviewerPayloadV2Schema>;

/**
 * The Wave reviewer payload of protocol v4 (ADR-0084): the v2 Wave arm without
 * `packetId` and `generation`. The issued request already names its slot and
 * the Context Packet digest, so the engine binds both from the issued subject;
 * a reviewer that copies them is refused by the strict object. Prior
 * assessments stay required in packet order.
 */
export const waveReviewerPayloadV4Schema = z.strictObject({
  schemaVersion: z.literal(4), kind: z.literal("wave-review"), prior_findings: priorFindings, findings,
}).readonly().describe(`${wholePayloadLimits} The engine binds the Review Packet ID and Review Generation from the issued request; never include them.`);
export type WaveReviewerPayloadV4 = z.infer<typeof waveReviewerPayloadV4Schema>;

/**
 * One prior Finding's verdict in a Wave v5 payload (ADR-0128): the verdict and
 * its reason, under the issued Finding ID as its key, so the ID is copied from
 * the request rather than recalled.
 */
export const priorFindingVerdictSchema = z.strictObject({
  verdict: z.enum(["resolved_by_remediation", "still_present"]), reason: narrative,
}).readonly();
export type PriorFindingVerdictV5 = z.infer<typeof priorFindingVerdictSchema>;

const waveV5Envelope = <P extends z.ZodType>(priorFindings: P) => z.strictObject({
  schemaVersion: z.literal(5), kind: z.literal("wave-review"), prior_findings: priorFindings, findings,
}).readonly().describe(`${wholePayloadLimits} The engine binds the Review Packet ID and Review Generation from the issued request; never include them.`);

/**
 * The Wave Reviewer Protocol v5 schema family (ADR-0128): the v4 envelope with
 * `prior_findings` keyed by prior Finding ID. This generic form is what the v5
 * descriptor's `schemaDigest` binds and what the emission tool registers; no
 * request is issued it. Each request's packet carries
 * {@link waveReviewerPayloadV5Schema} over its own issued roster, and that
 * schema decides admission.
 */
export const waveReviewerPayloadV5TemplateSchema = waveV5Envelope(z.record(reference, priorFindingVerdictSchema).readonly()
  .describe("Keyed by issued prior Finding ID. The issued request's schema names every issued ID as a required key and admits no other key."));
export type WaveReviewerPayloadV5 = z.infer<typeof waveReviewerPayloadV5TemplateSchema>;

/**
 * The schema ONE v5 request issues (ADR-0128): `prior_findings` is an object
 * whose keys are exactly the request's issued prior Finding IDs, each
 * required, no other key admitted. A payload that leaves an issued ID out, or
 * names one that was not issued, does not parse, on any attempt. Order carries
 * no meaning: a key is its own identity.
 */
export function waveReviewerPayloadV5Schema(issuedPriorFindingIds: readonly string[]) {
  return waveV5Envelope(z.strictObject(Object.fromEntries(issuedPriorFindingIds.map((id) => [id, priorFindingVerdictSchema]))).readonly()
    .describe("Exactly the issued prior Finding IDs as keys, each required: give each one its verdict and reason. No other key."));
}

/*
 * Typed citations (ADR-0182): what a v6 reviewer points at, in a form the
 * engine can check against the request it issued. The grammar is here; the
 * check against the issued scope, the frozen bytes and the Spec Index is
 * `citationDefects` in review-citation.ts, which admission runs on every
 * attempt. Each description states what that check requires, so the schema a
 * reviewer reads is the rule its answer is held to.
 */
const citedFile = reference.refine(isCanonicalReviewPath).describe("Canonical repository-relative POSIX path.");
const citedLine = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const lineCitationSchema = z.strictObject({ kind: z.literal("line"), file: citedFile, line: citedLine }).readonly()
  .describe("A line of a file in the frozen scope. Refused when the file is not in the scope or has no such line.");
const absentFileCitationSchema = z.strictObject({ kind: z.literal("absent-file"), file: citedFile }).readonly()
  .describe("A file of the frozen scope that does not exist, for a deleted or missing file. Refused when the file exists.");
const removedCodeCitationSchema = z.strictObject({ kind: z.literal("removed-code"), file: citedFile, text: concise }).readonly()
  .describe("Code the fix deleted from a file of the frozen scope, copied exactly as it was. Refused when the file still contains it.");
const outsideScopeCitationSchema = z.strictObject({ kind: z.literal("outside-scope"), file: citedFile, line: citedLine.nullable() }).readonly()
  .describe("A place in a file outside the frozen scope, never a scoped file; null line only when no line applies. " +
    "In fixedAt and counterEvidence: only the prior Finding's own file, when the frozen source has no entry for it.");
const documentCitationSchema = z.strictObject({ kind: z.literal("document"), file: citedFile, section: reference }).readonly()
  .describe("A section of a rule or other document, by its heading text without the leading # marks. When the document is in the frozen scope, it must have that ATX (#) heading.");
const requirementCitationSchema = z.strictObject({ kind: z.literal("requirement"), id: z.string().regex(/^(?:FR|AS|OOS)-\d{3}$/) }).readonly()
  .describe("A specification entry by its ID, such as FR-001, AS-001 or OOS-001. When the packet has a citable-requirements section, the ID must be listed there.");
const unanchoredCitationSchema = z.strictObject({ kind: z.literal("unanchored"), source: reference }).readonly()
  .describe("Only for a contract with no address in a repository: language, library or protocol semantics, or the issued Task description. Name it.");

/** A non-empty list, its lower bound also in the schema's bytes, where a tuple alone states no `minItems`. */
const citationList = <C extends z.ZodType>(citation: C) =>
  z.tuple([citation]).rest(citation).check(z.minLength(1), z.maxLength(REVIEWER_PAYLOAD_LIMITS.traceEntries)).readonly();
const fixCitationSchema = z.discriminatedUnion("kind", [
  lineCitationSchema, removedCodeCitationSchema, absentFileCitationSchema, outsideScopeCitationSchema,
]);
const evidenceCitationSchema = z.discriminatedUnion("kind", [lineCitationSchema, absentFileCitationSchema, outsideScopeCitationSchema]);
const fixedAtSchema = citationList(fixCitationSchema).describe("Where the fix is.");
const counterEvidenceSchema = citationList(evidenceCitationSchema).describe("Where the defect still shows.");
const contractCitationSchema = z.discriminatedUnion("kind", [
  lineCitationSchema, documentCitationSchema, requirementCitationSchema, outsideScopeCitationSchema, unanchoredCitationSchema,
]);
export type EvidenceCitation = z.infer<typeof evidenceCitationSchema>;
export type ContractCitation = z.infer<typeof contractCitationSchema>;
const reviewCitationSchema = z.union([fixCitationSchema, contractCitationSchema]);
/** Every citation form a v6 payload can carry. */
export type ReviewCitation = z.infer<typeof reviewCitationSchema>;

/** One parsed example of each citation form. */
const CITATION_EXAMPLES: readonly ReviewCitation[] = Object.freeze([
  { kind: "line", file: "src/a.ts", line: 42 },
  { kind: "absent-file", file: "src/deleted.ts" },
  { kind: "removed-code", file: "src/a.ts", text: "the exact deleted code" },
  { kind: "document", file: "rules/architecture.md", section: "Heading text" },
  { kind: "requirement", id: "FR-001" },
  { kind: "outside-scope", file: "src/caller.ts", line: 7 },
  { kind: "unanchored", source: "ECMAScript Array.prototype.sort" },
].map((example) => reviewCitationSchema.parse(example)));
const examplesAdmittedBy = (field: z.ZodType): readonly ReviewCitation[] =>
  Object.freeze(CITATION_EXAMPLES.filter((example) => field.safeParse(example).success));

/**
 * An example of every form each citing field admits, selected by that field's
 * own schema. The wire contract, the task text and a refusal's hint render it,
 * so no wording can offer a form admission refuses.
 */
export const CITATION_FORMS = Object.freeze({
  fixedAt: examplesAdmittedBy(fixCitationSchema),
  counterEvidence: examplesAdmittedBy(evidenceCitationSchema),
  "evidence.reference": examplesAdmittedBy(evidenceCitationSchema),
  "violatedContract.reference": examplesAdmittedBy(contractCitationSchema),
});
/** The v6 payload fields that hold citations: a verdict's lists, then a finding's two references. */
export type CitingField = keyof typeof CITATION_FORMS;
export type VerdictCitingField = "fixedAt" | "counterEvidence";
export type FindingCitingField = Exclude<CitingField, VerdictCitingField>;

const evidenceV6Schema = evidenceOver(evidenceCitationSchema);
export type ReviewerEvidenceV6 = z.infer<typeof evidenceV6Schema>;
const basisV6Schema = basisOver(evidenceV6Schema, contractCitationSchema);
export type FindingBasisV6 = z.infer<typeof basisV6Schema>;
/** A v6 finding: a v2 finding whose two references are typed citations. */
export const reviewerDraftV6Schema = draftOver(basisV6Schema);
export type ReviewerDraftV6 = z.infer<typeof reviewerDraftV6Schema>;
const findingsV6 = z.array(reviewerDraftV6Schema).max(REVIEWER_PAYLOAD_LIMITS.findings).readonly();

/** One prior Finding's verdict in a v6 payload: each verdict carries the citations that back it. */
export const priorFindingVerdictV6Schema = z.discriminatedUnion("verdict", [
  z.strictObject({ verdict: z.literal("resolved_by_remediation"), reason: narrative, fixedAt: fixedAtSchema }).readonly(),
  z.strictObject({ verdict: z.literal("still_present"), reason: narrative, counterEvidence: counterEvidenceSchema }).readonly(),
]);
export type PriorFindingVerdictV6 = z.infer<typeof priorFindingVerdictV6Schema>;

const standaloneReviewerPayloadV6Schema = z.strictObject({
  schemaVersion: z.literal(6), kind: z.literal(STANDALONE_REVIEW_SUBJECT), findings: findingsV6,
}).readonly();
const waveV6Envelope = <P extends z.ZodType>(priorFindings: P) => z.strictObject({
  schemaVersion: z.literal(6), kind: z.literal("wave-review"), prior_findings: priorFindings, findings: findingsV6,
}).readonly();
const WAVE_BINDING_RULE = "The engine binds the Review Packet ID and Review Generation from the issued request; never include them.";

/**
 * The Reviewer Protocol v6 schema family (ADR-0182): one arm for a Wave review
 * and one for an independent standalone review. This generic form is what the
 * v6 descriptor's `schemaDigest` binds and what the emission tool registers. A
 * request is issued only its own arm ({@link reviewerPayloadV6Schema}).
 */
export const reviewerPayloadV6TemplateSchema = z.discriminatedUnion("kind", [
  standaloneReviewerPayloadV6Schema,
  waveV6Envelope(z.record(reference, priorFindingVerdictV6Schema).readonly()
    .describe("Keyed by issued prior Finding ID. The issued request's schema names every issued ID as a required key and admits no other key.")),
]).describe(wholePayloadLimits);
export type ReviewerPayloadV6 = z.infer<typeof reviewerPayloadV6TemplateSchema>;
export type StandaloneReviewerPayloadV6 = Extract<ReviewerPayloadV6, { kind: typeof STANDALONE_REVIEW_SUBJECT }>;
export type WaveReviewerPayloadV6 = Extract<ReviewerPayloadV6, { kind: "wave-review" }>;

/**
 * The review one v6 request belongs to: a standalone review, which issues no
 * prior Findings, or a Wave review over its issued prior Finding IDs.
 */
export type ReviewRosterV6 =
  | Readonly<{ kind: typeof STANDALONE_REVIEW_SUBJECT }>
  | Readonly<{ kind: "wave-review"; priorRoster: readonly string[] }>;

/** The schema ONE v6 request issues: its own arm, a Wave arm keyed by exactly its issued prior Finding IDs. */
export function reviewerPayloadV6Schema(roster: ReviewRosterV6): z.ZodType<ReviewerPayloadV6> {
  if (roster.kind === STANDALONE_REVIEW_SUBJECT) return standaloneReviewerPayloadV6Schema.describe(wholePayloadLimits);
  return waveV6Envelope(z.strictObject(Object.fromEntries(roster.priorRoster.map((id) => [id, priorFindingVerdictV6Schema]))).readonly()
    .describe("Exactly the issued prior Finding IDs as keys, each required: give each one its verdict, its reason and its citations. No other key."),
  ).describe(`${wholePayloadLimits} ${WAVE_BINDING_RULE}`);
}

const jsonSchemaBytes = (schema: z.ZodType): string => JSON.stringify(z.toJSONSchema(schema, {
  target: "draft-2020-12", io: "output", unrepresentable: "throw", cycles: "throw", reused: "ref",
}), null, 2);
export const REVIEWER_PAYLOAD_SCHEMA_V2 = jsonSchemaBytes(reviewerPayloadV2Schema);
export const WAVE_REVIEWER_PAYLOAD_SCHEMA_V4 = jsonSchemaBytes(waveReviewerPayloadV4Schema);
/** The v5 schema family's bytes: what the v5 descriptor digests and the emission tool registers. */
export const WAVE_REVIEWER_PAYLOAD_SCHEMA_V5 = jsonSchemaBytes(waveReviewerPayloadV5TemplateSchema);

/** The v6 schema family's bytes: what the v6 descriptor digests and the emission tool registers. */
export const REVIEWER_PAYLOAD_SCHEMA_V6 = jsonSchemaBytes(reviewerPayloadV6TemplateSchema);

/** The exact `reviewer-payload-schema` bytes a v6 request of `roster` carries. */
export function reviewerPayloadSchemaV6For(roster: ReviewRosterV6): string {
  return jsonSchemaBytes(reviewerPayloadV6Schema(roster));
}

/** The exact `reviewer-payload-schema` bytes a v5 request over `issuedPriorFindingIds` carries. */
export function waveReviewerPayloadSchemaV5For(issuedPriorFindingIds: readonly string[]): string {
  return jsonSchemaBytes(waveReviewerPayloadV5Schema(issuedPriorFindingIds));
}

export const REVIEWER_IMPACT_RUBRIC_V1 = `Classify one assertion per finding. Truth confidence concerns whether that assertion holds; it is not an impact score or a severity formula.

Use critical only for a concrete consequence to supported behavior, safety or authority, an explicit acceptance or verification obligation, or safe operator use that must block this delivery. Identify the affected party or system, supported preconditions, violated contract and evidence limits. Explicit non-negotiable project obligations remain binding; cite the actual obligation and consequence.

Factual incorrectness, high confidence, stylistic preference, architectural shallowness, or a missing test alone does not establish a blocking consequence. Use advisory for a nonblocking correction or improvement, with a concise reason or benefit. A fuller advisory basis is optional, but if supplied must be complete.

For a critical, provide the claim plus evidence or a concrete execution trace, violated contract, consequence, truth confidence, and severity rationale. A reproduction is not universally required. Do not claim execution merely because a command or reference is written down. Reviewer-reported execution is not an engine execution receipt; identify what was not observed or proved.

Use an honest null location rather than invent a file or line. Finding locations must be inside the frozen scope; references supply context, not permission to expand that scope. Assess every prior Finding ID exactly once in packet order when the issued contract requires it. Do not intentionally re-emit a prior Finding as new.

The engine validates structure, attribution, scope, identity, complete evidence and arithmetic. It does not prove truth, impact, reachability, or semantic test adequacy from these fields. Never invent new Finding IDs or numeric tallies; return only the one JSON object required by the issued schema.

The existing Refutation Panel may refute an assertion, including its stated preconditions, contract and consequence, but a true assertion is not refuted merely because its repair seems unimportant. A structurally admitted surviving critical remains blocking. There is no automatic severity downgrade or new severity-dispute action.
`;

export const REVIEWER_OUTPUT_CONTRACT = "Emit exactly one JSON object conforming to reviewer-payload-schema; apply reviewer-impact-rubric. No other final output.";
export const REVIEWER_FIXED_SECTIONS = Object.freeze([
  Object.freeze({ label: "reviewer-payload-schema", text: REVIEWER_PAYLOAD_SCHEMA_V2 }),
  Object.freeze({ label: "reviewer-impact-rubric", text: REVIEWER_IMPACT_RUBRIC_V1 }),
]);
/** The v4 packet carries the v4 Wave schema under the same reserved labels. */
export const WAVE_REVIEWER_FIXED_SECTIONS_V4 = Object.freeze([
  Object.freeze({ label: "reviewer-payload-schema", text: WAVE_REVIEWER_PAYLOAD_SCHEMA_V4 }),
  Object.freeze({ label: "reviewer-impact-rubric", text: REVIEWER_IMPACT_RUBRIC_V1 }),
]);

// New-issuance tool-primary wire wording (FR-020/AS-012; AD-7).

/**
 * The ONE new-issuance tool-primary wire wording (FR-020/AS-012; AD-7),
 * rendered over the route's registry-minted tool name (typed at the
 * binding/route boundaries that feed this render): the exact tool as the
 * PRIMARY final action, no re-emission within the spawn (a second call after
 * a successful one is the duplicate-call ambiguity refusal, ADR-0019), and final-message extraction
 * as the deterministic fallback under the issued payload schema. Kind- and
 * version-generic: the issued binding selects the tool. Extraction-only and
 * archived issued contracts keep `REVIEWER_OUTPUT_CONTRACT` verbatim — this
 * wording is never stamped onto them — and the schema/rubric bytes above are
 * untouched by it; the tool-primary wording joins the stamped fragment only
 * through the stamp pass, never by editing generated shims.
 */
export const reviewerEmissionToolContract = (toolName: string): string =>
  `Emit the required payload by calling the exact tool ${toolName} exactly once, with its arguments carrying the complete issued payload, and make that tool call your primary final action. Never call ${toolName} a second time in this spawn. Only if the tool is unavailable or refuses your arguments, fall back to the final message: exactly one JSON object conforming to the issued payload schema, and nothing else.`;

/**
 * The stamped fragment's tool-primary template (FR-020/AS-012; AD-7): the
 * SAME frozen wording as `reviewerEmissionToolContract()` over the ONE
 * placeholder that stands for the route's registry-minted tool name. The
 * shared fragment is stamped once and cannot name a route-specific tool (the
 * binding is minted per request), so the stamped copy carries the template;
 * substituting the placeholder with the exact issued tool name reproduces the
 * per-spawn render byte-for-byte — one wording, two renderings. Kind- and
 * version-generic: never substitute a different tool or rewrite the template
 * in a shim. Extraction-only and archived issued contracts keep
 * `REVIEWER_OUTPUT_CONTRACT` verbatim; the tool-primary wording joins the
 * stamped fragment only through the stamp pass, never by editing generated
 * shims or the archived references/reviewer-protocol-v1 and v2 fragments
 * (AS-012).
 */
export const REVIEWER_EMISSION_TOOL_CONTRACT_PLACEHOLDER = "<issued emission tool name>";
export const REVIEWER_EMISSION_TOOL_CONTRACT_TEMPLATE: string = reviewerEmissionToolContract(REVIEWER_EMISSION_TOOL_CONTRACT_PLACEHOLDER);

/** The v2 descriptor: standalone review and Wave runs registered before v4. */
export type ReviewerProtocolDescriptorV2 = Readonly<{
  protocol: "loom-reviewer"; version: 2; rubricVersion: 1;
  schemaDigest: ArtifactDigest; rubricDigest: ArtifactDigest;
}>;
/** The v4 descriptor: Wave review only (ADR-0084). Version 4, never 3, so it
 *  cannot collide with the standalone successor v3 descriptor (ADR-0010). */
export type WaveReviewerProtocolDescriptorV4 = Readonly<{
  protocol: "loom-reviewer"; version: 4; rubricVersion: 1;
  schemaDigest: ArtifactDigest; rubricDigest: ArtifactDigest;
}>;
/** The v5 descriptor: Wave review only (ADR-0128). Its digest binds the v5
 *  schema family; each request's packet carries the family's schema over its
 *  own issued roster. */
export type WaveReviewerProtocolDescriptorV5 = Readonly<{
  protocol: "loom-reviewer"; version: 5; rubricVersion: 1;
  schemaDigest: ArtifactDigest; rubricDigest: ArtifactDigest;
}>;
/** The v6 descriptor: Wave and independent standalone review (ADR-0182). Its
 *  digest binds the v6 schema family; each request's packet carries its own
 *  arm of it. */
export type ReviewerProtocolDescriptorV6 = Readonly<{
  protocol: "loom-reviewer"; version: 6; rubricVersion: 1;
  schemaDigest: ArtifactDigest; rubricDigest: ArtifactDigest;
}>;
/** Every descriptor a schema-2 registration can carry; `version` selects the decoder. */
export type ReviewerProtocolDescriptor =
  ReviewerProtocolDescriptorV2 | WaveReviewerProtocolDescriptorV4 | WaveReviewerProtocolDescriptorV5 | ReviewerProtocolDescriptorV6;
/** What an independent standalone review can be registered under: v4 and v5 are Wave-only. */
export type StandaloneReviewerProtocolDescriptor = ReviewerProtocolDescriptorV2 | ReviewerProtocolDescriptorV6;

/**
 * The `protocolVersion` that evidence admitted under a descriptor is stored
 * with: 2 for the free-text references of v2, v4 and v5, 6 for typed citations.
 */
export type EvidenceVersion = 2 | 6;
const EVIDENCE_VERSIONS = Object.freeze({ 2: 2, 4: 2, 5: 2, 6: 6 } as const) satisfies Readonly<Record<ReviewerProtocolDescriptor["version"], EvidenceVersion>>;
export const evidenceVersionOf = ({ version }: ReviewerProtocolDescriptor): EvidenceVersion => EVIDENCE_VERSIONS[version];

export const REVIEWER_PROTOCOL_V2: ReviewerProtocolDescriptorV2 = canonicalRecord({
  protocol: "loom-reviewer", version: 2, rubricVersion: 1,
  schemaDigest: sha256Hex(REVIEWER_PAYLOAD_SCHEMA_V2) as ArtifactDigest,
  rubricDigest: sha256Hex(REVIEWER_IMPACT_RUBRIC_V1) as ArtifactDigest,
});
export const WAVE_REVIEWER_PROTOCOL_V4: WaveReviewerProtocolDescriptorV4 = canonicalRecord({
  protocol: "loom-reviewer", version: 4, rubricVersion: 1,
  schemaDigest: sha256Hex(WAVE_REVIEWER_PAYLOAD_SCHEMA_V4) as ArtifactDigest,
  rubricDigest: sha256Hex(REVIEWER_IMPACT_RUBRIC_V1) as ArtifactDigest,
});
export const WAVE_REVIEWER_PROTOCOL_V5: WaveReviewerProtocolDescriptorV5 = canonicalRecord({
  protocol: "loom-reviewer", version: 5, rubricVersion: 1,
  schemaDigest: sha256Hex(WAVE_REVIEWER_PAYLOAD_SCHEMA_V5) as ArtifactDigest,
  rubricDigest: sha256Hex(REVIEWER_IMPACT_RUBRIC_V1) as ArtifactDigest,
});
export const REVIEWER_PROTOCOL_V6: ReviewerProtocolDescriptorV6 = canonicalRecord({
  protocol: "loom-reviewer", version: 6, rubricVersion: 1,
  schemaDigest: sha256Hex(REVIEWER_PAYLOAD_SCHEMA_V6) as ArtifactDigest,
  rubricDigest: sha256Hex(REVIEWER_IMPACT_RUBRIC_V1) as ArtifactDigest,
});

/**
 * A keyed request's protocol: its descriptor and the issued prior Finding IDs
 * its request schema is built over (v5, ADR-0128; v6, ADR-0182). The roster is
 * a required part of a keyed Wave request, so no packet of one can be built or
 * read without the roster it binds; v2 and v4 issue one schema to every request
 * and take none. A v6 request says which review it belongs to, so a standalone
 * one, which issues no prior Findings, is never a Wave one that lost its roster.
 */
export type WaveRequestProtocolV5 = Readonly<{
  version: 5;
  descriptor: WaveReviewerProtocolDescriptorV5;
  priorRoster: readonly string[];
}>;
export type RequestProtocolV6 = Readonly<{ version: 6; descriptor: ReviewerProtocolDescriptorV6; review: ReviewRosterV6 }>;

/** What one reviewer request is issued under: a roster-free descriptor, a v5 request over its roster, or a v6 request of its review. */
export type ReviewerRequestProtocol =
  ReviewerProtocolDescriptorV2 | WaveReviewerProtocolDescriptorV4 | WaveRequestProtocolV5 | RequestProtocolV6;

/** The review a v6 request over `priorRoster` belongs to. */
export const waveReviewRoster = (priorRoster: readonly string[]): ReviewRosterV6 =>
  Object.freeze({ kind: "wave-review", priorRoster: Object.freeze([...priorRoster]) });
/** The review an independent standalone v6 request belongs to. */
export const STANDALONE_REVIEW_ROSTER: ReviewRosterV6 = Object.freeze({ kind: STANDALONE_REVIEW_SUBJECT });

/**
 * The one mapping from a Wave registration's descriptor and a request's issued
 * prior Finding IDs to the protocol the request is issued under: v5 and v6
 * bind the roster, v2 and v4 ignore it. Issuance and every read of a stored
 * keyed packet go through it, so the roster has one owner.
 */
export function waveRequestProtocol(descriptor: ReviewerProtocolDescriptor, priorRoster: readonly string[]): ReviewerRequestProtocol {
  switch (descriptor.version) {
    case 2:
    case 4: return descriptor;
    case 5: return Object.freeze({ version: 5, descriptor, priorRoster: Object.freeze([...priorRoster]) });
    case 6: return requestProtocolV6(descriptor, waveReviewRoster(priorRoster));
    default: return unsupportedVersion(descriptor);
  }
}

/** The protocol an independent standalone review's request is issued under. */
export function standaloneRequestProtocol(descriptor: StandaloneReviewerProtocolDescriptor): ReviewerRequestProtocol {
  return descriptor.version === 6 ? requestProtocolV6(descriptor, STANDALONE_REVIEW_ROSTER) : descriptor;
}

/** The protocol a v6 request of `review` is issued under. */
export const requestProtocolV6 = (descriptor: ReviewerProtocolDescriptorV6, review: ReviewRosterV6): RequestProtocolV6 =>
  Object.freeze({ version: 6, descriptor, review });

/**
 * A stored keyed packet's `priorRoster` field, or null when it is not one: an
 * array of distinct strings, no more than a request may issue. Whether each ID
 * can be carried by a payload is the issued subject's question, asked at
 * admission against the roster this binds.
 */
export function parseWavePriorRoster(raw: unknown): readonly string[] | null {
  if (!Array.isArray(raw) || raw.length > REVIEWER_PAYLOAD_LIMITS.priorFindings) return null;
  const entries: readonly unknown[] = raw;
  const roster = entries.flatMap((id) => typeof id === "string" ? [id] : []);
  return roster.length === entries.length && new Set(roster).size === roster.length ? Object.freeze(roster) : null;
}

/**
 * A stored v6 packet's `review` field, or null when it is not one: a standalone
 * review without a roster, or a Wave review with a well-formed one.
 */
export function parseReviewRosterV6(raw: unknown): ReviewRosterV6 | null {
  const record = readExactDataRecord(raw, ["kind", "priorRoster"], "review of a v6 request");
  if (!record.ok) return null;
  const { kind, priorRoster } = record.value;
  if (kind === STANDALONE_REVIEW_SUBJECT) return Object.hasOwn(record.value, "priorRoster") ? null : STANDALONE_REVIEW_ROSTER;
  const roster = kind === "wave-review" ? parseWavePriorRoster(priorRoster) : null;
  return roster === null ? null : waveReviewRoster(roster);
}

/**
 * The fixed packet sections a request protocol issues: its schema and the
 * shared rubric. v2 and v4 issue the same bytes to every request; v5 and a v6
 * Wave request issue the schema over the request's own roster (ADR-0128), and a
 * v6 standalone request issues its own arm. A plain switch, not ts-pattern:
 * this contract leaf is audited to import nothing beyond zod and its sibling
 * modules.
 */
export function reviewerFixedSections(protocol: ReviewerRequestProtocol): typeof REVIEWER_FIXED_SECTIONS {
  switch (protocol.version) {
    case 2: return REVIEWER_FIXED_SECTIONS;
    case 4: return WAVE_REVIEWER_FIXED_SECTIONS_V4;
    case 5: return requestFixedSections(waveReviewerPayloadSchemaV5For(protocol.priorRoster));
    case 6: return requestFixedSections(reviewerPayloadSchemaV6For(protocol.review));
    default: return unsupportedVersion(protocol);
  }
}

/** The fixed sections of a request whose schema is its own. */
const requestFixedSections = (schema: string): typeof REVIEWER_FIXED_SECTIONS => Object.freeze([
  Object.freeze({ label: "reviewer-payload-schema", text: schema }),
  Object.freeze({ label: "reviewer-impact-rubric", text: REVIEWER_IMPACT_RUBRIC_V1 }),
]);

const unsupportedVersion = (descriptor: never): never => {
  throw new Error(`unreachable reviewer descriptor version: ${JSON.stringify(descriptor)}`);
};

/** The review programs that register a schema-2 reviewer descriptor. */
export type ReviewerProgram = typeof STANDALONE_REVIEW_SUBJECT | "wave-gate";

const unsupportedDescriptor = (message: string): DomainResult<never, ReviewerProtocolFailure> =>
  failure(canonicalRecord({ kind: "reviewer-protocol-failed", code: "unsupported-protocol", path: "/reviewerProtocol", message }));

function exactDescriptor<D extends ReviewerProtocolDescriptor>(raw: unknown, supported: D): D | null {
  const record = readExactDataRecord(raw, Object.keys(supported), "reviewer descriptor");
  return record.ok && Object.entries(supported).every(([key, value]) => record.value[key] === value) ? supported : null;
}

/** Exact v2 or v6 bytes: what independent standalone review and every standalone result admit. */
export function parseStandaloneReviewerProtocolDescriptor(raw: unknown): DomainResult<StandaloneReviewerProtocolDescriptor, ReviewerProtocolFailure> {
  const descriptor = exactDescriptor(raw, REVIEWER_PROTOCOL_V2) ?? exactDescriptor(raw, REVIEWER_PROTOCOL_V6);
  return descriptor === null
    ? unsupportedDescriptor("Reviewer descriptor must identify the exact supported schema and rubric bytes.")
    : success(descriptor);
}

/** Exact v2, v4, v5 or v6 bytes: what a Wave Gate registration and its Task review state admit. */
export function parseWaveReviewerProtocolDescriptor(raw: unknown): DomainResult<ReviewerProtocolDescriptor, ReviewerProtocolFailure> {
  const descriptor = exactDescriptor(raw, REVIEWER_PROTOCOL_V2) ?? exactDescriptor(raw, WAVE_REVIEWER_PROTOCOL_V4) ??
    exactDescriptor(raw, WAVE_REVIEWER_PROTOCOL_V5) ?? exactDescriptor(raw, REVIEWER_PROTOCOL_V6);
  return descriptor === null
    ? unsupportedDescriptor("Wave reviewer descriptor must identify the exact supported v2, v4, v5 or v6 schema and rubric bytes.")
    : success(descriptor);
}

/** The descriptor parse a review program admits: v4 and v5 are Wave-only. Not a provenance proof. */
export function parseReviewerProtocolDescriptorFor(
  program: ReviewerProgram, raw: unknown,
): DomainResult<ReviewerProtocolDescriptor, ReviewerProtocolFailure> {
  return program === "wave-gate" ? parseWaveReviewerProtocolDescriptor(raw) : parseStandaloneReviewerProtocolDescriptor(raw);
}

/** Executable example; it cannot silently diverge from the actual admission schema. */
export const REVIEWER_PAYLOAD_EXAMPLE_V2: ReviewerPayloadV2 = reviewerPayloadV2Schema.parse({
  schemaVersion: 2, kind: "standalone-review", findings: [{
    severity: "critical", file: null, line: null, claim: "Supported input can be accepted without the required authorization check.",
    basis: {
      evidence: { kind: "execution-trace", preconditions: ["An unauthenticated caller reaches the supported entry point."], steps: ["Trace the entry point to the write without encountering authorization."], observed: "Predicted unauthorized write; not executed.", expected: "Reject before writing.", reference: "Entry-point control flow" },
      violatedContract: { reference: "Project authorization obligation", statement: "Writes require authorization." },
      consequence: { affected: "Stored user data", preconditions: "Unauthenticated supported request", impact: "Unauthorized modification", evidenceLimits: "Static trace only; no execution receipt." },
      truthConfidence: 80, severityRationale: "The reachable authorization violation blocks safe delivery.",
    },
  }],
});

/**
 * The example the stamped Wire Contract shows a reviewer: the common case, a
 * critical and an advisory each at a real file and line. `REVIEWER_PAYLOAD_EXAMPLE_V2`
 * stays location-free because fixtures admit it under scopes of their own, but
 * a reviewer shown `file: null` copies it. Parsed by the admission schema
 * here, so it cannot diverge from what admission accepts.
 */
export const REVIEWER_WIRE_CONTRACT_EXAMPLE_V2: ReviewerPayloadV2 = reviewerPayloadV2Schema.parse({
  schemaVersion: 2, kind: "standalone-review", findings: [
    { ...REVIEWER_PAYLOAD_EXAMPLE_V2.findings[0], file: "src/orders/update-order.ts", line: 42 },
    {
      severity: "advisory", file: "src/orders/update-order.ts", line: 57,
      claim: "The retry loop repeats the lookup the caller already performed.",
      reason: "Passing the loaded order in removes one query per retry; behavior is unchanged.",
    },
  ],
});

/**
 * The Wave v4 example the stamped Wire Contract shows (ADR-0073): no
 * `packetId` or `generation`, one prior assessment and one new finding.
 * Parsed by the v4 admission schema, so it cannot diverge from it.
 */
export const WAVE_REVIEWER_WIRE_CONTRACT_EXAMPLE_V4: WaveReviewerPayloadV4 = waveReviewerPayloadV4Schema.parse({
  schemaVersion: 4, kind: "wave-review",
  prior_findings: [{
    finding_id: "code-reviewer-1", verdict: "resolved_by_remediation",
    reason: "The remediation added the authorization check before the write.",
  }],
  findings: [REVIEWER_WIRE_CONTRACT_EXAMPLE_V2.findings[1]],
});

/**
 * The Wave v5 example the stamped Wire Contract shows (ADR-0128): one issued
 * prior Finding answered under its ID as key, and one new finding. Parsed by
 * the schema a request issued that one ID would carry, so it cannot diverge
 * from what admission accepts.
 */
export const WAVE_REVIEWER_WIRE_CONTRACT_EXAMPLE_V5: WaveReviewerPayloadV5 = waveReviewerPayloadV5Schema(["code-reviewer-1"]).parse({
  schemaVersion: 5, kind: "wave-review",
  prior_findings: { "code-reviewer-1": {
    verdict: "resolved_by_remediation", reason: "The remediation added the authorization check before the write.",
  } },
  findings: [REVIEWER_WIRE_CONTRACT_EXAMPLE_V2.findings[1]],
});

/**
 * The standalone v6 example the stamped Wire Contract shows (ADR-0182): the v2
 * example's critical with its two references as typed citations, and its
 * advisory. Parsed by the schema a standalone request issues.
 */
export const REVIEWER_WIRE_CONTRACT_EXAMPLE_V6: ReviewerPayloadV6 = reviewerPayloadV6Schema({ kind: STANDALONE_REVIEW_SUBJECT }).parse({
  schemaVersion: 6, kind: STANDALONE_REVIEW_SUBJECT, findings: [{
    severity: "critical", file: "src/orders/update-order.ts", line: 42,
    claim: "Supported input can be accepted without the required authorization check.",
    basis: {
      evidence: {
        kind: "execution-trace", preconditions: ["An unauthenticated caller reaches the supported entry point."],
        steps: ["Trace the entry point to the write without encountering authorization."],
        observed: "Predicted unauthorized write; not executed.", expected: "Reject before writing.",
        reference: { kind: "line", file: "src/orders/update-order.ts", line: 42 },
      },
      violatedContract: {
        reference: { kind: "document", file: "docs/security.md", section: "Authorization" }, statement: "Writes require authorization.",
      },
      consequence: {
        affected: "Stored user data", preconditions: "Unauthenticated supported request", impact: "Unauthorized modification",
        evidenceLimits: "Static trace only; no execution receipt.",
      },
      truthConfidence: 80, severityRationale: "The reachable authorization violation blocks safe delivery.",
    },
  }, REVIEWER_WIRE_CONTRACT_EXAMPLE_V2.findings[1]],
});

/**
 * The Wave v6 example the stamped Wire Contract shows (ADR-0182): one issued
 * prior Finding of each verdict, with its citations, and one new finding.
 * Parsed by the schema a request issued those two IDs would carry.
 */
export const WAVE_REVIEWER_WIRE_CONTRACT_EXAMPLE_V6: ReviewerPayloadV6 = reviewerPayloadV6Schema({
  kind: "wave-review", priorRoster: ["code-reviewer-1", "code-reviewer-2"],
}).parse({
  schemaVersion: 6, kind: "wave-review",
  prior_findings: {
    "code-reviewer-1": {
      verdict: "resolved_by_remediation", reason: "The remediation added the authorization check before the write.",
      fixedAt: [{ kind: "line", file: "src/orders/update-order.ts", line: 40 }],
    },
    "code-reviewer-2": {
      verdict: "still_present", reason: "The failed write is still reported as a success.",
      counterEvidence: [{ kind: "line", file: "src/orders/update-order.ts", line: 63 }],
    },
  },
  findings: [REVIEWER_WIRE_CONTRACT_EXAMPLE_V2.findings[1]],
});
