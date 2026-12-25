/**
 * Finding identity — the prerequisite for adversarial verification.
 *
 * Review findings used to exist only as regex-scraped free text in two parallel
 * `string[]` fields. Nothing tied a line in `critical_findings` to the reviewer
 * that produced it, the file it concerns, or the same line on a later run. That
 * is fine for counting and printing, and useless for anything that must AGREE
 * about which finding is under discussion — which is exactly what a k-of-n
 * refutation vote needs.
 *
 * The identity split here is deliberate and load-bearing:
 *
 *   DraftFinding — what a reviewer emitted. No id, no attribution.
 *   Finding      — a draft plus an id DERIVED from (agent, ordinal).
 *
 * Ids are never agent-chosen. Agents renumber between runs, collide with each
 * other, and reuse ids for different claims; a derived id needs no trust and is
 * stable for the life of the array it lives in. `attributeFindings` is the only
 * place identity is MINTED, so an un-attributed draft cannot be mistaken for an
 * identified one at a type level. (`parseStoredFinding` also produces a
 * `Finding`, but it reads back identity already on disk rather than deriving a
 * new one — which is exactly why `findingsUnionError` has to re-prove
 * uniqueness for a file the minting path never touched.)
 *
 * This module owns the `Task.findings` aggregate: minting identity, reading it
 * back out of an untrusted state file, proving the lockstep invariant at the
 * load boundary, and the four REVIEW-path writers that must keep the
 * authoritative array and its two derived `string[]` views in step —
 * `mergeFindings` (legacy review), `finalizeReviewRun` (packet-bound review),
 * `preserveAcceptedReviewRunFindings` (incomplete-run retirement), and
 * `applyFindingOutcomes` (the panel adjudicated). They live together because
 * the invariant is one invariant; splitting them across modules is how it
 * drifted before.
 *
 * Three further lockstep writers are not review steps: `updateTaskFindings`
 * (the manual operator override), `fixTaskFindings` (`--fix`), and `populatedTask`
 * in TaskGraph Population (the decomposition that first admits a Task to the
 * graph). The first two derive their views through `claimsOfSeverity` here;
 * `populatedTask` admits a Task with no findings at all, so it writes the empty
 * triple directly. All three are
 * held to the same invariant by `findingsLockstepError` at the load boundary —
 * the enumeration of all seven writers lives on `Task.findings` in types.ts.
 *
 * This module owns the Finding/ReviewRun/Refutation SHAPES as well (atl-2):
 * they used to sit in the types.ts catch-all beside `Task`, splitting one
 * domain concept's identity across three layers (shape here-adjacent,
 * invariants here, wire schema in core/reviewer-contract). The shapes moved
 * into this concept's leaf shape volume (core/findings-shape.ts, re-exported
 * here) — the concept's one home — and types.ts re-exports them so the
 * ~105-file import surface is unchanged.
 *
 * Pure module: no I/O, no clock, no randomness.
 */

import type { ReviewStatus, Task } from "../types";
import { parseReviewPath, type HeadSha, type PacketId } from "./review-packet";
import { parseRequestId, parseSlotId, parseOrchestrationRunId, type DomainResult } from "./orchestration-contract";
import { isNoFindingSentinel } from "../utils/no-finding-sentinel";
import { isExactGitSha } from "./git-sha";
import { isRecord } from "./plain-record";
import { scopeCovers } from "./path-coverage";
import {
  REVIEWER_PAYLOAD_LIMITS, evidenceVersionOf, reviewerDraftV2Schema, reviewerDraftV6Schema, reviewerPayloadV2Schema, parseWaveReviewerProtocolDescriptor,
  type EvidenceVersion,
} from "./reviewer-contract";
import { acceptedSubjectDigest, parseSubjectDigest } from "./review-subject";
import { parseDispositionCount } from "./disposition-count";
import { narrowingOf, narrowsRoster, parseReviewNarrowing, parseRoles } from "./review-narrowing";
import {
  parseCitedAssessment, parseCompletedLedgerEntry, parseHistoricalAssessment, parseStoredPriorAssessments, parseStoredPriorUnassessed, parseWireAssessment,
  settlePriorUnassessed, type StoredLedgerProtocol,
} from "./prior-assessment-ledger";

// The Finding/ReviewRun/Refutation SHAPES live in ./findings-shape — a leaf
// volume of this concept (it imports only ./reviewer-contract), so the
// schema-root Task fields in types.ts can bind the vocabulary without a
// cycle: types.ts → findings-shape stays one-way, while this behaviour volume
// keeps its type-only Task/ReviewStatus edge to types.ts. This module owns
// the concept and re-exports the whole shape surface, so "where findings come
// from" stays one answer and every existing import site keeps working.
import { FINDING_SEVERITIES } from "./findings-shape";
import type {
  CitedDraftFinding,
  CitedReviewRun,
  CurrentReviewRun,
  CurrentReviewRunEvidence,
  JudgedPriorFindingAssessment,
  LegacyDraftFinding,
  UncitedDraftFinding,
  DraftFinding,
  Finding,
  FindingId,
  FindingIdentity,
  FindingResolution,
  FindingResolutionAssessment,
  FindingSeverity,
  NonEmptyPriorAssessments,
  NonEmptyRefutations,
  PriorFindingAssessment,
  Refutation,
  RefutedFinding,
  ResolutionLedger,
  ResolvedFinding,
  ReviewRun,
  ReviewRunEvidence,
} from "./findings-shape";
export { FINDING_SEVERITIES, NOT_ASSESSED_REASON, PRIOR_FINDING_VERDICTS } from "./findings-shape";
export type {
  AcceptedReviewAuthority,
  CarriedReviewRunSlotAuthority,
  CitedDraftFinding,
  CitedPriorFindingAssessment,
  CurrentAcceptedReviewAuthority,
  CurrentDraftFinding,
  CurrentReviewRun,
  CurrentReviewRunEvidence,
  CurrentReviewRunSlotAuthority,
  DraftFinding,
  Finding,
  FindingId,
  FindingIdentity,
  FindingResolution,
  FindingResolutionAssessment,
  FindingSeverity,
  IssuedReviewRunSlotAuthority,
  JudgedPriorFindingAssessment,
  LegacyAcceptedReviewAuthority,
  LegacyDraftFinding,
  LegacyReviewRun,
  LegacyReviewRunEvidence,
  LegacyReviewRunSlotAuthority,
  NonEmptyPriorAssessments,
  NonEmptyRefutations,
  NotAssessedPriorFinding,
  PriorFindingAssessment,
  PriorFindingVerdict,
  Refutation,
  RefutedFinding,
  ResolutionLedger,
  ResolvedFinding,
  ReviewRun,
  ReviewRunEvidence,
  ReviewRunSlotAuthority,
  ReviewSlotOrigin,
  SlotBoundReviewRunEvidence,
  UnboundReviewRunEvidence,
} from "./findings-shape";

/** Smart constructor: null when `raw` is not a known severity. */
export function parseFindingSeverity(raw: unknown): FindingSeverity | null {
  return typeof raw === "string" && (FINDING_SEVERITIES as readonly string[]).includes(raw)
    ? (raw as FindingSeverity)
    : null;
}

/** Parse the task-local identity that can be safely composed into a
 * `task-id:finding-id` panel identity. Colons and whitespace would make that
 * composition ambiguous or unparsable. A decimal suffix must also be a safe
 * integer because it participates in monotonic ordinal minting. The only
 * constructor of the `FindingId` brand. */
export function parseFindingId(raw: unknown): FindingId | null {
  if (typeof raw !== "string" || !/^[^:\s]+$/.test(raw)) return null;
  const suffix = /-(\d+)$/u.exec(raw);
  return suffix === null || Number.isSafeInteger(Number(suffix[1])) ? raw as FindingId : null;
}

/**
 * Historical v1 only; current drafts preserve their exact strings and bypass
 * this normalization. Legacy claims reach prompt templates and JSON manifests, so a
 * claim carrying a raw line terminator would break the one-finding-per-line
 * reading the legacy `string[]` views still rely on. Collapsed rather than
 * rejected: a multi-line claim from the JSON block is still a real finding.
 *
 * With respect to LINE TERMINATORS this is a no-op on every legacy path — the
 * line scraper splits on `\n`, so a scraped claim can never contain one. It does
 * also collapse internal space/tab runs (`"foo    bar"` → `"foo bar"`), which is
 * safe because every comparison against the derived views goes through claims
 * normalized here identically — see `removeOnce` and `recoverViewOnlyClaims`.
 */
function collapseWhitespace(claim: string): string {
  return claim.replace(/\s+/g, " ").trim();
}

/**
 * Smart constructor. Returns null for anything that is not a real finding:
 * an empty claim, or a "no findings" sentinel (`none`, `n/a`, …) — the same
 * filter the `string[]` views have always applied, moved to the single place
 * that builds findings so the authoritative array and its derived views cannot
 * disagree about what counts.
 */
export function makeDraftFinding(input: {
  readonly protocolVersion?: never;
  readonly basis?: never;
  readonly reason?: never;
  readonly severity: FindingSeverity;
  readonly claim: string;
  readonly file?: unknown;
  readonly line?: unknown;
}): LegacyDraftFinding | null {
  const claim = collapseWhitespace(input.claim);
  if (claim === "" || isNoFindingSentinel(claim)) return null;
  return {
    severity: input.severity,
    file: parseFindingFile(input.file),
    line: parseFindingLine(input.line),
    claim,
  };
}

/**
 * A file reference is kept only when it is a non-empty single-LINE string.
 *
 * Line terminators are rejected because the claim/file pair is substituted into
 * verifier prompts and the legacy `string[]` views are read one-finding-per-line.
 * Path SHAPE is deliberately not validated — the reviewer's repo-relative path
 * (`src/core/findings.ts`) is taken as given, because the engine has no way to
 * tell a wrong path from an unfamiliar one and a rejected location is strictly
 * worse than an unverified one.
 */
function parseFindingFile(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const file = raw.trim();
  return file === "" || /[\r\n]/.test(file) ? null : file;
}

/** A line reference is kept only when it is a positive safe integer. */
function parseFindingLine(raw: unknown): number | null {
  const line = typeof raw === "string" && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : raw;
  return typeof line === "number" && Number.isSafeInteger(line) && line > 0 ? line : null;
}

/** Build drafts from the legacy severity-grouped claim lists, dropping non-findings. */
export function draftsFromClaims(
  critical: readonly string[],
  advisory: readonly string[],
): readonly LegacyDraftFinding[] {
  return [
    ...critical.map((claim) => makeDraftFinding({ severity: "critical", claim })),
    ...advisory.map((claim) => makeDraftFinding({ severity: "advisory", claim })),
  ].filter((finding): finding is LegacyDraftFinding => finding !== null);
}

/** The derived view the legacy `critical_findings` / `advisory_findings` arrays hold. */
export function claimsOfSeverity(
  findings: readonly DraftFinding[],
  severity: FindingSeverity,
): readonly string[] {
  return findings.filter((finding) => finding.severity === severity).map((finding) => finding.claim);
}

export function reviewFindingCounts(findings: readonly DraftFinding[]): Readonly<{ critical: number; advisory: number }> {
  return Object.freeze({
    critical: findings.filter(({ severity }) => severity === "critical").length,
    advisory: findings.filter(({ severity }) => severity === "advisory").length,
  });
}

function activeFindingAggregate(
  findings: readonly Finding[],
): Pick<Task, "findings" | "critical_findings" | "advisory_findings"> {
  return {
    findings,
    critical_findings: [...claimsOfSeverity(findings, "critical")],
    advisory_findings: [...claimsOfSeverity(findings, "advisory")],
  };
}

/**
 * Remove ONE occurrence of each claim, by value — a multiset difference.
 *
 * The derived `string[]` views can legitimately hold the same claim twice (two
 * reviewers, same wording), so a set-difference would delete a finding nobody
 * refuted, and a set-comparison would reject a graph the writers are allowed to
 * produce. Used three ways: adjudication (`applyFindingOutcomes` retires only
 * the claims it removed), the load-boundary lockstep proof, and the repair path
 * (`fixTaskFindings` recovers exactly the claims no finding accounts for).
 */
export function removeOnce(claims: readonly string[], toRemove: readonly string[]): string[] {
  const remaining = [...claims];
  for (const claim of toRemove) {
    const index = remaining.indexOf(claim);
    if (index >= 0) remaining.splice(index, 1);
  }
  return remaining;
}

/** Id-safe form of an agent name. Normalization makes the trailing ordinal
 *  suffix deterministic for `ordinalOf` and keeps the resulting Finding id safe
 *  when substituted into prompts, JSON key-like tokens, and composite
 *  `task-id:finding-id` panel identities. */
function idSafeAgent(agent: string): string {
  const safe = agent.trim().replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
  return safe === "" ? "agent" : safe;
}

