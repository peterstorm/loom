/** Standalone-only lineage grammar. Parsing establishes data integrity, never publication authority. */
import { z } from "zod/v4";
import {
  boundedText, evidenceSchema, reviewerDraftV2Schema, reviewerDraftV6Schema, REVIEWER_IMPACT_RUBRIC_V1, type ReviewerProtocolFailure,
} from "./reviewer-contract";
import { readExactDataRecord } from "./orchestration-contract/bytes";
import { canonicalRecord, canonicalStructuralEquals, success, failure, type DomainResult, SAFE_AUTHORITY_ID, SHA256_HEX } from "./orchestration-contract/identity";
import { parseReviewPath } from "./review-packet";
import { parseFindingId } from "./findings";
import { sha256Hex } from "./digest";
import { FIX_ROUND_LIMIT, convergenceReportOf, type AttributionCounts, type ReportFacts } from "./fix-round-convergence";
import { checkFixRoundRecord, checkRecordedConvergence, type FixRoundDispositionError } from "./fix-round-disposition";
import { parseGitSha } from "./git-sha";

export const STANDALONE_LINEAGE_LIMITS = Object.freeze({
  retainedBytes: 16_777_216, inventory: 4_096, historyPerOrigin: 64,
  paths: 4_096, schemaBytes: 16_384, responseBytes: 1_048_576,
});
const text = boundedText(8_192);
const reference = boundedText(2_048);
const digest = z.string().regex(SHA256_HEX);
const identity = z.string().regex(SAFE_AUTHORITY_ID);
const role = z.enum(["code-reviewer", "silent-failure-hunter", "pr-test-analyzer", "type-design-analyzer", "comment-analyzer", "architecture-tech-lead", "code-simplifier"]);
const path = reference.refine(value => {
  const parsed = parseReviewPath(value);
  return parsed.ok && parsed.value === value;
});
const locator = reference.refine(value => value.startsWith("/") && !value.includes("\\") &&
  value.slice(1).split("/").every(part => part !== "" && part !== "." && part !== ".."));
export const standalonePublicationReferenceSchema = z.strictObject({ locator, runId: identity, resultDigest: digest }).readonly();
export type StandalonePublicationReference = z.infer<typeof standalonePublicationReferenceSchema>;
const attribution = { runId: identity, requestId: identity, transcriptDigest: digest, role, ordinal: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER) };
export const findingOriginSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("current"), ...attribution }).readonly(),
  z.strictObject({ kind: z.literal("published"), ...attribution, publication: standalonePublicationReferenceSchema }).readonly(),
  z.strictObject({ kind: z.literal("published-successor"), ...attribution, publication: standalonePublicationReferenceSchema }).readonly(),
]);
export type FindingOrigin = z.infer<typeof findingOriginSchema>;
const vote = z.strictObject({ lens: reference, reason: text }).readonly();
const repaired = z.strictObject({ requestId: identity, role, reason: text, change: z.strictObject({ path, description: text }).readonly() }).readonly();
const decisionPublication = z.union([standalonePublicationReferenceSchema,
  z.strictObject({ kind: z.literal("enclosing-publication") }).readonly()]);
const currentAssessment = z.strictObject({ runId: identity, requestId: identity, transcriptDigest: digest,
  contextDigest: digest, role, reason: text, change: z.strictObject({ path, description: text }).readonly(),
  changedInput: z.enum(["observed-changed", "historical-unknown"]),
}).readonly();
const decision = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("adjudication"), publication: decisionPublication,
    lenses: z.array(reference).min(1).max(7).readonly(), threshold: z.number().int().min(1).max(7),
    survives: z.boolean(), refutations: z.array(vote).max(7).readonly(),
    upheldBy: z.array(reference).max(7).readonly(), uncertainFrom: z.array(reference).max(7).readonly(),
  }).readonly(),
  z.strictObject({ kind: z.literal("resolution"), publication: standalonePublicationReferenceSchema,
    snapshotDigest: digest, assessments: z.array(repaired).min(1).max(7).readonly(),
  }).readonly(),
  z.strictObject({ kind: z.literal("successor-resolution"), publication: decisionPublication,
    runId: identity, snapshotDigest: digest, assessments: z.array(currentAssessment).min(1).max(7).readonly(),
  }).readonly(),
]);
/** Rehydrates the shared `FindingId` brand through its sole constructor, so a
 *  parsed row's Finding already carries proven task-local identity. */