/** The ordinal encoded in `id`, or 0 when `id` was not minted for `safeAgent`.
 *  Reading the ordinal back is what makes minting independent of how many
 *  findings currently sit in the array (see nextOrdinal). */
function ordinalOf(id: string, safeAgent: string): number {
  const match = /^(.*)-(\d+)$/.exec(id);
  if (match === null || match[1] !== safeAgent) return 0;
  const ordinal = Number(match[2]);
  return Number.isSafeInteger(ordinal) ? ordinal : 0;
}

/**
 * The next ordinal for `agent`, given every id this task has EVER minted.
 *
 * Re-review is the reason this exists: `/wave-gate` re-spawns the same reviewer
 * for a blocked task and the merge APPENDS, so restarting at 1 would mint a
 * second `code-reviewer-1` naming a different claim.
 *
 * `refuted` is not optional and not a nicety. `applyFindingOutcomes` MOVES a
 * refuted finding out of `task.findings` and into `task.refuted_findings`, so
 * the active array's length is not a high-water mark. Counting it — which this
 * function used to do — remints an ordinal a refutation record still holds; the
 * duplicate then makes `applyFindingOutcomes`' id filter delete two findings
 * where one was adjudicated, and attaches the panel's reasoning to the wrong
 * claim. Ids must come from a source that removal cannot rewind.
 *
 * `resolved` holds the same retired-ordinal invariant on the remediation side:
 * a resolved Finding is also moved OUT of `task.findings` (into
 * `resolved_findings`), so
 * its id must keep counting toward the high-water mark exactly like a refuted
 * one — otherwise a later re-review could remint an ordinal still held by a
 * resolved record, re-attaching remediation history to a different claim.
 * Production writers always pass it; the default remains only for scoped tests
 * and compatibility helpers that have no resolved-history input.
 */
export function nextOrdinal(
  existing: readonly Finding[],
  refuted: readonly RefutedFinding[],
  agent: string,
  resolved: readonly ResolvedFinding[] = [],
): number {
  const safe = idSafeAgent(agent);
  const minted = [
    ...existing,
    ...refuted.map((record) => record.finding),
    ...resolved.map((record) => record.finding),
  ].map((finding) => ordinalOf(finding.id, safe));
  const highest = Math.max(0, ...minted);
  if (highest >= Number.MAX_SAFE_INTEGER) {
    throw new Error(`finding ordinal space exhausted for ${safe}`);
  }
  return highest + 1;
}

/** Derive identity for a reviewer's drafts. The ONLY place Finding identity is
 *  MINTED. (`parseStoredFinding` also produces `Finding`s, but it reads back
 *  identity already on disk rather than deriving a new one — the module header
 *  draws the same distinction.) */
export function attributeFindings(
  drafts: readonly DraftFinding[],
  agent: string,
  startOrdinal = 1,
  provenance?: { readonly generation: number; readonly packetId: string },
): readonly Finding[] {
  const safe = idSafeAgent(agent);
  const endOrdinal = startOrdinal + Math.max(0, drafts.length - 1);
  if (!Number.isSafeInteger(startOrdinal) || startOrdinal < 1 || !Number.isSafeInteger(endOrdinal)) {
    throw new Error("finding identity minting requires positive safe ordinals");
  }
  if (provenance !== undefined && (!Number.isSafeInteger(provenance.generation) || provenance.generation < 0)) {
    throw new Error("finding provenance generation must be a non-negative safe integer");
  }
  return drafts.map((draft, index) => {
    const id = parseFindingId(`${safe}-${startOrdinal + index}`);
    if (id === null) throw new Error("finding identity minting produced an invalid id");
    let preserved: DraftFinding | null = draft;
    if (draft.protocolVersion !== undefined) preserved = "id" in draft ? parseStoredFinding(draft) : parseStoredDraft(draft);
    if (preserved === null) throw new Error("finding attribution requires a valid current draft");
    const identity: FindingIdentity = provenance === undefined
      ? { id, agent }
      : { id, agent, review_generation: provenance.generation, review_packet_id: provenance.packetId };
    const finding = { ...preserved, ...identity };
    return preserved.protocolVersion === undefined ? finding : Object.freeze(finding);
  });
}

// ---------------------------------------------------------------------------
// The optional structured Machine Summary block
// ---------------------------------------------------------------------------

/**
 * A fenced ```findings block, if the reviewer emitted one:
 *
 * ```findings
 * [{ "severity": "critical", "file": "src/x.ts", "line": 42, "claim": "..." }]
 * ```
 *
 * Optional by design. `CRITICAL_COUNT` / `ADVISORY_COUNT` remain the reviewer's
 * authoritative tallies. Marker claims and this preferred structured evidence
 * are reconciled as a union: the block contributes file/line structure and may
 * preserve block-only claims, while marker-only claims remain visible too.
 * Verification quality degrades without file/line — it does not break.
 */
const FINDINGS_BLOCK = /^[ \t]*```[ \t]*findings[ \t]*\r?\n([\s\S]*?)^[ \t]*```[ \t]*$/gm;

/** A structured findings block parsed into evidence, or its exact rejection. */
export type FindingsBlockParseResult =
  | Readonly<{ kind: "absent" }>
  | Readonly<{ kind: "rejected"; reason: string }>
  | Readonly<{ kind: "parsed"; drafts: readonly LegacyDraftFinding[] }>;

/** Parse the LAST fenced block; agents may echo the template before their result. */
export function parseFindingsBlockResult(output: string): FindingsBlockParseResult {
  FINDINGS_BLOCK.lastIndex = 0;
  let body: string | null = null;
  for (let match = FINDINGS_BLOCK.exec(output); match !== null; match = FINDINGS_BLOCK.exec(output)) {
    body = match[1];
  }
  if (body === null) return Object.freeze({ kind: "absent" });

  let raw: unknown;
  try {
    raw = JSON.parse(body);
  } catch (error) {
    const cause = error instanceof Error ? error.message : String(error);
    return Object.freeze({ kind: "rejected", reason: `invalid JSON: ${cause}` });
  }
  if (!Array.isArray(raw)) {
    return Object.freeze({ kind: "rejected", reason: "root must be an array" });
  }

  const drafts: LegacyDraftFinding[] = [];
  for (const [index, entry] of raw.entries()) {
    if (!isRecord(entry)) {
      return Object.freeze({ kind: "rejected", reason: `entry ${index} must be an object` });
    }
    const record = entry as Record<string, unknown>;
    const severity = parseFindingSeverity(record.severity);
    if (severity === null) {
      return Object.freeze({ kind: "rejected", reason: `entry ${index}.severity is not critical or advisory` });
    }
    if (typeof record.claim !== "string") {
      return Object.freeze({ kind: "rejected", reason: `entry ${index}.claim must be a string` });
    }
    const draft = makeDraftFinding({ severity, claim: record.claim, file: record.file, line: record.line });
    // A sentinel or empty claim says "none" in structured form; it is not a
    // malformed envelope and does not invalidate sibling findings.
    if (draft !== null) drafts.push(draft);
  }
  return Object.freeze({ kind: "parsed", drafts: Object.freeze(drafts) });
}

// ---------------------------------------------------------------------------
// Reading findings back out of the (untrusted) state file
// ---------------------------------------------------------------------------

/**
 * The ONE definition of a well-formed stored finding.
 *
 * `parseStoredFindings` drops what this rejects; `findingsUnionError` refuses to
 * load it. Sharing the predicate is what keeps "what the load boundary rejects"
 * and "what --fix repairs" the same set — otherwise a graph could be
 * simultaneously unloadable and unrepairable.
 */
function parseStoredFinding(raw: unknown): Finding | null {
  try {
    return readStoredFinding(raw);
  } catch {
    return null;
  }
}

function readStoredFinding(raw: unknown): Finding | null {
  if (!isRecord(raw)) return null;
  const record = raw as Record<string, unknown>;
  const severity = parseFindingSeverity(record.severity);
  if (severity === null || typeof record.claim !== "string") return null;
  const id = typeof record.id === "string" && record.id === record.id.trim()
    ? parseFindingId(record.id)
    : null;
  if (id === null) return null;
  if (typeof record.agent !== "string" || record.agent.trim() === "") return null;
  const current = hasReservedFindingFields(record);
  if (current && Object.keys(record).some((key) => ![
    "protocolVersion", "severity", "file", "line", "claim", "basis", "reason",
    "id", "agent", "review_generation", "review_packet_id",
  ].includes(key))) return null;
  const draftRecord = current
    ? Object.fromEntries(Object.entries(record).filter(([key]) => !["id", "agent", "review_generation", "review_packet_id"].includes(key)))
    : record;
  const draft = parseStoredDraft(draftRecord);
  if (draft !== null && (
    ("file" in record && record.file !== draft.file) ||
    ("line" in record && record.line !== draft.line)
  )) return null;
  const reviewGeneration = record.review_generation;
  if (reviewGeneration !== undefined && (
    typeof reviewGeneration !== "number" || !Number.isSafeInteger(reviewGeneration) || reviewGeneration < 0
  )) return null;
  const packetId = record.review_packet_id;
  if (packetId !== undefined && (typeof packetId !== "string" || !/^[0-9a-f]{64}$/.test(packetId))) {
    return null;
  }
  if ((reviewGeneration === undefined) !== (packetId === undefined)) return null;
  if (draft === null) return null;
  const agent = draft.protocolVersion === undefined ? record.agent.trim() : record.agent;
  const identity: FindingIdentity = reviewGeneration === undefined
    ? { id, agent }
    : { id, agent, review_generation: reviewGeneration, review_packet_id: packetId as string };
  const finding = { ...draft, ...identity };
  return draft.protocolVersion === undefined ? finding : Object.freeze(finding);
}

/** The one definition of a well-formed stored refutation record. */
function parseStoredRefutation(raw: unknown): RefutedFinding | null {
  if (!isRecord(raw)) return null;
  const record = raw as Record<string, unknown>;
  const finding = parseStoredFinding(record.finding);
  if (finding === null) return null;
  if (!Array.isArray(record.refutations) || record.refutations.length === 0) return null;
  const refutations: Refutation[] = [];
  for (const entry of record.refutations) {
    if (!isRecord(entry)) return null;
    const pair = entry as Record<string, unknown>;
    const lens = typeof pair.lens === "string" ? pair.lens.trim() : "";
    const reason = typeof pair.reason === "string" ? pair.reason.trim() : "";
    if (lens === "" || reason === "") return null;
    refutations.push({ lens, reason });
  }
  // Destructured rather than cast: this is the READ boundary, and the check
  // above is what makes the non-emptiness true. Narrowing it here is how the
  // proof reaches the type instead of being re-asserted by every caller.
  const [head, ...tail] = refutations;
  if (head === undefined) return null;
  const nonEmpty: NonEmptyRefutations = [head, ...tail];
  return { finding, refutations: nonEmpty };
}

/**
 * A resolution's per-reviewer ledger entries, each parsed with the reviewer it
 * names, so an entry and its reviewer are one value. Null unless every entry
 * names a reviewer and reads under `parse`.
 */
function parseResolutionAssessments<A extends PriorFindingAssessment>(
  raw: readonly unknown[],
  parse: (raw: unknown) => A | null,
): NonEmptyPriorAssessments<A> | null {
  const assessments = raw.map((entry): FindingResolutionAssessment<A> | null => {
    if (!isRecord(entry) || typeof entry.agent !== "string" || entry.agent.trim() === "") return null;
    const { agent, ...rest } = entry;
    const assessment = parse(rest);
    return assessment === null ? null : { ...assessment, agent: agent.trim() };
  });
  const [first, ...others] = assessments;
  if (first === undefined || first === null) return null;
  const rest = others.filter((assessment): assessment is FindingResolutionAssessment<A> => assessment !== null);
  return rest.length === others.length ? [first, ...rest] : null;
}

/**
 * A resolution's assessments under the ledger of the run that retired its
 * Finding (ADR-0110): an engine-completed ledger (a v2, v4 or v5 run, stamped)
 * admits the engine's `not_assessed` record whatever protocol the Finding was
 * raised under, and a `cited` one (v6) only verdicts with their citations. An
 * unstamped resolution was written by a historical run or
 * before ADR-0110, so its votes are judged only, read as its Finding's
 * protocol was then: exactly for a current Finding, leniently for a historical one.
 */
function parseResolutionLedger(
  finding: Finding,
  stamp: unknown,
  raw: readonly unknown[],
): ResolutionLedger | null {
  if (stamp === "engine-completed") {
    const assessments = parseResolutionAssessments(raw, parseCompletedLedgerEntry);
    return assessments === null ? null : { ledger: "engine-completed", assessments };
  }
  if (stamp === "cited") {
    const assessments = parseResolutionAssessments(raw, parseCitedAssessment);
    return assessments === null ? null : { ledger: "cited", assessments };
  }
  if (stamp !== undefined) return null;
  const assessments = parseResolutionAssessments(raw, finding.protocolVersion === undefined ? parseHistoricalAssessment : parseWireAssessment);
  return assessments === null ? null : { assessments };
}

function parseStoredResolution(raw: unknown): ResolvedFinding | null {
  if (!isRecord(raw)) return null;
  const record = raw as Record<string, unknown>;
  const finding = parseStoredFinding(record.finding);
  if (finding === null || !isRecord(record.resolution)) return null;
  const resolution = record.resolution as Record<string, unknown>;
  if (resolution.kind !== "resolved_by_remediation") return null;
  if (typeof resolution.generation !== "number" || !Number.isSafeInteger(resolution.generation) ||
      resolution.generation < 0) return null;
  if (finding.review_generation !== undefined && resolution.generation <= finding.review_generation) return null;
  if (typeof resolution.packet_id !== "string" || !/^[0-9a-f]{64}$/.test(resolution.packet_id)) return null;
  if (!isExactGitSha(resolution.head_sha)) return null;
  if (!Array.isArray(resolution.expected_agents) || resolution.expected_agents.length === 0 ||
      resolution.expected_agents.some((agent) => typeof agent !== "string" || agent.trim() === "") ||
      new Set(resolution.expected_agents).size !== resolution.expected_agents.length) return null;
  const [firstExpectedAgent, ...remainingExpectedAgents] = resolution.expected_agents as string[];
  if (firstExpectedAgent === undefined) return null;
  const expectedAgents = [firstExpectedAgent, ...remainingExpectedAgents];
  if (!Array.isArray(resolution.assessments) || resolution.assessments.length === 0) return null;
  // A narrowed run's resolution names the roster it was narrowed from (ADR-0094) and is judged by the narrowed rule.
  const narrowedFrom = resolution.narrowed_from === undefined ? undefined : parseNarrowedFrom(resolution.narrowed_from, expectedAgents);
  if (narrowedFrom === null) return null;
  const ledger = parseResolutionLedger(finding, resolution.ledger, resolution.assessments);
  if (ledger === null) return null;
  const parsed: readonly FindingResolutionAssessment[] = ledger.assessments;
  if (parsed.some((assessment) => assessment.finding_id !== finding.id) ||
      !priorFindingRetires(finding.agent, parsed, narrowedFrom === undefined ? "whole" : "narrowed")) return null;
  if (new Set(parsed.map((assessment) => assessment.agent)).size !== parsed.length) return null;
  if (parsed.length !== expectedAgents.length ||
      parsed.some((assessment, index) => assessment.agent !== expectedAgents[index])) return null;
  return {
    finding,
    resolution: {
      kind: "resolved_by_remediation",
      generation: resolution.generation,
      packet_id: resolution.packet_id,
      head_sha: resolution.head_sha,
      expected_agents: [firstExpectedAgent, ...remainingExpectedAgents],
      ...ledger,
      ...(narrowedFrom === undefined ? {} : { narrowed_from: narrowedFrom }),
    },
  };
}

/** A resolution's stored `narrowed_from`, or null unless `expectedAgents` narrows it (ADR-0094). */
function parseNarrowedFrom(raw: unknown, expectedAgents: readonly string[]): readonly [string, ...string[]] | null {
  const from = parseRoles(raw);
  return from !== null && narrowsRoster(from, expectedAgents) ? from : null;
}

/**
 * Repair-path parse of `Task.findings`: malformed entries are DROPPED.
 *
 * Callers are the ones that OWN the drop: `fixFull` repair
 * (validate-task-graph) and standalone-review's reviewer-evidence parse. Task-graph LOAD
 * does NOT come through here — it fails loudly instead (findingsUnionError),
 * because dropping on every read would silently lose a critical. The repair is
 * only safe because `fixFull` re-derives the two `string[]` views from
 * whatever survives, restoring lockstep rather than leaving an orphaned claim
 * no panel can adjudicate.
 */
function parseStoredArray<T>(raw: unknown, parse: (entry: unknown) => T | null): T[] {
  if (!Array.isArray(raw)) return [];
  return raw.map(parse).filter((entry): entry is T => entry !== null);
}

export function parseStoredFindings(raw: unknown): Finding[] {
  return parseStoredArray(raw, parseStoredFinding);
}

/**
 * The claims a malformed `findings` entry still carries, as drafts.
 *
 * `parseStoredFindings` drops what it cannot fully parse — a missing `id`, a
 * blank `agent`, anything the load boundary rejects. The repair then leaned on
 * `recoverViewOnlyClaims` to restore those claims from the `string[]` views,
 * which works only while the views still hold them. When they do not, the claim
 * was DELETED by the very command the load-boundary diagnostic tells the
 * operator to run, and `complete-wave-gate` then counted zero criticals on a
 * task whose reviewer found a blocker.
 *
 * So identity is re-minted rather than the claim discarded, for the same reason
 * `recoverViewOnlyClaims` mints rather than deletes: a defective id is a naming
 * defect, and a claim nobody can adjudicate is strictly better than a claim
 * nobody can see. Only entries that survive `makeDraftFinding` come back — an
 * entry with no usable severity or an empty/sentinel claim carries nothing to
 * salvage, and the caller reports those as dropped.
 */
export function salvageMalformedFindings(raw: unknown): readonly LegacyDraftFinding[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((entry) => {
    if (parseStoredFinding(entry) !== null) return [];
    if (!isRecord(entry)) return [];
    const record = entry as Record<string, unknown>;
    if (hasReservedFindingFields(record)) return [];
    const severity = parseFindingSeverity(record.severity);
    if (severity === null || typeof record.claim !== "string") return [];
    const draft = makeDraftFinding({
      severity,
      claim: record.claim,
      file: record.file,
      line: record.line,
    });
    return draft === null ? [] : [draft];
  });
}

/** Repair-path parse of `Task.refuted_findings`. Same rationale as above. */
export function parseStoredRefutations(raw: unknown): RefutedFinding[] {
  return parseStoredArray(raw, parseStoredRefutation);
}

/** Repair-path parse of `Task.resolved_findings`. */
export function parseStoredResolutions(raw: unknown): ResolvedFinding[] {
  return parseStoredArray(raw, parseStoredResolution);
}

function salvageFindingsFromMalformedRecords(
  raw: unknown,
  parseEnvelope: (entry: unknown) => unknown | null,
): readonly Finding[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((entry) => {
    if (parseEnvelope(entry) !== null) return [];
    if (!isRecord(entry)) return [];
    const finding = parseStoredFinding((entry as Record<string, unknown>).finding);
    return finding === null ? [] : [finding];
  });
}

/**
 * Recover a valid nested finding from a malformed remediation record. The
 * remediation audit is unusable, so the finding returns to the active set
 * rather than disappearing with the broken envelope.
 */
export function salvageFindingsFromMalformedResolutions(raw: unknown): readonly Finding[] {
  return salvageFindingsFromMalformedRecords(raw, parseStoredResolution);
}

/**
 * Recover a valid nested finding from a malformed refutation record. The audit
 * decision is unusable, so the finding returns to the active set rather than
 * disappearing with the broken envelope.
 */
export function salvageFindingsFromMalformedRefutations(raw: unknown): readonly Finding[] {
  return salvageFindingsFromMalformedRecords(raw, parseStoredRefutation);
}

/** The repair a rejected task graph needs, named in the diagnostic itself. */
const REPAIR_HINT = "repair and install atomically with: helper repair-task-graph";

/** The first entry equal to an earlier one, with its index, or null when every entry is distinct. */
function firstRepeated<T>(values: readonly T[]): Readonly<{ index: number; value: T }> | null {
  for (const [index, value] of values.entries()) {
    if (values.indexOf(value) !== index) return { index, value };
  }
  return null;
}

/**
 * Load-boundary check for `Task.findings`. Returns the first error, or null.
 *
 * `Task.findings?: readonly Finding[]` is a type-level claim that disk data has
 * to earn, exactly like `status` and `test_result.verdict` earn theirs in
 * `parseStoredTask`. Without this the cast is a lie and a hand-edited entry
 * surfaces as an unhandled TypeError from inside a panel helper rather than as
 * a contract diagnostic.
 */
export function findingsUnionError(raw: unknown, label: string): string | null {
  const parsed = parseStoredFindingsField(raw, label);
  return parsed.ok ? null : parsed.error;
}

/**
 * The load boundary's parse of `Task.findings`: absent, or every entry a
 * well-formed finding under a distinct id — the parsed, frozen findings, or
 * the first diagnostic refusing them (`findingsUnionError` is its verdict).
 */
export function parseStoredFindingsField(raw: unknown, label: string): DomainResult<readonly Finding[] | undefined, string> {
  // Ids must be distinct, and this is the only place that can prove it. Two
  // findings sharing an id make `applyFindingOutcomes`' id filter delete BOTH
  // where one was adjudicated, and attach the panel's reasoning to the wrong
  // claim — the exact failure `nextOrdinal` is built to foreclose on the
  // minting side. Minting is guarded; a hand-edited or drifted file is not.
  return parseStoredFindingContainer(raw, label, parseStoredFinding, ({ id }) => id, {
    entry: "finding",
    repeatedId: "finding id",
  });
}

/** How a stored finding container's diagnostics name one entry and its id. */
type StoredContainerNouns = Readonly<{ entry: string; repeatedId: string }>;

/**
 * The one load-boundary rule for a stored container of findings or of retired
 * finding records: absent, or an array whose every entry parses and whose ids
 * are distinct — the parsed entries frozen, or the first diagnostic refusing
 * them, naming the entry's index.
 */
function parseStoredFindingContainer<T>(
  raw: unknown,
  label: string,
  parse: (entry: unknown) => T | null,
  idOf: (entry: T) => string,
  nouns: StoredContainerNouns,
): DomainResult<readonly T[] | undefined, string> {
  if (raw === undefined) return { ok: true, value: undefined };
  if (!Array.isArray(raw)) return { ok: false, error: `${label} must be an array when present` };
  const items: readonly unknown[] = raw;
  const entries: T[] = [];
  for (const [index, item] of items.entries()) {
    const entry = parse(item);
    if (entry === null) return { ok: false, error: `${label}[${index}] is not a well-formed ${nouns.entry} (${REPAIR_HINT})` };
    entries.push(entry);
  }
  const repeated = firstRepeated(entries.map(idOf));
  return repeated === null
    ? { ok: true, value: Object.freeze(entries) }
    : { ok: false, error: `${label}[${repeated.index}] repeats ${nouns.repeatedId} '${repeated.value}' (${REPAIR_HINT})` };
}

/**
 * Load-boundary check that a derived view is what its type claims: absent, or
 * an array of strings.
 *
 * Split out because the lockstep comparison below used to FILTER non-strings
 * out before comparing, which reported a malformed view as in step. The graph
 * then loaded, `types.ts`' `readonly string[]` was a lie, and
 * `complete-wave-gate`'s `checkCriticalFindings` threw `f.trim is not a
 * function` from inside the gate — an unhandled TypeError, which is the precise
 * failure mode the load boundary exists to convert into a diagnostic.
 */
export function findingsViewError(raw: unknown, label: string): string | null {
  if (raw === undefined) return null;
  if (!Array.isArray(raw)) return `${label} must be an array of strings when present`;
  const index = raw.findIndex((claim) => typeof claim !== "string");
  return index < 0
    ? null
    : `${label}[${index}] must be a string, got ${JSON.stringify(raw[index])} (${REPAIR_HINT})`;
}

/**
 * Load-boundary check that `findings` and its two `string[]` views agree.
 *
 * `types.ts` calls the views DERIVED, seven writers keep them so, and both the
 * wave gate and the GH comment read the views rather than the array. Nothing
 * proved it. Shape validation alone leaves both drift directions open, and the
 * dangerous one is silent: a critical present in `findings` but missing from
 * `critical_findings` never blocks the wave, and a claim in the view with no
 * counterpart in the array can never enter a brief, so no panel can adjudicate
 * it and the task stays blocked with nothing able to clear it.
 *
 * A MULTISET comparison, not a set one: two reviewers can legitimately word the
 * same claim identically, and collapsing that to one would reject a graph the
 * writers are allowed to produce.
 */
export function findingsLockstepError(
  raw: unknown,
  criticalView: unknown,
  advisoryView: unknown,
  label: string,
): string | null {
  if (raw === undefined) return null;
  const findings = parseStoredFindings(raw);
  for (const severity of FINDING_SEVERITIES) {
    const view = severity === "critical" ? criticalView : advisoryView;
    // Shape FIRST, and as an error rather than a filter: a non-string in the
    // view is not something to quietly skip past on the way to a multiset
    // comparison — it is the defect. Checked here rather than only in
    // `parseStoredTask` so both entry points are covered by one rule.
    const shapeError = findingsViewError(view, `${label}: ${severity}_findings`);
    if (shapeError !== null) return shapeError;
    const claims = (view ?? []) as readonly string[];
    const derived = claimsOfSeverity(findings, severity);
    const leftover = removeOnce(claims, derived);
    const missing = removeOnce(derived, claims);
    if (leftover.length > 0 || missing.length > 0) {
      return (
        `${label}: ${severity}_findings is not the derived view of findings — ` +
        `${leftover.length} claim(s) present only in the view, ` +
        `${missing.length} present only in findings (${REPAIR_HINT})`
      );
    }
  }
  return null;
}