const findingId = reference.transform((value, context) => {
  const id = parseFindingId(value);
  if (id !== null) return id;
  context.addIssue({ code: "custom", input: value, message: "Finding id must be a task-local Finding ID" });
  return z.NEVER;
});
const findingIdentity = { id: findingId, agent: role };
const legacyFinding = z.strictObject({ ...findingIdentity, severity: z.enum(["critical", "advisory"]), file: path.nullable(),
  line: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).nullable(), claim: boundedText(4_096),
}).readonly();
/** Identity stays outside the unchanged strict draft grammars: v2's, or v6's for a Finding a v6 review raised (ADR-0182). */
const standaloneStoredFindingSchema = z.union([
  legacyFinding,
  z.strictObject({ protocolVersion: z.literal(2), ...findingIdentity, draft: reviewerDraftV2Schema }).readonly(),
  z.strictObject({ protocolVersion: z.literal(6), ...findingIdentity, draft: reviewerDraftV6Schema }).readonly(),
]);
const standaloneLineageRowSchema = z.strictObject({
  origin: findingOriginSchema, finding: standaloneStoredFindingSchema,
  history: z.array(decision).max(STANDALONE_LINEAGE_LIMITS.historyPerOrigin).readonly(),
}).readonly();
export const standaloneLineageInventorySchema = z.array(standaloneLineageRowSchema).max(STANDALONE_LINEAGE_LIMITS.inventory).readonly();
export type StandaloneLineageRow = z.infer<typeof standaloneLineageRowSchema>;

/** One published disposition revision: its Run Directory, Run and record digest. */
export const standaloneDispositionPublicationReferenceSchema = z.strictObject({ locator, runId: identity, dispositionDigest: digest }).readonly();
const dispositionRevision = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("initial") }).readonly(),
  z.strictObject({ kind: z.literal("correction"), previousDigest: digest }).readonly(),
  z.strictObject({ kind: z.literal("historical-import"), proseReference: reference, prose: boundedText(65_536) }).readonly(),
]);
const dispositionDecision = z.enum(["accepted", "deferred", "dismissed"]);
const dispositionV1Schema = z.strictObject({
  schemaVersion: z.literal(1), source: standalonePublicationReferenceSchema, provenance: z.literal("DECLARED"),
  revision: dispositionRevision,
  entries: z.array(z.strictObject({ origin: digest, decision: dispositionDecision, reason: text }).readonly())
    .max(STANDALONE_LINEAGE_LIMITS.inventory).readonly(),
}).readonly();
/**
 * Which Fix Round a disposition closes (loom#412): the first on its branch, or
 * a later one, named by the previous round's published disposition.
 */
const fixRoundLink = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("first") }).readonly(),
  z.strictObject({ kind: z.literal("later"), previous: standaloneDispositionPublicationReferenceSchema }).readonly(),
]);
/** `instruction` quotes the operator's explicit word this decision carries out, or is null when the decision is the parent's own. */
const dispositionV2Entries = z.array(z.strictObject({ origin: digest, decision: dispositionDecision, reason: text, instruction: text.nullable() }).readonly())
  .max(STANDALONE_LINEAGE_LIMITS.inventory).readonly();
const declaredV2 = {
  schemaVersion: z.literal(2), source: standalonePublicationReferenceSchema, provenance: z.literal("DECLARED"),
  revision: dispositionRevision, round: fixRoundLink,
};
/** The v2 record a parent declares; the engine adds `convergence` when it publishes. */
export const declaredStandaloneDispositionSchema = z.strictObject({ ...declaredV2, entries: dispositionV2Entries }).readonly();
export type DeclaredStandaloneDisposition = z.infer<typeof declaredStandaloneDispositionSchema>;
const count = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const commit = z.string().transform((value, context) => {
  const sha = parseGitSha(value);
  if (sha !== null) return sha;
  context.addIssue({ code: "custom", input: value, message: "not a commit name" });
  return z.NEVER;
});
const roundIdentity = { runId: identity, headRevision: commit };
/** Loose, so a field the rebuild does not give is kept and refused by the comparison. */
const attributionCounts = z.looseObject({ selfInflicted: count, earlier: count, untraceable: count });
const criticalCounts = attributionCounts.extend({ inherited: count });
const countsOf = ({ selfInflicted, earlier, untraceable }: AttributionCounts): AttributionCounts => ({ selfInflicted, earlier, untraceable });
const firstRoundFacts = z.looseObject({ ...roundIdentity, survivingCriticals: count, advisories: count });
/** The rounds of one report, the later ones read by `later`. */
const roundsOf = <T extends z.ZodType>(later: T) => z.tuple([firstRoundFacts], later)
  .refine(rounds => rounds.length <= FIX_ROUND_LIMIT, `a convergence report holds at most ${FIX_ROUND_LIMIT} rounds`);