/** A retired record's id: the id of the finding it retired. */
const retiredFindingId = ({ finding }: Readonly<{ finding: Finding }>): string => finding.id;

/** The load boundary's parse of `Task.refuted_findings`: absent, or well-formed records under distinct finding ids. */
export function parseStoredRefutationsField(raw: unknown, label: string): DomainResult<readonly RefutedFinding[] | undefined, string> {
  // Two records under one id attach different verdicts to the same claim, so
  // the audit trail can no longer say which verdict was applied.
  return parseStoredFindingContainer(raw, label, parseStoredRefutation, retiredFindingId, {
    entry: "refutation record",
    repeatedId: "refuted finding id",
  });
}

/** The load boundary's parse of `Task.resolved_findings`: findings retired because a later implementation fixed them. */
export function parseStoredResolutionsField(raw: unknown, label: string): DomainResult<readonly ResolvedFinding[] | undefined, string> {
  return parseStoredFindingContainer(raw, label, parseStoredResolution, retiredFindingId, {
    entry: "resolution record",
    repeatedId: "resolved finding id",
  });
}

function hasReservedFindingFields(record: Record<string, unknown>): boolean {
  return "protocolVersion" in record || "basis" in record || "reason" in record;
}

/** Reserved current authority cannot be repaired by stripping it into legacy data. */
export function currentFindingAuthorityError(task: Record<string, unknown>): string | null {
  const rawRun = task.review_run;
  if (isRecord(rawRun)) {
    const run = rawRun as Record<string, unknown>;
    const evidence = Array.isArray(run.evidence) ? run.evidence : [];
    const reserved = "reviewer_protocol" in run || evidence.some((entry) => typeof entry === "object" && entry !== null &&
      ("protocolVersion" in entry || "request_id" in entry || "context_digest" in entry ||
        (Array.isArray(entry.new_findings) && entry.new_findings.some((draft: unknown) => typeof draft === "object" && draft !== null && hasReservedFindingFields(draft as Record<string, unknown>)))));
    if (reserved && reviewRunError(rawRun, task.review_generation, task.findings, "review_run") !== null) {
      return "malformed current Review Run authority cannot be repaired or downgraded";
    }
  }
  const records = [
    ...(Array.isArray(task.findings) ? task.findings : []),
    ...[task.refuted_findings, task.resolved_findings].flatMap((raw) =>
      Array.isArray(raw) ? raw.map((entry) => entry?.finding) : []),
  ];
  return records.some((entry) => typeof entry === "object" && entry !== null &&
    hasReservedFindingFields(entry) && parseStoredFinding(entry) === null)
    ? "malformed current Finding authority cannot be repaired or downgraded"
    : null;
}

function parseUncitedDraft(wire: unknown): UncitedDraftFinding | null {
  const parsed = reviewerDraftV2Schema.safeParse(wire);
  return parsed.success ? Object.freeze({ protocolVersion: 2, ...parsed.data }) : null;
}

function parseCitedDraft(wire: unknown): CitedDraftFinding | null {
  const parsed = reviewerDraftV6Schema.safeParse(wire);
  return parsed.success ? Object.freeze({ protocolVersion: 6, ...parsed.data }) : null;
}