/** A stored report's rounds, each by its own facts. Its other fields are derived, so they are kept only for the rebuild to compare. Only version 2 traced a round's criticals and told a Fix Review apart. */
const storedReport = z.discriminatedUnion("schemaVersion", [
  z.looseObject({ schemaVersion: z.literal(1), rounds: roundsOf(z.looseObject({ ...roundIdentity, survivingCriticals: count,
    attribution: attributionCounts })) }),
  z.looseObject({ schemaVersion: z.literal(2), rounds: roundsOf(z.looseObject({ ...roundIdentity, kind: z.enum(["later", "fix-review"]),
    criticalAttribution: criticalCounts, attribution: attributionCounts })) }),
]);
/** The facts a stored report's rounds state, without the fields derived from them. */
function reportFactsOf(stored: z.infer<typeof storedReport>): ReportFacts {
  if (stored.schemaVersion === 1) {
    const [first, ...later] = stored.rounds;
    return { schemaVersion: 1, first, later: later.map(({ runId, headRevision, survivingCriticals, attribution }) =>
      ({ runId, headRevision, survivingCriticals, attribution: countsOf(attribution) })) };
  }
  const [first, ...later] = stored.rounds;
  return { schemaVersion: 2, first, later: later.map(({ runId, headRevision, kind, criticalAttribution, attribution }) =>
    ({ runId, headRevision, scope: kind === "fix-review" ? "fix" : "branch", attribution: countsOf(attribution),
      criticalAttribution: { ...countsOf(criticalAttribution), inherited: criticalAttribution.inherited } })) };
}
/**
 * A stored convergence report, read back. Only each round's own facts are
 * read (its run, head, surviving criticals or their attribution counts, and
 * its advisory count or attribution counts); the report is rebuilt from them
 * by the rules of its own schema version, and refused unless the stored one is
 * exactly that rebuild. So a stored verdict, default,
 * trend, share or summary can only be the one its rounds give.
 */
export const fixRoundConvergenceReportSchema = storedReport.transform((stored, context) => {
  const rebuilt = convergenceReportOf(reportFactsOf(stored));
  if (canonicalStructuralEquals(rebuilt, stored)) return rebuilt;
  context.addIssue({ code: "custom", input: stored, message: "the report differs from the one its rounds give" });
  return z.NEVER;
});

type FixRoundRuleIssue = Readonly<{ code: string; message: string; params?: Readonly<Record<string, unknown>> }>;
/** The tag on an issue a Fix Round rule raises, so a reader can quote the rule instead of naming a malformed field. */
const FIX_ROUND_RULE = { fixRoundRule: true } as const;
/** A refinement that raises the rule `check` refuses, tagged as a Fix Round rule. */
const keeping = <T>(check: (value: T) => DomainResult<T, FixRoundDispositionError>) => (value: T, context: z.core.$RefinementCtx<T>): void => {
  const checked = check(value);
  if (!checked.ok) context.addIssue({ code: "custom", input: value, message: checked.error.message, params: FIX_ROUND_RULE });
};
/** The Fix Round rule a refused record broke, in its own words; null when the refusal is a shape fault. */
export const brokenFixRoundRule = (issues: readonly FixRoundRuleIssue[]): string | null =>
  issues.find(issue => issue.code === "custom" && issue.params?.fixRoundRule === true)?.message ?? null;

/**
 * The engine's convergence over the branch's Fix Rounds, oldest first, the
 * last being this disposition's source: each round once, and a report over
 * exactly those rounds.
 */
export const fixRoundConvergenceRecordSchema = z.strictObject({
  rounds: z.array(standalonePublicationReferenceSchema).min(1).max(FIX_ROUND_LIMIT).readonly(),
  report: fixRoundConvergenceReportSchema,
}).superRefine(keeping(checkRecordedConvergence)).readonly();
export type FixRoundConvergenceRecord = z.infer<typeof fixRoundConvergenceRecordSchema>;
/** A v2 record parses only when it keeps the Fix Round rules it can keep on its own (ADR-0160). */
const dispositionV2Schema = z.strictObject({ ...declaredV2, convergence: fixRoundConvergenceRecordSchema, entries: dispositionV2Entries })
  .superRefine(keeping(checkFixRoundRecord)).readonly();
/** A published record: v1 (no round) is read, never newly published; v2 is what the engine publishes now. */
export const standaloneDispositionSchema = z.discriminatedUnion("schemaVersion", [dispositionV1Schema, dispositionV2Schema]);
export type StandaloneDispositionRecord = z.infer<typeof standaloneDispositionSchema>;
export type StandaloneDispositionRecordV2 = z.infer<typeof dispositionV2Schema>;

const reopening = z.strictObject({
  decisionDigest: digest, evidence: evidenceSchema,
  changedConditions: text, currentApplicability: text, evidenceLimits: text,
}).readonly();
const assessment = z.discriminatedUnion("verdict", [
  z.strictObject({ origin: digest, verdict: z.literal("still-present"), reason: text }).readonly(),
  z.strictObject({ origin: digest, verdict: z.literal("not-assessable"), reason: text }).readonly(),
  z.strictObject({ origin: digest, verdict: z.literal("retained"), decisionDigest: digest, reason: text }).readonly(),
  z.strictObject({ origin: digest, verdict: z.literal("repaired"), reason: text, change: z.strictObject({ path, description: text }).readonly() }).readonly(),
  z.strictObject({ origin: digest, verdict: z.literal("reopen"), reason: text, proposal: reopening }).readonly(),
]);
export type StandaloneResolutionAssessment = z.infer<typeof assessment>;
export const standaloneReviewerPayloadV3Schema = z.strictObject({
  schemaVersion: z.literal(3), kind: z.literal("standalone-successor-review"),
  lineageDigest: digest, snapshotDigest: digest,
  priorAssessments: z.array(assessment).max(4_096).readonly(),
  findings: z.array(z.strictObject({ draft: reviewerDraftV2Schema,
    relation: z.discriminatedUnion("kind", [
      z.strictObject({ kind: z.literal("independent") }).readonly(),
      z.strictObject({ kind: z.literal("distinct-related"), origin: digest, distinction: text }).readonly(),
    ]),
  }).readonly()).max(128).readonly(),
}).readonly().describe("Explicit standalone successor envelope only; Finding evidence remains v2. Every issued origin digest exactly once in inventory order. No IDs/counts authored by reviewers. One strict JSON object; 1048576 UTF-8 bytes; depth 32; no duplicate keys/BOM. Repaired requires a relevant changed scoped path; reopening names an exact prior decision and supplies new evidence. Engine joins scope, roster, source and decisions independently.");
export type StandaloneReviewerPayloadV3 = z.infer<typeof standaloneReviewerPayloadV3Schema>;
export const STANDALONE_REVIEWER_SCHEMA_V3 = JSON.stringify(z.toJSONSchema(standaloneReviewerPayloadV3Schema, {
  target: "draft-2020-12", io: "output", unrepresentable: "throw", cycles: "throw", reused: "ref",
}), null, 2);
export const STANDALONE_REVIEWER_PROTOCOL_V3 = Object.freeze({
  protocol: "loom-reviewer", version: 3, rubricVersion: 1,
  schemaDigest: sha256Hex(STANDALONE_REVIEWER_SCHEMA_V3), rubricDigest: sha256Hex(REVIEWER_IMPACT_RUBRIC_V1),
} as const);
export function parseStandaloneReviewerProtocolV3(raw: unknown): DomainResult<typeof STANDALONE_REVIEWER_PROTOCOL_V3, ReviewerProtocolFailure> {
  const record = readExactDataRecord(raw, Object.keys(STANDALONE_REVIEWER_PROTOCOL_V3), "standalone v3 descriptor");
  return record.ok && Object.entries(STANDALONE_REVIEWER_PROTOCOL_V3).every(([key, value]) => record.value[key] === value)
    ? success(STANDALONE_REVIEWER_PROTOCOL_V3)
    : failure(canonicalRecord({ kind: "reviewer-protocol-failed", code: "unsupported-protocol", path: "/reviewerProtocol", message: "Standalone v3 requires its exact schema and unchanged impact rubric." }));
}
/** The issued successor packet's section carrying the Standalone Assessment Roster. */
export const STANDALONE_ASSESSMENT_ROSTER_SECTION = "standalone-assessment-roster";