function parseStoredDraft(raw: unknown): DraftFinding | null {
  if (!isRecord(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (hasReservedFindingFields(record)) {
    const { protocolVersion, ...wire } = record;
    if (protocolVersion === 6) return parseCitedDraft(wire);
    return protocolVersion === 2 ? parseUncitedDraft(wire) : null;
  }
  const severity = parseFindingSeverity(record.severity);
  if (severity === null || typeof record.claim !== "string") return null;
  const draft = makeDraftFinding({ severity, claim: record.claim, file: record.file, line: record.line });
  if (draft !== null && (
    ("file" in record && record.file !== draft.file) ||
    ("line" in record && record.line !== draft.line)
  )) return null;
  return draft;
}

/** A current run's stored evidence, exactly as the evidence version its descriptor selects wrote it. */
function parseCurrentRunEvidence(
  raw: Record<string, unknown> | ReviewRunEvidence, version: EvidenceVersion, packetId: unknown, generation: unknown,
): CurrentReviewRunEvidence | null {
  if (raw.protocolVersion !== version || Object.keys(raw).length !== 8 ||
      !["protocolVersion", "agent", "slot_id", "attempted", "request_id", "context_digest", "prior_assessments", "new_findings"].every((key) => Object.hasOwn(raw, key)) ||
      typeof raw.agent !== "string" || typeof raw.slot_id !== "string" || typeof raw.request_id !== "string" ||
      typeof raw.context_digest !== "string" || (raw.attempted !== 1 && raw.attempted !== 2) || !Array.isArray(raw.new_findings)) return null;
  const drafts = raw.new_findings.map(parseStoredDraft);
  if (version === 6) {
    const cited = drafts.flatMap((draft) => draft?.protocolVersion === 6 ? [draft] : []);
    const citedAssessments = parseStoredPriorAssessments(raw.prior_assessments, "cited");
    if (citedAssessments === null || cited.length !== drafts.length || cited.length > REVIEWER_PAYLOAD_LIMITS.findings) return null;
    return Object.freeze({ protocolVersion: 6, agent: raw.agent, slot_id: raw.slot_id, attempted: raw.attempted,
      request_id: raw.request_id, context_digest: raw.context_digest,
      prior_assessments: citedAssessments, new_findings: Object.freeze(cited),
    });
  }
  if (drafts.some((draft) => draft?.protocolVersion !== 2)) return null;
  // The engine completes a current ledger (ADR-0110), so its entries are exact
  // wire assessments or the engine's own `not_assessed` record.
  const priorAssessments = parseStoredPriorAssessments(raw.prior_assessments, "current");
  const payload = reviewerPayloadV2Schema.safeParse({ schemaVersion: 2, kind: "wave-review", packetId, generation,
    prior_findings: [],
    findings: drafts.map((draft) => {
      if (draft === null) return null;
      const { protocolVersion: _version, ...wire } = draft;
      return wire;
    }),
  });
  if (priorAssessments === null || !payload.success || payload.data.kind !== "wave-review") return null;
  return Object.freeze({ protocolVersion: 2, agent: raw.agent, slot_id: raw.slot_id, attempted: raw.attempted,
    request_id: raw.request_id, context_digest: raw.context_digest,
    prior_assessments: priorAssessments,
    new_findings: Object.freeze(payload.data.findings.map((draft) => Object.freeze({ protocolVersion: 2 as const, ...draft }))),
  });
}

/**
 * Why a run's prior Finding ids are not what an issuance can select from the
 * active Findings, or null. They are the active Findings in order, less only
 * advisories a standing disposition suppressed (`issuedPriorFindings`,
 * ADR-0090): a critical is always issued.
 */
function priorSelectionError(priorIds: readonly string[], active: readonly Finding[]): string | null {
  let next = 0;
  for (const finding of active) {
    if (priorIds[next] === finding.id) {
      next += 1;
    } else if (finding.severity !== "advisory") {
      return `must issue every active critical finding, in active order (missing ${finding.id})`;
    }
  }
  return next === priorIds.length ? null : "must select active findings in their active order";
}

/** Whether a current run stores cited evidence. A descriptor nested in the run does not narrow the run by itself, so this states the v6 a {@link CitedReviewRun} is typed by. */
const isCitedRun = (run: CurrentReviewRun): run is CitedReviewRun => run.reviewer_protocol.version === 6;

/** How a run's stored ledgers are read, from the version its evidence is stored under. */
function storedLedgerProtocol(version: EvidenceVersion | undefined): StoredLedgerProtocol {
  if (version === undefined) return "historical";
  return version === 6 ? "cited" : "current";
}

/** Prove the packet-bound in-progress review run before the Task cast. */
export function reviewRunError(
  raw: unknown,
  taskGeneration: unknown,
  rawFindings: unknown,
  label: string,
): string | null {
  if (raw === undefined) return null;
  if (!isRecord(raw)) return `${label} must be an object`;
  const run = raw as Record<string, unknown>;
  const current = Object.hasOwn(run, "reviewer_protocol");
  const descriptor = parseWaveReviewerProtocolDescriptor(run.reviewer_protocol);
  if (current && (!descriptor.ok ||
      !parseOrchestrationRunId(run.wave_gate_run_id).ok || run.workspace_scope === undefined || run.slot_authority === undefined)) {
    return `${label} current review requires supported descriptor, workspace and slots`;
  }
  /** What this run's evidence and drafts are stored under; undefined on a historical run. */
  const evidenceVersion = current && descriptor.ok ? evidenceVersionOf(descriptor.value) : undefined;
  if (Object.hasOwn(run, "subject_digest") && (!current || parseSubjectDigest(run.subject_digest) === null)) {
    return `${label}.subject_digest must be a lowercase SHA-256 digest on a current review`;
  }
  if (Object.hasOwn(run, "dispositions_seen") && (!current || parseDispositionCount(run.dispositions_seen) === null)) {
    return `${label}.dispositions_seen must be a positive integer on a current review`;
  }
  if (Object.hasOwn(run, "narrowing")) {
    const narrowing = current ? parseReviewNarrowing(run.narrowing) : null;
    if (narrowing === null || !Array.isArray(run.expected_agents) || !narrowsRoster(narrowing.from, run.expected_agents)) {
      return `${label}.narrowing must be a narrowing record on a current review whose expected_agents are a proper part of its roster`;
    }
  }
  if (typeof run.generation !== "number" || !Number.isSafeInteger(run.generation) || run.generation < 0) {
    return `${label}.generation must be a non-negative safe integer`;
  }
  if (run.generation !== taskGeneration) return `${label}.generation must equal task review_generation`;
  if (typeof run.packet_id !== "string" || !/^[0-9a-f]{64}$/.test(run.packet_id)) {
    return `${label}.packet_id must be a lowercase SHA-256 digest`;
  }
  if (!isExactGitSha(run.head_sha)) {
    return `${label}.head_sha must be an exact Git SHA`;
  }
  if (!Array.isArray(run.expected_agents) || run.expected_agents.length === 0 ||
      run.expected_agents.some((agent) => typeof agent !== "string" || agent.trim() === "")) {
    return `${label}.expected_agents must be a non-empty array of non-empty strings`;
  }
  if (new Set(run.expected_agents).size !== run.expected_agents.length) return `${label}.expected_agents must be unique`;
  const expectedAgents = run.expected_agents as string[];
  if (!Array.isArray(run.prior_finding_ids) || run.prior_finding_ids.some((id) => typeof id !== "string" || id.trim() === "")) {
    return `${label}.prior_finding_ids must be an array of non-empty strings`;
  }
  if (new Set(run.prior_finding_ids).size !== run.prior_finding_ids.length) return `${label}.prior_finding_ids must be unique`;
  const priorIds = run.prior_finding_ids as string[];
  const active = Array.isArray(rawFindings)
    ? rawFindings.flatMap((entry) => {
        const finding = parseStoredFinding(entry);
        return finding === null ? [] : [finding];
      })
    : [];
  const selectionError = priorSelectionError(priorIds, active);
  if (selectionError !== null) return `${label}.prior_finding_ids ${selectionError}`;
  if (run.workspace_scope !== undefined) {
    if (!Array.isArray(run.workspace_scope) || run.workspace_scope.length === 0 ||
        run.workspace_scope.some((path) => typeof path !== "string" || path.trim() !== path || path === "")) {
      return `${label}.workspace_scope must be a non-empty canonical path array when present`;
    }
    const scope = run.workspace_scope as string[];
    if (current && scope.some((path) => {
      const parsed = parseReviewPath(path, "workspace scope");
      return !parsed.ok || parsed.value !== path;
    })) return `${label}.workspace_scope must contain canonical review paths`;
    if (new Set(scope).size !== scope.length || scope.some((path, index) => path !== [...scope].sort()[index])) {
      return `${label}.workspace_scope must be sorted and unique`;
    }
    if (typeof run.workspace_head_sha !== "string" || !/^[0-9a-f]{64}$/.test(run.workspace_head_sha) ||
        typeof run.wave_gate_run_id !== "string" || run.wave_gate_run_id.trim() === "" ||
        typeof run.wave_gate_authority_digest !== "string" || !/^[0-9a-f]{64}$/.test(run.wave_gate_authority_digest)) {
      return `${label}.workspace_scope requires exact Wave Gate run authority`;
    }
  } else if (run.workspace_head_sha !== undefined || run.wave_gate_run_id !== undefined ||
      run.wave_gate_authority_digest !== undefined) {
    return `${label}.Wave Gate workspace authority requires workspace_scope`;
  }
  const carriedAgents: string[] = [];
  if (current && run.slot_authority !== undefined) {
    if (!Array.isArray(run.slot_authority) || run.slot_authority.length !== expectedAgents.length) {
      return `${label}.slot_authority must cover the exact expected roster`;
    }
    const slotIds = new Set<string>();
    const requestIds = new Set<string>();
    for (const [index, rawSlot] of run.slot_authority.entries()) {
      if (!isRecord(rawSlot)) return `${label}.slot_authority is malformed`;
      const slot = rawSlot as Record<string, unknown>;
      const carried = Object.hasOwn(slot, "carried_from");
      if (carried) {
        const originError = slotOriginError(slot.carried_from, run.wave_gate_run_id);
        if (originError !== null) return `${label}.slot_authority[${index}].carried_from ${originError}`;
        carriedAgents.push(String(slot.agent));
      }
      const keys = ["agent", "slot_id", "attempted", "request_id", "context_digest", ...(carried ? ["carried_from"] : [])];
      if (Object.keys(slot).length !== keys.length || keys.some((key) => !Object.hasOwn(slot, key)) ||
          slot.agent !== expectedAgents[index] || typeof slot.slot_id !== "string" || slot.slot_id.trim() === "" ||
          !parseSlotId(slot.slot_id).ok || (slot.attempted !== 1 && slot.attempted !== 2) || slotIds.has(slot.slot_id)) return `${label}.slot_authority is malformed`;
      slotIds.add(slot.slot_id);
      if (typeof slot.request_id !== "string" || !parseRequestId(slot.request_id).ok || requestIds.has(slot.request_id) ||
          typeof slot.context_digest !== "string" || !/^[0-9a-f]{64}$/.test(slot.context_digest)) return `${label}.slot_authority request/context is malformed`;
      requestIds.add(slot.request_id);
    }
  }
  if (!Array.isArray(run.evidence)) return `${label}.evidence must be an array`;
  const evidenceAgents: string[] = [];
  for (const [index, rawEvidence] of run.evidence.entries()) {
    const evidenceLabel = `${label}.evidence[${index}]`;
    if (!isRecord(rawEvidence)) {
      return `${evidenceLabel} must be an object`;
    }
    const evidence = rawEvidence as Record<string, unknown>;
    if (evidenceVersion !== undefined && !parseCurrentRunEvidence(evidence, evidenceVersion, run.packet_id, run.generation)) {
      return `${evidenceLabel} current evidence is malformed`;
    }
    if (!current && ["protocolVersion", "request_id", "context_digest"].some((key) => Object.hasOwn(evidence, key))) {
      return `${evidenceLabel} protocol must match Review Run authority`;
    }
    if (typeof evidence.agent !== "string" || !expectedAgents.includes(evidence.agent)) {
      return `${evidenceLabel}.agent must be expected by this run`;
    }
    evidenceAgents.push(evidence.agent);
    const slots = run.slot_authority;
    if (slots === undefined) {
      if (evidence.slot_id !== undefined || evidence.attempted !== undefined) {
        return `${evidenceLabel} cannot carry slot authority for an unbound Review Run`;
      }
    } else {
      if (!Array.isArray(slots)) return `${label}.slot_authority must be an array when present`;
      const slot = slots.find((candidate) =>
        isRecord(candidate) &&
        (candidate as Record<string, unknown>).agent === evidence.agent);
      if (slot === undefined) return `${evidenceLabel} has no matching engine-issued Review Run slot`;
      const authority = slot as Record<string, unknown>;
      if (evidence.slot_id !== authority.slot_id || evidence.attempted !== authority.attempted ||
          (current && (evidence.request_id !== authority.request_id || evidence.context_digest !== authority.context_digest))) {
        return `${evidenceLabel} must bind the exact slot_id/attempted authority for ${evidence.agent}`;
      }
    }
    if (!Array.isArray(evidence.prior_assessments)) return `${evidenceLabel}.prior_assessments must be an array`;
    const assessments = parseStoredPriorAssessments(evidence.prior_assessments, storedLedgerProtocol(evidenceVersion));
    if (assessments === null) return `${evidenceLabel}.prior_assessments is malformed`;
    const ids = assessments.map((assessment) => assessment.finding_id);
    if (ids.length !== priorIds.length || ids.some((id, at) => id !== priorIds[at])) {
      return `${evidenceLabel}.prior_assessments must cover every prior finding exactly once in order`;
    }
    if (!Array.isArray(evidence.new_findings) || evidence.new_findings.some((rawDraft) => {
      const draft = parseStoredDraft(rawDraft);
      return draft === null || draft.protocolVersion !== evidenceVersion ||
        (current && draft.file !== null && !scopeCovers(run.workspace_scope as readonly string[], draft.file));
    })) {
      return `${evidenceLabel}.new_findings must be well-formed draft findings`;
    }
  }
  if (new Set(evidenceAgents).size !== evidenceAgents.length) return `${label}.evidence repeats a reviewer`;
  const unevidenced = carriedAgents.find((agent) => !evidenceAgents.includes(agent));
  if (unevidenced !== undefined) return `${label}: carried slot ${unevidenced} must carry its accepted evidence`;
  return null;
}

/**
 * Why a stored `carried_from` is not the origin of Carried Review Evidence
 * (ADR-0089), or null: it names the run, authority digest and Review Packet
 * that issued the slot, and that run is never the one holding it.
 */
function slotOriginError(raw: unknown, holdingRunId: unknown): string | null {
  if (!isRecord(raw)) return "must be an object";
  const origin = raw as Record<string, unknown>;
  const keys = ["run_id", "authority_digest", "packet_id"];
  if (Object.keys(origin).length !== keys.length || keys.some((key) => !Object.hasOwn(origin, key))) {
    return "must contain exactly run_id, authority_digest and packet_id";
  }
  if (!parseOrchestrationRunId(origin.run_id).ok ||
      typeof origin.authority_digest !== "string" || !/^[0-9a-f]{64}$/.test(origin.authority_digest) ||
      typeof origin.packet_id !== "string" || !/^[0-9a-f]{64}$/.test(origin.packet_id)) {
    return "must name an exact run, authority digest and Review Packet";
  }
  return origin.run_id === holdingRunId ? "must name a run other than the one holding the slot" : null;
}

/**
 * The Review Packet `agent`'s evidence was accepted under: the packet a
 * carried slot names as its origin, otherwise the run's own. Findings minted
 * from that evidence record it as their provenance.
 */
function evidencePacketId(run: ReviewRun, agent: string): string {
  const slot = run.slot_authority?.find((candidate) => candidate.agent === agent);
  return slot?.carried_from?.packet_id ?? run.packet_id;
}

/**
 * Load-boundary proof of the review record's biconditional:
 * `review_status === "evidence_capture_failed"` iff `review_evidence_failures`
 * names at least one reviewer. `review_error`, when present, belongs only to
 * that failed state and must carry a non-empty diagnostic.
 *
 * Both directions matter and both are silent when broken. A status with no named
 * agent is UNCLEARABLE — `mergeFindings` drops the merging agent from the set
 * and only leaves the failed status once the set empties, so an empty set beside
 * the status would either stick forever or be read as "no outstanding failures"
 * and demote the task to `passed`, which is the data loss the field was added to
 * close. Named agents under any OTHER status is the same defect wearing a
 * passing record: a reviewer whose transcript nobody could parse, on a task the
 * gate is about to advance.
 *
 * A named failure must also be retryable: packet-bound failures belong to that
 * run's expected batch, while legacy failures belong to the configured reviewer
 * roster supplied by the state boundary.
 *
 * Lives here, with the other aggregate rules, so `parseStoredTask` and
 * `validate-task-graph` enforce it from one definition.
 */
export function evidenceFailureError(
  t: Record<string, unknown>,
  label: string,
  configuredReviewers: ReadonlySet<string>,
): string | null {
  const raw = t.review_evidence_failures;
  if (raw !== undefined) {
    if (!Array.isArray(raw) || raw.some((agent) => typeof agent !== "string" || agent.trim() === "")) {
      return `${label}: review_evidence_failures must be an array of non-empty strings when present`;
    }
    const repeated = firstRepeated(raw);
    if (repeated !== null) return `${label}: review_evidence_failures repeats '${repeated.value}'`;
    const run = isRecord(t.review_run)
      ? t.review_run as Record<string, unknown>
      : null;
    const expected = Array.isArray(run?.expected_agents) &&
      run.expected_agents.every((agent) => typeof agent === "string")
      ? new Set(run.expected_agents as string[])
      : null;
    const allowed = expected ?? configuredReviewers;
    const unknown = raw.find((agent) => typeof agent === "string" && !allowed.has(agent));
    if (unknown !== undefined) {
      return expected === null
        ? `${label}: review_evidence_failures names unconfigured reviewer '${unknown}'`
        : `${label}: review_evidence_failures names reviewer '${unknown}' outside the active review run`;
    }
  }
  const outstanding = Array.isArray(raw) ? raw.length : 0;
  const failed = t.review_status === "evidence_capture_failed";
  const reviewError = t.review_error;
  if (reviewError !== undefined && (typeof reviewError !== "string" || reviewError.trim() === "")) {
    return `${label}: review_error must be a non-empty string when present`;
  }
  if (!failed && reviewError !== undefined) {
    return (
      `${label}: review_error is meaningful only when review_status is evidence_capture_failed, ` +
      `not ${JSON.stringify(t.review_status ?? null)} (${REPAIR_HINT})`
    );
  }
  if (failed && outstanding === 0) {
    return (
      `${label}: review_status is evidence_capture_failed but review_evidence_failures names ` +
      `no reviewer — nothing can clear it (${REPAIR_HINT})`
    );
  }
  if (!failed && outstanding > 0) {
    return (
      `${label}: review_evidence_failures names ${outstanding} reviewer(s) whose evidence was never ` +
      `captured, but review_status is ${JSON.stringify(t.review_status ?? null)} (${REPAIR_HINT})`
    );
  }
  return null;
}

/**
 * Load-boundary proof of a Task's typed prior-unassessed slots (ADR-0128):
 * absent, or exactly the records the engine writes, each describing a reviewer
 * whose evidence capture failed. A record beside a cleared failure would block
 * nothing and name a restart for a slot that no longer stands.
 */
export function priorUnassessedError(t: Record<string, unknown>, label: string): string | null {
  if (t.review_prior_unassessed === undefined) return null;
  const records = parseStoredPriorUnassessed(t.review_prior_unassessed);
  if (records === null) {
    return `${label}: review_prior_unassessed must be a non-empty array of exact schemaVersion 1 prior-unassessed records, ` +
      "one per reviewer, each with a slot_id and distinct omitted Finding IDs";
  }
  const failures: readonly unknown[] = Array.isArray(t.review_evidence_failures) ? t.review_evidence_failures : [];
  const stray = records.find(({ agent }) => !failures.includes(agent));
  return stray === undefined
    ? null
    : `${label}: review_prior_unassessed names reviewer '${stray.agent}' whose evidence capture has not failed (${REPAIR_HINT})`;
}

/**
 * Load-boundary check that no id is live and refuted at the same time.
 *
 * `findingsUnionError` proves uniqueness within `findings` and
 * `parseStoredRefutationsField` within `refuted_findings`; neither can see the other
 * array, and the ACROSS case is the one with a terminal consequence. The tally's
 * replay guard builds `alreadyRefuted` from `refuted_findings` and refuses to
 * adjudicate any brief item whose id is in it — so a live finding sharing an id
 * with a refuted one can never be voted on, and the guard's own advice ("start a
 * new run directory") can never clear it. `nextOrdinal` forecloses this on the
 * minting side; a hand-edited or drifted file is not minted.
 */
export function findingIdCollisionError(
  rawFindings: unknown,
  rawRefuted: unknown,
  label: string,
  rawResolved?: unknown,
): string | null {
  const groups: ReadonlyArray<readonly [string, unknown, (entry: unknown) => Finding | null]> = [
    ["findings", rawFindings, parseStoredFinding],
    ["refuted_findings", rawRefuted, (entry) => parseStoredRefutation(entry)?.finding ?? null],
    ["resolved_findings", rawResolved, (entry) => parseStoredResolution(entry)?.finding ?? null],
  ];
  const owner = new Map<string, string>();
  for (const [group, raw, parse] of groups) {
    if (!Array.isArray(raw)) continue;
    for (const entry of raw) {
      const finding = parse(entry);
      if (finding === null) continue;
      const prior = owner.get(finding.id);
      if (prior !== undefined && prior !== group) {
        return prior === "findings" && group === "refuted_findings"
          ? `${label}: finding id '${finding.id}' is live but refuted_findings already holds it (${REPAIR_HINT})`
          : `${label}: finding id '${finding.id}' is present in both ${prior} and ${group} (${REPAIR_HINT})`;
      }
      owner.set(finding.id, group);
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Review-path writers that keep `findings` and its derived views in lockstep
// ---------------------------------------------------------------------------

// `NonEmptyRefutations` is defined in `types` and re-exported at the top of
// this module with the other shapes: the STORED shape (`RefutedFinding`) uses
// it too, so the in-flight and at-rest forms cannot disagree about whether a
// refuted finding may have zero refutations.

/**
 * What applying a panel decision needs to know about one finding.
 *
 * A UNION rather than a record with a `boolean` beside an independently-sized
 * array: `survives: false` with no refutations was representable, and the
 * coupling was enforced by a throw in `applyFindingOutcomes` — at the consumer,
 * after the decision had already been made upstream. The panel knows which
 * branch it is building at the moment it counts the votes, so it says so.
 *
 * `FindingOutcome` (core/review-panel) satisfies this structurally. Declaring
 * the narrow shape here rather than importing the wide one is what lets the
 * lockstep review writers live in the module
 * that owns the invariant: review-panel imports findings, so findings cannot
 * import review-panel back.
 */
export type AdjudicatedFinding =
  | {
      readonly finding: { readonly id: string; readonly taskId: string };
      readonly refutations: readonly Refutation[];
      readonly survives: true;
    }
  | {
      readonly finding: { readonly id: string; readonly taskId: string };
      readonly refutations: NonEmptyRefutations;
      readonly survives: false;
    };

/**
 * The agent a claim recovered from a legacy `string[]` view is attributed to.
 *
 * Honest attribution: nobody knows which reviewer emitted a pre-identity claim,
 * and guessing would put a real reviewer's name on a claim it may not have made.
 * Distinct from OVERRIDE_AGENT because an operator DECIDED that one.
 */
export const RECOVERED_AGENT = "recovered-view";

/**
 * The two `string[]` views a task carries, as a LABELLED PAIR.
 *
 * They were adjacent same-typed positional parameters, and a transposed call at
 * any of the four production sites compiled cleanly while reattributing every
 * recovered claim to the wrong severity — silently turning a critical that
 * blocks the wave gate into an advisory that does not. `CriterionScore` in
 * `panel-contract` is a pair for exactly this reason.
 */
export type SeverityViews = Readonly<{
  critical: readonly string[] | undefined;
  advisory: readonly string[] | undefined;
}>;

/**
 * Mint identity for claims the `string[]` views hold that no structured finding
 * accounts for. Returns only the recovered findings; empty when already in step.
 *
 * Recovery, not deletion, is the only safe repair. A claim in the view with no
 * counterpart in `findings` can never enter a brief, so it can never be refuted,
 * so the task stays blocked with nothing able to adjudicate it — but DROPPING it
 * deletes a critical the wave gate counts, which is strictly worse: the gate
 * then passes a task whose reviewer found a blocker. Minting makes the claim
 * refutable, which is what both callers actually want.
 *
 * Shared by all THREE writers that can meet a pre-identity task —
 * `mergeFindings` (a reviewer finished), `fixTaskFindings` (`--fix`), and
 * `updateTaskFindings` (the manual override, in
 * handlers/helpers/store-review-findings) — so none of them can disagree about
 * what recovery means. Changing the semantics here changes all three.
 */
export function recoverViewOnlyClaims(
  findings: readonly Finding[],
  refuted: readonly RefutedFinding[],
  views: SeverityViews,
  resolved: readonly ResolvedFinding[] = [],
): readonly Finding[] {
  const { critical, advisory } = viewOnlyClaims(findings, views.critical, views.advisory);
  const drafts = draftsFromClaims(critical, advisory);
  return drafts.length === 0
    ? []
    : attributeFindings(
        drafts,
        RECOVERED_AGENT,
        nextOrdinal(findings, refuted, RECOVERED_AGENT, resolved),
      );
}

/** The view claims no structured finding accounts for, by severity. */
function viewOnlyClaims(
  findings: readonly Finding[],
  criticalView: readonly string[] | undefined,
  advisoryView: readonly string[] | undefined,
): { readonly critical: readonly string[]; readonly advisory: readonly string[] } {
  // Normalized before comparison, because the view is RAW disk text while every
  // legacy claim in `findings` went through `makeDraftFinding`. Current exact
  // occurrences are consumed first, before normalizing the remainder. Without this a view
  // claim differing only by an internal whitespace run read as an orphan, and
  // `--fix` minted a SECOND finding for a claim that was already identified —
  // turning one critical the panel must refute into two. `collapseWhitespace` is
  // idempotent, so a view that is already normalized is unaffected.
  const remaining = (view: readonly string[] | undefined, severity: FindingSeverity) => removeOnce(
    removeOnce(view ?? [], claimsOfSeverity(findings.filter((finding) => finding.protocolVersion !== undefined), severity))
      .map(collapseWhitespace),
    claimsOfSeverity(findings.filter((finding) => finding.protocolVersion === undefined), severity),
  );
  return { critical: remaining(criticalView, "critical"), advisory: remaining(advisoryView, "advisory") };
}

/**
 * The view-only claims `recoverViewOnlyClaims` cannot mint identity for.
 *
 * `makeDraftFinding` returns null for an empty claim and for a no-findings
 * sentinel ("none", "n/a", …), so those orphans are dropped rather than
 * recovered — and `fixTaskFindings` computed its `dropped` count purely from
 * the `findings` array, so it stayed 0 and nothing was said. That silence
 * mattered: `checkCriticalFindings` filters only on non-empty text, NOT on
 * sentinels, so a pre-identity task holding `critical_findings: ["none"]`
 * BLOCKS the wave gate before `--fix` and PASSES it after, with nothing on
 * stdout or stderr connecting the two. The removal is right; the silence was
 * the defect. Counted here so the repair can report it like every other lossy
 * path it owns.
 */
export function unrecoverableViewClaims(
  findings: readonly Finding[],
  criticalView: readonly string[] | undefined,
  advisoryView: readonly string[] | undefined,
): readonly string[] {
  const { critical, advisory } = viewOnlyClaims(findings, criticalView, advisoryView);
  return [...critical, ...advisory].filter(
    (claim) => makeDraftFinding({ severity: "critical", claim }) === null,
  );
}

/**
 * Re-mint any id that collides with one already seen. The repair counterpart of
 * `findingsUnionError`'s uniqueness check — rejection needs a repair that can
 * actually clear it, or the operator is dead-ended on an unloadable graph.
 *
 * Re-minted rather than dropped, for the reason recovery exists at all: the
 * second claim under a duplicated id is a real finding, and the collision is a
 * naming defect, not a reason to lose it.
 */
export function deduplicateFindingIds(
  findings: readonly Finding[],
  refuted: readonly RefutedFinding[],
  resolved: readonly ResolvedFinding[] = [],
): readonly Finding[] {
  // Seeded with every retired id, not just the ones seen so far in this array:
  // retired identities are audit records and can never be reissued.
  const taken = new Set([
    ...refuted.map((record) => record.finding.id),
    ...resolved.map((record) => record.finding.id),
  ]);
  const kept: Finding[] = [];
  for (const finding of findings) {
    if (!taken.has(finding.id)) {
      taken.add(finding.id);
      kept.push(finding);
      continue;
    }
    // `nextOrdinal` reads `kept`, `refuted`, and `resolved`, but can still hand
    // back an ordinal a LATER, still-unprocessed finding already holds:
    // ["x-1","x-1","x-2"] re-minted the second x-1 as x-2 and produced a graph
    // `findingsUnionError` still rejects — pointing the operator at THIS repair.
    // Advancing past every id already taken is what makes the repair actually
    // clear the rejection, in one pass, for any input.
    let ordinal = nextOrdinal(kept, refuted, finding.agent, resolved);
    let reminted = attributeFindings([finding], finding.agent, ordinal)[0];
    while (taken.has(reminted.id)) {
      ordinal += 1;
      reminted = attributeFindings([finding], finding.agent, ordinal)[0];
    }
    taken.add(reminted.id);
    kept.push(reminted);
  }
  return kept;
}

export type ReviewRunTransition =
  | { readonly ok: true; readonly task: Task; readonly completed: boolean }
  | { readonly ok: false; readonly error: string };

/**
 * What binds one reviewer batch to the packet it must assess.
 *
 * `packetId` and `headSha` keep the nominal brands their smart constructors
 * mint. They were plain `string` here, which discarded — at exactly the
 * boundary where a run is created — the separation `review-packet.ts` exists
 * to provide: two adjacent hex strings that a transposed call would have
 * type-checked straight through. The brands mean the format is now proven by
 * construction rather than re-asserted with a regex that could drift from the
 * parsers'.
 */
export interface ReviewRunBinding {
  readonly generation: number;
  readonly packetId: PacketId;
  readonly headSha: HeadSha;
  readonly expectedAgents: readonly string[];
}

/**
 * Authoritative finding snapshot for a packet-bound review. Legacy view-only
 * claims receive identity before packet serialization and run creation so the
 * reviewer sees exactly the ids the run later requires it to assess.
 */
export function reviewRunPriorFindings(task: Task): readonly Finding[] {
  const stored = task.findings ?? [];
  return [
    ...stored,
    ...recoverViewOnlyClaims(
      stored,
      task.refuted_findings ?? [],
      { critical: task.critical_findings, advisory: task.advisory_findings },
      task.resolved_findings ?? [],
    ),
  ];
}

/** Begin one immutable-packet reviewer batch, snapshotting every active finding. */
export function startReviewRun(task: Task, binding: ReviewRunBinding): ReviewRunTransition {
  const existing = task.review_run;
  if (existing !== undefined) {
    return existing.packet_id === binding.packetId && existing.generation === binding.generation
      ? { ok: true, task, completed: false }
      : { ok: false, error: `task ${task.id} already has review packet ${existing.packet_id} in progress` };
  }
  if ((task.review_generation ?? 0) !== binding.generation) {
    return {
      ok: false,
      error: `task ${task.id} review generation changed from ${binding.generation} to ${task.review_generation ?? 0}`,
    };
  }
  // The brands make a TRANSPOSITION a compile error; these checks remain for
  // the one thing a compile-time brand cannot cover — a value smuggled in by
  // an `as` cast rather than through `parsePacketId`/`parseHeadSha`.
  if (!/^[0-9a-f]{64}$/.test(binding.packetId)) return { ok: false, error: "review packet id is invalid" };
  if (!isExactGitSha(binding.headSha)) return { ok: false, error: "review head SHA is invalid" };
  if (binding.expectedAgents.length === 0 || new Set(binding.expectedAgents).size !== binding.expectedAgents.length ||
      binding.expectedAgents.some((agent) => agent.trim() === "")) {
    return { ok: false, error: "review run expected agents must be non-empty and unique" };
  }
  const [firstAgent, ...remainingAgents] = binding.expectedAgents;
  if (firstAgent === undefined) return { ok: false, error: "review run expected agents must be non-empty" };
  const findings = [...reviewRunPriorFindings(task)];
  return {
    ok: true,
    completed: false,
    task: {
      ...task,
      review_status: "pending",
      review_generation: binding.generation,
      review_error: undefined,
      review_evidence_failures: undefined,
      review_prior_unassessed: undefined,
      ...activeFindingAggregate(findings),
      review_run: {
        generation: binding.generation,
        packet_id: binding.packetId,
        head_sha: binding.headSha,
        expected_agents: [firstAgent, ...remainingAgents],
        prior_finding_ids: findings.map((finding) => finding.id),
        evidence: [],
      },
    },
  };
}

function sameFindingContent(left: DraftFinding, right: DraftFinding): boolean {
  return left.severity === right.severity &&
    left.claim === right.claim &&
    left.file === right.file &&
    left.line === right.line;
}

/**
 * Attribute each expected agent's genuinely-new findings onto the active list.
 *
 * Current evidence retains every emitted entry, including explicit duplicates.
 * For v1 only, "genuinely new" is judged against `priorFindings` — the list as it stood
 * BEFORE this run — not against the accumulating result, so two agents
 * reporting the same defect each get their own attributed finding rather than
 * the second silently vanishing into the first. Ordinals continue from the
 * active list plus the refuted and resolved sets, so an id is never reused.
 *
 * Shared by `preserveAcceptedReviewRunFindings` (incomplete packet retired)
 * and `finalizeReviewRun` (complete roster landed); they differ only in
 * whether missing evidence is tolerated and in which resolved set the ordinal
 * counts against.
 */
function appendAttributedNewFindings(
  task: Task,
  run: ReviewRun,
  active: readonly Finding[],
  priorFindings: readonly Finding[],
  resolved: readonly ResolvedFinding[],
  requireEvidence: boolean,
): Finding[] {
  let next = [...active];
  for (const agent of run.expected_agents) {
    const evidence = run.evidence.find((candidate) => candidate.agent === agent);
    if (evidence === undefined) {
      if (requireEvidence) throw new Error(`review run for task ${task.id} is missing evidence from ${agent}`);
      continue;
    }
    const genuinelyNew = evidence.protocolVersion !== undefined ? evidence.new_findings : evidence.new_findings.filter((draft) =>
      !priorFindings.some((finding) => sameFindingContent(finding, draft))
    );
    next = [...next, ...attributeFindings(
      genuinelyNew,
      agent,
      nextOrdinal(next, task.refuted_findings ?? [], agent, resolved),
      { generation: run.generation, packetId: evidencePacketId(run, agent) },
    )];
  }
  return next;
}

/**
 * Materialize only the NEW findings from reviewer evidence already accepted by
 * an incomplete packet. Prior-finding resolution still requires the complete
 * roster and is therefore deliberately not applied here. Used when an
 * exhausted packet is retired so accepted criticals remain auditable instead
 * of disappearing with `review_run`.
 */
export function preserveAcceptedReviewRunFindings(task: Task): Task {
  const run = task.review_run;
  if (run === undefined || run.evidence.length === 0) return task;
  const priorFindings = task.findings ?? [];
  const active = appendAttributedNewFindings(
    task,
    run,
    priorFindings,
    priorFindings,
    task.resolved_findings ?? [],
    false,
  );
  return {
    ...task,
    ...activeFindingAggregate(active),
  };
}

/** Concrete counter-evidence in an uncited dissent: a `file.ext:line` reference in its reason. */
const COUNTER_EVIDENCE = /[\w./-]+\.[A-Za-z0-9]+:\d+/u;

type WithoutFindingId<A> = A extends PriorFindingAssessment ? Omit<A, "finding_id"> : never;
/** One reviewer's assessment of the prior Finding being retired, which the caller has already selected. */
type RetirementVote = WithoutFindingId<FindingResolutionAssessment>;

/**
 * What one vote does to a prior Finding's retirement: resolve it, dispute it
 * with concrete counter-evidence, or neither (an uncited dissent whose reason
 * holds no `file.ext:line` reference, or the engine's `not_assessed` default).
 */
type VoteWeight = "resolves" | "counter-evidence" | "no-weight";

/**
 * What a dissent of protocols v1 to v5 weighs, whose evidence is prose. A v6
 * dissent never reaches it: its counter-evidence is a checked citation
 * (ADR-0180), which {@link JudgedPriorFindingAssessment} cannot hold.
 */
const uncitedDissentWeight = ({ reason }: WithoutFindingId<JudgedPriorFindingAssessment>): VoteWeight =>
  COUNTER_EVIDENCE.test(reason) ? "counter-evidence" : "no-weight";

/**
 * Total over the verdicts: a new verdict is a compile error at the `never`
 * default, not a silent abstention. A plain switch, not ts-pattern: this
 * module sits in the audited reviewer-codec closure, which grants no package
 * beyond zod and jsonc-parser.
 */
function voteWeight(vote: RetirementVote): VoteWeight {
  switch (vote.verdict) {
    case "resolved_by_remediation": return "resolves";
    case "still_present": return vote.counterEvidence !== undefined ? "counter-evidence" : uncitedDissentWeight(vote);
    case "not_assessed": return "no-weight";
    default: return assertNever(vote);
  }
}

function assertNever(vote: never): never {
  throw new Error(`unreachable prior-assessment verdict: ${JSON.stringify(vote)}`);
}

/** Whether the votes came from a run's whole derived roster or a narrowed part of it (ADR-0094). */
export type RetirementRoster = "whole" | "narrowed";

/**
 * Whether one prior finding retires on a complete roster's assessments.
 *
 * The reviewer role that raised the finding owns the verdict: it retires when
 * the owner marks it `resolved_by_remediation` and no other reviewer's
 * `still_present` carries concrete counter-evidence: a v6 vote's citations,
 * which admission checked (ADR-0180), or a `file.ext:line` reference in an
 * older vote's reason. There, a bare "not re-verified" or a file name without
 * a line does not keep a remediated finding alive — that is how out-of-scope reviewers
 * carried fixed findings across generations under unanimity. A finding whose
 * owner is not on the roster (recovered view claims, operator overrides) still
 * needs every reviewer to resolve it — on a whole roster. A narrowed roster
 * (ADR-0094) left reviewers out, so there a Finding whose owner did not vote
 * never retires; it carries forward to a review its owner sits on. A
 * `not_assessed` vote (ADR-0110) is neither a resolution nor counter-evidence:
 * an owner's keeps its Finding, another reviewer's never blocks the owner.
 * Shared by settlement and the stored resolution validator, so a record can
 * only exist if this rule admitted it.
 */
export function priorFindingRetires(owner: string, votes: readonly RetirementVote[], roster: RetirementRoster): boolean {
  if (votes.length === 0) return false;
  const ownerVote = votes.find(({ agent }) => agent === owner);
  if (ownerVote === undefined) {
    return roster === "whole" && votes.every((vote) => voteWeight(vote) === "resolves");
  }
  return voteWeight(ownerVote) === "resolves" &&
    !votes.some((vote) => vote.agent !== owner && voteWeight(vote) === "counter-evidence");
}

function retirementVotes(run: ReviewRun, findingId: string): readonly RetirementVote[] | null {
  const votes = run.evidence.flatMap((evidence) => {
    const assessment = evidence.prior_assessments.find(({ finding_id }) => finding_id === findingId);
    return assessment === undefined ? [] : [{ ...assessment, agent: evidence.agent }];
  });
  return votes.length === run.evidence.length ? votes : null;
}

function resolvedPriorFindingIds(
  run: ReviewRun,
  prior: ReadonlyMap<string, Finding>,
): ReadonlySet<string> {
  return new Set(run.prior_finding_ids.filter((id) => {
    const finding = prior.get(id);
    if (finding === undefined ||
        (finding.review_generation !== undefined && run.generation <= finding.review_generation)) return false;
    const votes = retirementVotes(run, id);
    return votes !== null && priorFindingRetires(finding.agent, votes, narrowingOf(run) === undefined ? "whole" : "narrowed");
  }));
}

/** One Finding's votes in roster order, each with its reviewer, or null when any expected reviewer's vote is missing. */
function rosterVotes<A extends PriorFindingAssessment>(
  expectedAgents: readonly string[],
  evidence: readonly Readonly<{ agent: string; prior_assessments: readonly A[] }>[],
  findingId: string,
): NonEmptyPriorAssessments<A> | null {
  const assessments = expectedAgents.flatMap((agent) => {
    const assessment = evidence.find((candidate) => candidate.agent === agent)
      ?.prior_assessments.find((candidate) => candidate.finding_id === findingId);
    return assessment === undefined ? [] : [{ ...assessment, agent }];
  });
  const [first, ...rest] = assessments;
  return first === undefined || assessments.length !== expectedAgents.length ? null : [first, ...rest];
}

/**
 * The ledger a retiring run leaves on its resolution. It follows the run
 * (ADR-0110): a v6 run's ledger is cited (ADR-0180), a v2, v4 or v5 run's is
 * engine-completed, and each says so, whatever protocol the retired Finding was
 * raised under.
 */
function retiringLedger(run: ReviewRun, findingId: string): ResolutionLedger | null {
  if (run.reviewer_protocol === undefined) {
    const judged = rosterVotes(run.expected_agents, run.evidence, findingId);
    return judged === null ? null : { assessments: judged };
  }
  if (isCitedRun(run)) {
    const cited = rosterVotes(run.expected_agents, run.evidence, findingId);
    return cited === null ? null : { ledger: "cited", assessments: cited };
  }
  const completed = rosterVotes(run.expected_agents, run.evidence, findingId);
  return completed === null ? null : { ledger: "engine-completed", assessments: completed };
}

function retiredPriorFindings(
  run: ReviewRun,
  prior: ReadonlyMap<string, Finding>,
  resolvedIds: ReadonlySet<string>,
): readonly ResolvedFinding[] {
  return run.prior_finding_ids.flatMap((id) => {
    const finding = prior.get(id);
    if (finding === undefined || !resolvedIds.has(id)) return [];
    // resolvedIds holds only findings every reviewer assessed (retirementVotes),
    // so each expected agent has its assessment; a gap retires nothing.
    const ledger = retiringLedger(run, id);
    if (ledger === null) return [];
    const narrowing = narrowingOf(run);
    const resolution: FindingResolution = {
      kind: "resolved_by_remediation",
      generation: run.generation,
      packet_id: run.packet_id,
      head_sha: run.head_sha,
      expected_agents: run.expected_agents,
      ...ledger,
      ...(narrowing === undefined ? {} : { narrowed_from: narrowing.from }),
    };
    return [{ finding, resolution }];
  });
}

function finalizeReviewRun(task: Task, run: ReviewRun): Task {
  const priorFindings = task.findings ?? [];
  const prior = new Map(priorFindings.map((finding) => [finding.id, finding]));
  const resolvedIds = resolvedPriorFindingIds(run, prior);
  const resolved = [
    ...(task.resolved_findings ?? []),
    ...retiredPriorFindings(run, prior, resolvedIds),
  ];
  const active = appendAttributedNewFindings(
    task,
    run,
    priorFindings.filter((finding) => !resolvedIds.has(finding.id)),
    priorFindings,
    resolved,
    true,
  );
  // The acceptance seals the run's Subject Digest with the Findings it leaves
  // (ADR-0091), so a later Successor Carry can prove neither changed.
  const subject = run.reviewer_protocol === undefined || run.subject_digest === undefined
    ? {}
    : { subject_digest: acceptedSubjectDigest(run.subject_digest, { findings: active, refuted_findings: task.refuted_findings }) };
  // A narrowed run's acceptance says so (ADR-0094), so no later run reads it as a whole-roster review.
  const narrowing = narrowingOf(run);
  // A new acceptance is the Task's Review Basis from now on; the basis a
  // reopening kept is superseded and goes, so the two never sit side by side.
  const { review_basis: _superseded, ...unbased } = task;
  return {
    ...(run.workspace_scope === undefined ? task : unbased),
    review_status: active.some((finding) => finding.severity === "critical") ? "blocked" : "passed",
    review_error: undefined,
    review_evidence_failures: undefined,
    review_prior_unassessed: undefined,
    review_run: undefined,
    ...(run.workspace_scope === undefined ? {} : {
      accepted_review_authority: {
        generation: run.generation,
        packet_id: run.packet_id,
        head_sha: run.workspace_head_sha,
        scope: run.workspace_scope,
        run_id: run.wave_gate_run_id,
        authority_digest: run.wave_gate_authority_digest,
        ...(run.reviewer_protocol === undefined ? {} : { reviewer_protocol: run.reviewer_protocol }),
        ...subject,
        ...(narrowing === undefined ? {} : { narrowing }),
      },
    }),
    ...activeFindingAggregate(active),
    resolved_findings: resolved,
  };
}

type ReviewEvidenceClearance = Readonly<{
  outstanding: readonly string[];
  taskPatch: Pick<Task, "review_error" | "review_evidence_failures" | "review_prior_unassessed">;
}>;

/** The reviewer's failed slot, and the prior-unassessed record describing it, cleared. */
function clearReviewEvidenceFailure(task: Task, agent: string): ReviewEvidenceClearance {
  const outstanding = (task.review_evidence_failures ?? []).filter((failed) => failed !== agent);
  return {
    outstanding,
    taskPatch: outstanding.length > 0
      ? { review_evidence_failures: outstanding, review_prior_unassessed: settlePriorUnassessed(task.review_prior_unassessed, agent, null) }
      : { review_error: undefined, review_evidence_failures: undefined, review_prior_unassessed: undefined },
  };
}

/** `run` with one more reviewer's evidence, or null when it is not evidence of the version the run stores. */
function withCurrentEvidence(run: CurrentReviewRun, raw: ReviewRunEvidence): CurrentReviewRun | null {
  const evidence = parseCurrentRunEvidence(raw, evidenceVersionOf(run.reviewer_protocol), run.packet_id, run.generation);
  if (isCitedRun(run)) {
    return evidence?.protocolVersion === 6 ? Object.freeze({ ...run, evidence: Object.freeze([...run.evidence, evidence]) }) : null;
  }
  return evidence?.protocolVersion === 2 ? Object.freeze({ ...run, evidence: Object.freeze([...run.evidence, evidence]) }) : null;
}

/** Stage one reviewer atomically; activate changes only after the full roster lands. */
export function recordReviewRunEvidence(
  task: Task,
  packetId: string,
  generation: number,
  evidence: ReviewRunEvidence,
): ReviewRunTransition {
  const run = task.review_run;
  if (run === undefined) return { ok: false, error: `task ${task.id} has no review run in progress` };
  if (run.packet_id !== packetId || run.generation !== generation) {
    return { ok: false, error: `stale review evidence for task ${task.id} was ignored` };
  }
  if (!run.expected_agents.includes(evidence.agent)) {
    return { ok: false, error: `${evidence.agent} is not expected by review packet ${packetId}` };
  }
  if (run.evidence.some((stored) => stored.agent === evidence.agent)) {
    return { ok: false, error: `${evidence.agent} already supplied evidence for review packet ${packetId}` };
  }
  const slot = run.slot_authority?.find((candidate) => candidate.agent === evidence.agent);
  if (slot === undefined) {
    if (evidence.slot_id !== undefined || evidence.attempted !== undefined) {
      return { ok: false, error: `${evidence.agent} supplied slot authority to an unbound review packet` };
    }
  } else if (evidence.slot_id !== slot.slot_id || evidence.attempted !== slot.attempted) {
    return {
      ok: false,
      error: `${evidence.agent} evidence does not bind exact slot ${slot.slot_id} attempt ${slot.attempted}`,
    };
  }
  const assessmentIds = evidence.prior_assessments.map((assessment) => assessment.finding_id);
  if (assessmentIds.length !== run.prior_finding_ids.length ||
      assessmentIds.some((id, index) => id !== run.prior_finding_ids[index])) {
    return {
      ok: false,
      error: `${evidence.agent} must assess every prior finding exactly once in packet order`,
    };
  }
  const prior = new Map<string, Finding>((task.findings ?? []).map((finding) => [finding.id, finding]));
  const contradictory = evidence.prior_assessments.find((assessment) => {
    if (assessment.verdict !== "resolved_by_remediation") return false;
    const finding = prior.get(assessment.finding_id);
    return finding !== undefined && evidence.new_findings.some((draft) => sameFindingContent(finding, draft));
  });
  if (contradictory !== undefined) {
    return {
      ok: false,
      error: (
        `${evidence.agent} cannot mark prior finding ${contradictory.finding_id} resolved_by_remediation ` +
        "and re-emit the identical finding"
      ),
    };
  }
  let nextRun: ReviewRun;
  if (run.reviewer_protocol !== undefined) {
    const staged = withCurrentEvidence(run, evidence);
    if (staged === null) return { ok: false, error: "current review requires current evidence" };
    const currentSlot = run.slot_authority.find((candidate) => candidate.agent === evidence.agent);
    if (currentSlot === undefined || evidence.request_id !== currentSlot.request_id ||
        evidence.context_digest !== currentSlot.context_digest) {
      return { ok: false, error: "current evidence does not match issued request/context" };
    }
    nextRun = staged;
  } else {
    if (evidence.protocolVersion !== undefined) return { ok: false, error: "legacy review cannot accept current evidence" };
    nextRun = { ...run, evidence: [...run.evidence, evidence] };
  }
  const runError = reviewRunError(nextRun, task.review_generation, task.findings, "review_run");
  if (runError !== null) return { ok: false, error: runError };
  const complete = nextRun.expected_agents.every((agent) =>
    nextRun.evidence.some((stored) => stored.agent === agent)
  );
  const clearance = clearReviewEvidenceFailure(task, evidence.agent);
  const staged: Task = {
    ...task,
    review_status: clearance.outstanding.length > 0 ? "evidence_capture_failed" : "pending",
    ...clearance.taskPatch,
    review_run: nextRun,
  };
  return complete
    ? { ok: true, task: finalizeReviewRun(staged, nextRun), completed: true }
    : { ok: true, task: staged, completed: false };
}

/**
 * Merge one reviewer's findings into a task, accumulating rather than
 * overwriting. Never demotes review_status from "blocked" to "passed".
 *
 * `findings` (structured, identified) and the two `string[]` fields (derived
 * views) are appended in lockstep, so every claim added through this function
 * appears once in `findings` and in exactly the derived view matching its
 * severity. Ids continue past every ordinal `agent`
 * has ever been issued on this task, including ones now sitting in
 * `refuted_findings` (see nextOrdinal).
 */
export function mergeFindings(
  task: Task,
  findings: { readonly drafts: readonly LegacyDraftFinding[]; readonly criticalCount: number | null },
  agent: string,
): Task {
  if (task.review_run !== undefined) {
    throw new Error(
      `findings invariant: unbound merge cannot mutate active packet ${task.review_run.packet_id}`,
    );
  }
  const refuted = task.refuted_findings ?? [];
  // A pre-identity task's claims live only in the views. Appending beside them
  // without migrating would leave `findings` holding strictly less than the
  // views claim — the drift the load boundary now rejects outright.
  const existing = [
    ...(task.findings ?? []),
    ...recoverViewOnlyClaims(
      task.findings ?? [],
      refuted,
      { critical: task.critical_findings, advisory: task.advisory_findings },
      task.resolved_findings ?? [],
    ),
  ];
  const attributed = attributeFindings(
    findings.drafts,
    agent,
    nextOrdinal(existing, refuted, agent, task.resolved_findings ?? []),
  );
  const merged = [...existing, ...attributed];

  // THIS reviewer's evidence landed, so it is no longer outstanding. Any other
  // reviewer's still is: `evidence_capture_failed` records a transcript nobody
  // could parse, and a sibling's clean pass is not evidence about it. Erasing
  // the status here — which is what happened while it was a bare per-task
  // value — made the gate outcome depend on which reviewer finished last.
  const clearance = clearReviewEvidenceFailure(task, agent);

  // Either source may say "blocked": `criticalCount` is the reviewer's own
  // tally, and the captured criticals are what the gate will actually count.
  // Trusting the tally alone let `CRITICAL_COUNT: 0` beside a real `CRITICAL:`
  // line record `passed` — and a task pinned at `passed` is one that
  // `applyFindingOutcomes`' promotion guard can never adjudicate.
  //
  // Counted over the MERGED set rather than this reviewer's drafts alone. While
  // the count came from the incoming drafts, clearing the last outstanding
  // evidence failure with a clean re-run demoted a task straight to `passed`
  // over criticals a different reviewer had already recorded — the status had
  // been masked by `evidence_capture_failed`, so the `blocked` branch below
  // could not see them.
  const hasCritical =
    (findings.criticalCount ?? 0) > 0 || merged.some((finding) => finding.severity === "critical");
  let reviewStatus: ReviewStatus = "passed";
  if (clearance.outstanding.length > 0) reviewStatus = "evidence_capture_failed";
  else if (task.review_status === "blocked" || hasCritical) reviewStatus = "blocked";

  return {
    ...task,
    review_status: reviewStatus,
    // `review_error` describes an evidence-capture failure and nothing else.
    // A reviewer that DID emit its evidence supersedes that record — but only
    // once NO reviewer's evidence is outstanding, or the surviving failure
    // would sit at `evidence_capture_failed` with nothing saying why.
    ...clearance.taskPatch,
    ...activeFindingAggregate(merged),
  };
}

/** Strip the wave scoping a brief added, recovering the task-local finding id. */
function localFindingId(briefId: string, taskId: string): string {
  return briefId.startsWith(`${taskId}:`) ? briefId.slice(taskId.length + 1) : briefId;
}

/**
 * Move this task's refuted findings out of the active set and into
 * `refuted_findings`, keeping the authoritative array and its derived views in
 * lockstep.
 *
 * This is the only demotion of `review_status` from `blocked` to `passed` that
 * ADJUDICATES anything. mergeFindings never demotes, because a reviewer
 * finishing second must not erase the first one's block — a concurrency rule.
 * The panel is a different actor: it runs after every reviewer, adjudicates the
 * accumulated set, and deciding whether the block stands is its entire purpose.
 * A task whose criticals were all refuted IS passed. `evidence_capture_failed`
 * is never promoted — nothing was adjudicated there.
 *
 * (`store-review-findings` — the manual operator override — and
 * the Wave Gate completion's advancement also write `passed`. Neither adjudicates a
 * finding; they replace the review record and close out a verified wave.)
 */
export function applyFindingOutcomes(
  task: Task,
  outcomes: readonly AdjudicatedFinding[],
): Task {
  // A type PREDICATE, not a bare boolean filter: `AdjudicatedFinding` is a
  // union whose `survives: false` arm carries `NonEmptyRefutations`, and only a
  // predicate carries that narrowing through to the records built below. With a
  // plain filter the compiler kept the widened `readonly Refutation[]` and the
  // stored record's non-emptiness had to be re-asserted by hand — which is how
  // the invariant went missing from `RefutedFinding` in the first place.
  const refutedHere = (
    outcome: AdjudicatedFinding,
  ): outcome is Extract<AdjudicatedFinding, { survives: false }> =>
    outcome.finding.taskId === task.id && !outcome.survives;

  const mine = outcomes.filter(refutedHere);
  if (mine.length === 0) return task;
  if (task.review_run !== undefined) {
    throw new Error(
      `findings invariant: cannot adjudicate ${task.id} while review packet ${task.review_run.packet_id} is still collecting evidence`,
    );
  }

  const refutedLocalIds = new Set(
    mine.map((outcome) => localFindingId(outcome.finding.id, task.id)),
  );
  const kept = (task.findings ?? []).filter((finding) => !refutedLocalIds.has(finding.id));
  const removed = (task.findings ?? []).filter((finding) => refutedLocalIds.has(finding.id));

  const refutedRecords: RefutedFinding[] = mine.map((outcome) => {
    const localId = localFindingId(outcome.finding.id, task.id);
    const finding = removed.find((f) => f.id === localId);
    // Throw rather than skip, for the reason `requireEntry` throws: the brief
    // is built from `task.findings` and the load boundary proves lockstep, so a
    // miss here is a broken invariant, not a degraded input. Skipping it wrote
    // no audit record while the serialized tally and the operator line both
    // still reported the finding as refuted — and dropping the last critical
    // that way promotes `blocked → passed` with nothing to show for it. The
    // reachable window is a `store-review-findings` override landing between
    // `brief` and `tally`, which invalidates every brief id for that task.
    if (finding === undefined) {
      throw new Error(
        `findings invariant: ${task.id} has no finding '${localId}' the panel adjudicated — ` +
          `the task graph changed between brief and tally; re-run the brief`,
      );
    }
    // No emptiness check: `mine` is filtered on `!survives`, which narrows
    // `outcome.refutations` to NonEmptyRefutations. The runtime throw this
    // replaces guarded a state the type now cannot express.
    return { finding, refutations: outcome.refutations };
  });

  // Derived from `kept`, the authority, rather than inferred from the view a
  // few lines below it — the promotion must not depend on the lockstep holding.
  const reviewStatus =
    task.review_status === "blocked" && kept.every((finding) => finding.severity !== "critical")
      ? "passed"
      : task.review_status;

  return {
    ...task,
    ...(reviewStatus ? { review_status: reviewStatus } : {}),
    findings: kept,
    critical_findings: viewAfterRemoval(task.critical_findings, kept, removed, "critical"),
    advisory_findings: viewAfterRemoval(task.advisory_findings, kept, removed, "advisory"),
    refuted_findings: [...(task.refuted_findings ?? []), ...refutedRecords],
  };
}

/**
 * The derived view after a refutation: `kept`'s claims, plus anything the old
 * view held that no live finding accounts for.
 *
 * Not `removeOnce(oldView, removedClaims)`. That conserved the right COUNT and
 * silently reordered: `removeOnce` deletes the FIRST occurrence of a claim while
 * `kept` deletes the one at the refuted index, so two findings wording a claim
 * identically — which the multiset comparison exists precisely because reviewers
 * do — left the view in a different order than the array it summarizes. Given
 * findings `[!, B, !, B]` and a refutation of the SECOND `B`, the array became
 * `[!, B, !]` and the view `[!, !, B]`.
 *
 * `findingsLockstepError` compares as a multiset, so the load boundary accepted
 * it and nothing failed — but `--fix` re-derives the views from `findings`, so
 * the next repair rewrote the file to no purpose, and any reader pairing the two
 * by position reads one finding's claim against another's identity.
 *
 * Deriving from `kept` makes the order right by construction. The leftover term
 * is what `removeOnce` was really buying: a pre-identity task can hold view
 * claims no structured finding accounts for, and dropping those would delete a
 * critical the wave gate counts. They are conserved, after the derived claims,
 * exactly as `recoverViewOnlyClaims` would later find them.
 */
function viewAfterRemoval(
  oldView: readonly string[] | undefined,
  kept: readonly Finding[],
  removed: readonly Finding[],
  severity: FindingSeverity,
): readonly string[] {
  const derived = claimsOfSeverity(kept, severity);
  const survivingView = removeOnce(oldView ?? [], claimsOfSeverity(removed, severity));
  const orphans = removeOnce(survivingView, derived);
  return orphans.length === 0 ? derived : [...derived, ...orphans];
}