/**
 * How a successor payload uses the roster, in the one wording every prompt
 * surface carries verbatim: the stamped wire contract, the successor spawn
 * task and the attempt-2 retry. Its verdict clause states `verdictsFor` in
 * `standalone-assessment-roster.ts`, whose tests pin the same rule as data.
 */
export const STANDALONE_SUCCESSOR_ROSTER_RULE =
  `Copy every digest from the ${STANDALONE_ASSESSMENT_ROSTER_SECTION} section; never compute one. Copy lineageDigest and snapshotDigest, ` +
  "and give one priorAssessments entry per priors row, in roster order, carrying that row's origin. Each verdict must be one that its row's " +
  "verdicts lists: still-present and repaired only for an active prior, retained and reopen only when the row lists decisions, " +
  "not-assessable whenever you cannot judge the prior. retained copies one of the row's decisions references into decisionDigest, " +
  "reopen into proposal.decisionDigest. A repaired change names a path from the roster's repairablePaths.";

/**
 * The successor payload every reviewer agent file shows (issue #185): one
 * prior repaired against a changed scoped path, one retained by citing a
 * decision reference, one not assessable, and no new Findings. Its digests are
 * placeholders a reviewer copies over from the issued assessment roster.
 * Parsed by the admission schema here, so it cannot diverge from what
 * admission accepts.
 */
export const REVIEWER_WIRE_CONTRACT_EXAMPLE_V3: StandaloneReviewerPayloadV3 = standaloneReviewerPayloadV3Schema.parse({
  schemaVersion: 3, kind: "standalone-successor-review",
  lineageDigest: "1".repeat(64), snapshotDigest: "2".repeat(64),
  priorAssessments: [
    { origin: "a".repeat(64), verdict: "repaired", reason: "The handler now checks the version before writing.",
      change: { path: "src/orders/update-order.ts", description: "Adds the version comparison at line 42." } },
    { origin: "b".repeat(64), verdict: "retained", decisionDigest: "c".repeat(64), reason: "Dismissed by the disposition; nothing changed that bears on it." },
    { origin: "d".repeat(64), verdict: "not-assessable", reason: "Its file is outside what I could read in this scope." },
  ],
  findings: [],
});
export const STANDALONE_REVIEWER_FIXED_SECTIONS_V3 = Object.freeze([
  Object.freeze({ label: "reviewer-payload-schema", text: STANDALONE_REVIEWER_SCHEMA_V3 }),
  Object.freeze({ label: "reviewer-impact-rubric", text: REVIEWER_IMPACT_RUBRIC_V1 }),
]);
/** Historical contexts froze bytes but not modes. Unknown mode is not inferred from today's checkout. */
export const standalonePreviousSnapshotSchema = z.array(z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("present"), path, digest, mode: z.enum(["100644", "100755"]).nullable() }).readonly(),
  z.strictObject({ kind: z.literal("absent"), path }).readonly(),
  z.strictObject({ kind: z.literal("historical-unknown"), path }).readonly(),
])).min(1).max(STANDALONE_LINEAGE_LIMITS.paths).readonly();
export type StandalonePreviousSnapshot = z.infer<typeof standalonePreviousSnapshotSchema>;
const standaloneSnapshotSchema = z.array(z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("present"), path, digest, mode: z.enum(["100644", "100755"]) }).readonly(),
  z.strictObject({ kind: z.literal("absent"), path }).readonly(),
  z.strictObject({ kind: z.literal("historical-unknown"), path }).readonly(),
])).min(1).max(STANDALONE_LINEAGE_LIMITS.paths).readonly();
export type StandaloneSnapshot = z.infer<typeof standaloneSnapshotSchema>;
export const standaloneSuccessorSelectionSchema = z.strictObject({ runId: identity, snapshot: standaloneSnapshotSchema,
  reviewers: z.array(role).min(1).max(7).readonly(),
}).readonly();
