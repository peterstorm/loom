/**
 * The Finding / Review Run / Refutation vocabulary — the concept's SHAPE.
 *
 * This is the leaf shape volume of the Finding concept whose behaviour and
 * invariants live in core/findings.ts (the concept's one owner; see its
 * header). It moved here from the types.ts catch-all (atl-2): types.ts and
 * core/findings.ts both need these names, and a leaf volume is what keeps
 * the module graph acyclic — types.ts binds its schema-root Task fields to
 * this module one-way, while core/findings.ts keeps its type-only
 * Task/ReviewStatus edge to types.ts and re-exports this whole surface.
 *
 * Pure module: no I/O, no clock, no randomness. No imports except the
 * reviewer wire contract that defines the current draft shape and the leaf that
 * owns a Wave document's shape.
 */

import type { PriorFindingVerdictV6, ReviewerDraftV2, ReviewerDraftV6, ReviewerProtocolDescriptor } from "./reviewer-contract";
import type { WaveSpecCheckDocumentAuthority } from "./wave-spec-check-document";
// --- Finding / Review Run / Refutation vocabulary (the concept's shape) ---
//
// Moved here from types.ts (atl-2). Re-exported by types.ts; these are the
// definitions.

/** Severity tuple — the source of truth `parseFindingSeverity` proves against. */
export const FINDING_SEVERITIES = ["critical", "advisory"] as const;
export type FindingSeverity = (typeof FINDING_SEVERITIES)[number];

/**
 * A normalized reviewer finding draft: claim whitespace is canonicalized and
 * optional locations are sanitized before this shape is constructed. It
 * deliberately carries NO identity — `attributeFindings` in core/findings.ts
 * is the only place identity is derived.
 */
export interface LegacyDraftFinding {
  readonly protocolVersion?: never;
  readonly basis?: never;
  readonly reason?: never;
  readonly severity: FindingSeverity;
  /** Unverified reviewer-supplied single-line location hint, or null. */
  readonly file: string | null;
  /** 1-based line, or null. */
  readonly line: number | null;
  /** The single assertion a verifier will try to refute. */
  readonly claim: string;
}

/** Exact v2, v4 or v5 wire data plus its engine-owned durable discriminator: free-text references. */
export type UncitedDraftFinding = ReviewerDraftV2 & Readonly<{ protocolVersion: 2 }>;
/** Exact v6 wire data plus its discriminator: references are typed citations (ADR-0182). */
export type CitedDraftFinding = ReviewerDraftV6 & Readonly<{ protocolVersion: 6 }>;
export type CurrentDraftFinding = UncitedDraftFinding | CitedDraftFinding;
export type DraftFinding = LegacyDraftFinding | CurrentDraftFinding;
declare const FINDING_ID: unique symbol;
/**
 * A task-local Finding ID (e.g. `code-reviewer-1`): colon- and
 * whitespace-free, with any trailing decimal ordinal a safe integer, so it
 * composes unambiguously into a `task-id:finding-id` WaveFindingId.
 * `parseFindingId` in core/findings.ts is its only constructor. The brand is
 * type-only, so persisted JSON is byte-identical to the plain string.
 */
export type FindingId = string & { readonly [FINDING_ID]: true };
export type FindingIdentity = Readonly<{ id: FindingId; agent: string }> & (
  | Readonly<{ review_generation?: never; review_packet_id?: never }>
  | Readonly<{ review_generation: number; review_packet_id: string }>
);
/** `attributeFindings` mints identity; stored parsers rehydrate it without changing current evidence. */
export type Finding = DraftFinding & FindingIdentity;

/** The verdicts a reviewer can judge a prior Finding with. */
export const PRIOR_FINDING_VERDICTS = ["resolved_by_remediation", "still_present"] as const;
export type PriorFindingVerdict = (typeof PRIOR_FINDING_VERDICTS)[number];

/**
 * One reviewer's explicit assessment of one finding that pre-dates the run, as
 * protocols v1 to v5 carry it: its evidence, if any, is in the prose of `reason`.
 */
export interface JudgedPriorFindingAssessment {
  readonly finding_id: string;
  readonly verdict: PriorFindingVerdict;
  readonly reason: string;
  readonly fixedAt?: never;
  readonly counterEvidence?: never;
}

/**
 * One reviewer's assessment under protocol v6 (ADR-0182): each verdict carries
 * the citations admission checked against the frozen scope.
 */
export type CitedPriorFindingAssessment = Readonly<{ finding_id: string }> & (
  | (Extract<PriorFindingVerdictV6, { verdict: "resolved_by_remediation" }> & Readonly<{ counterEvidence?: never }>)
  | (Extract<PriorFindingVerdictV6, { verdict: "still_present" }> & Readonly<{ fixedAt?: never }>)
);

/**
 * The engine's sentence on a prior Finding a reviewer's payload left out. It is
 * the only reason a `not_assessed` record may carry, so a stored record can
 * never pass off a reviewer's words as the engine's default or the reverse.
 */
export const NOT_ASSESSED_REASON =
  "The reviewer's payload did not assess this prior Finding; the engine recorded it as not assessed, so this vote never retires it.";

declare const NOT_ASSESSED: unique symbol;

/**
 * A prior Finding a reviewer's payload omitted, as an engine before ADR-0128
 * recorded it (ADR-0110): the record says it was defaulted, not judged. The
 * engine no longer writes one: an omission is refused, and a final attempt's
 * omission fails the slot. Stored evidence keeps loading, and for retirement
 * the record weighs as a `still_present` with no counter-evidence: an owner's
 * omission keeps its Finding active, another reviewer's never blocks the owner.
 *
 * Constructed only when `parseStoredPriorAssessments`
 * (core/prior-assessment-ledger) reads that history back, so no code can write
 * a new record that claims to be the engine's default.
 */
export type NotAssessedPriorFinding = Readonly<{
  finding_id: string;
  verdict: "not_assessed";
  reason: typeof NOT_ASSESSED_REASON;
  fixedAt?: never;
  counterEvidence?: never;
}> & { readonly [NOT_ASSESSED]: true };

/** One entry of a v2, v4 or v5 run's ledger: judged, or recorded as not assessed. */
export type EngineCompletedAssessment = JudgedPriorFindingAssessment | NotAssessedPriorFinding;

/** One entry of a reviewer's Prior Assessment Ledger, whatever protocol its run was issued under. */
export type PriorFindingAssessment = EngineCompletedAssessment | CitedPriorFindingAssessment;

/**
 * A Wave reviewer slot whose final attempt left issued prior Findings without a
 * verdict (ADR-0128), as its Task stores it (`Task.review_prior_unassessed`):
 * the reviewer, its slot and the omitted Finding IDs in issued order. It sits
 * beside the slot's evidence-capture failure (the agent is one of
 * `review_evidence_failures`) and leaves with it, so the Gate, its retries and
 * status read the failure as this value, never from `review_error` prose.
 * Versioned so the State File can parse a later shape beside this one.
 */
export type StoredPriorUnassessed = Readonly<{
  schemaVersion: 1;
  kind: "prior-unassessed";
  agent: string;
  slot_id: string;
  omitted: readonly [string, ...string[]];
}>;

/**
 * A reviewer's ledger as its Review Run evidence keeps it. A historical (v1)
 * run never had its ledger completed, so its entries are judged only; a v2, v4
 * or v5 run's ledger is engine-completed and may hold `not_assessed` records; a
 * v6 run's entries all carry their citations.
 */
interface ReviewRunEvidenceBase<A extends PriorFindingAssessment> {
  readonly agent: string;
  readonly prior_assessments: readonly A[];
}

/** Evidence from a legacy/non-Wave packet that has no engine-issued slot. */
export type UnboundReviewRunEvidence = Readonly<ReviewRunEvidenceBase<JudgedPriorFindingAssessment> & {
  readonly protocolVersion?: never;
  readonly new_findings: readonly LegacyDraftFinding[];
  readonly request_id?: never;
  readonly context_digest?: never;
  readonly slot_id?: never;
  readonly attempted?: never;
}>;

/** Evidence whose transcript was accepted under one exact engine-issued slot attempt. */
export type SlotBoundReviewRunEvidence = Readonly<ReviewRunEvidenceBase<JudgedPriorFindingAssessment> & {
  readonly protocolVersion?: never;
  readonly new_findings: readonly LegacyDraftFinding[];
  readonly request_id?: never;
  readonly context_digest?: never;
  readonly slot_id: string;
  readonly attempted: 1 | 2;
}>;

/** Evidence staged by one reviewer. It activates only through successful
 * whole-run finalization or the narrower incomplete-run retirement path, which
 * preserves accepted new Findings while withholding prior-Finding resolutions. */
export type LegacyReviewRunEvidence = UnboundReviewRunEvidence | SlotBoundReviewRunEvidence;
/** The exact issued slot attempt a current reviewer's evidence was accepted under. */
type CurrentEvidenceSlot = Readonly<{ slot_id: string; attempted: 1 | 2; request_id: string; context_digest: string }>;
/** Evidence of a run issued under v2, v4 or v5. */
export type UncitedReviewRunEvidence = CurrentEvidenceSlot & Readonly<ReviewRunEvidenceBase<EngineCompletedAssessment> & {
  protocolVersion: 2;
  new_findings: readonly UncitedDraftFinding[];
}>;
/** Evidence of a run issued under v6 (ADR-0182). */
export type CitedReviewRunEvidence = CurrentEvidenceSlot & Readonly<ReviewRunEvidenceBase<CitedPriorFindingAssessment> & {
  protocolVersion: 6;
  new_findings: readonly CitedDraftFinding[];
}>;
export type CurrentReviewRunEvidence = UncitedReviewRunEvidence | CitedReviewRunEvidence;
export type ReviewRunEvidence = LegacyReviewRunEvidence | CurrentReviewRunEvidence;

/** Engine-issued semantic-slot authority for one member of an active Review
 * Run. Legacy runs may omit this field, but exact-slot Wave recovery refuses
 * such runs rather than accepting caller-authored attempt evidence. */
type ReviewRunSlotBase = Readonly<{ agent: string; slot_id: string; attempted: 1 | 2 }>;
export type LegacyReviewRunSlotAuthority = ReviewRunSlotBase & Readonly<{
  request_id?: never; context_digest?: never; carried_from?: never;
}>;
type CurrentReviewRunSlotIdentity = ReviewRunSlotBase & Readonly<{ request_id: string; context_digest: string }>;

/**
 * The Wave Gate run, its authority digest and the Review Packet that issued a
 * carried slot's accepted evidence (ADR-0089). Always a run other than the
 * one whose Review Run holds the slot: the State File refuses a carried slot
 * naming its own run, or one without evidence.
 */
export type ReviewSlotOrigin = Readonly<{ run_id: string; authority_digest: string; packet_id: string }>;

/** A slot this Review Run's own Wave Gate run issued. */
export type IssuedReviewRunSlotAuthority = CurrentReviewRunSlotIdentity & Readonly<{ carried_from?: never }>;

/**
 * Carried Review Evidence (ADR-0089): a slot a restart carried into this run
 * by reference. It keeps the slot, request and context identity of the run
 * that issued it, so the evidence it accepted still binds exactly; this run
 * never re-mints identity for work it did not issue.
 */
export type CarriedReviewRunSlotAuthority = CurrentReviewRunSlotIdentity & Readonly<{ carried_from: ReviewSlotOrigin }>;

export type CurrentReviewRunSlotAuthority = IssuedReviewRunSlotAuthority | CarriedReviewRunSlotAuthority;
export type ReviewRunSlotAuthority = LegacyReviewRunSlotAuthority | CurrentReviewRunSlotAuthority;

/**
 * In-progress, packet-bound review run. Every expected reviewer must cover every
 * prior finding exactly once before any prior finding can leave the active set.
 */
type ReviewRunBase = Readonly<{
  generation: number;
  packet_id: string;
  head_sha: string;
  expected_agents: readonly [string, ...string[]];
  prior_finding_ids: readonly string[];
}>;

type ReviewRunWorkspaceAuthority =
  | Readonly<{
      workspace_scope?: never;
      workspace_head_sha?: never;
      wave_gate_run_id?: never;
      wave_gate_authority_digest?: never;
    }>
  | Readonly<{
      /** Exact Wave authority that issued this byte snapshot. */
      workspace_scope: readonly string[];
      workspace_head_sha: string;
      wave_gate_run_id: string;
      wave_gate_authority_digest: string;
    }>;

declare const SUBJECT_DIGEST: unique symbol;
declare const SEALED_SUBJECT_DIGEST: unique symbol;
declare const DISPOSITION_COUNT: unique symbol;

/**
 * The Subject Digest of what one Task's Wave reviewer packets present, except
 * its Findings (ADR-0091). Minted only by `waveTaskSubjectDigest`, read back
 * only through `parseSubjectDigest` (core/review-subject).
 */
export type SubjectDigest = string & { readonly [SUBJECT_DIGEST]: true };

/**
 * A Subject Digest sealed with the Finding IDs an acceptance left. Minted only
 * by `acceptedSubjectDigest`, read back only through `parseSealedSubjectDigest`;
 * never interchangeable with the raw digest a Review Run records.
 */
export type SealedSubjectDigest = string & { readonly [SEALED_SUBJECT_DIGEST]: true };

/**
 * What a current Review Run (`D` its Subject Digest) or acceptance (`D` the
 * sealed one) records of what its reviewers were shown, as the State File
 * stores it (ADR-0091). A record from before the Subject Digest has neither
 * field. `sealed_plan` is the plan the packets named, its path and the digest
 * of the whole file, both null for a Wave with no plan. It is absent only on a
 * record from before loom#237, which says nothing about the plan; every new run
 * is sealed through `reviewSealOf` (core/review-subject), which needs it.
 * `planSealOf` there interprets it: absent is not "no plan".
 */
export type ReviewSeal<D> =
  | Readonly<{ subject_digest?: never; sealed_plan?: never }>
  | Readonly<{ subject_digest: D; sealed_plan?: WaveSpecCheckDocumentAuthority }>;

/**
 * How many `advisory_dispositions` records a Review Run's packets were rendered
 * over (ADR-0131): a positive count. Minted only in core/disposition-count: by
 * `dispositionCountOf` when a run is installed, and by `parseDispositionCount`
 * when a stored run is read back.
 */
export type DispositionCount = number & { readonly [DISPOSITION_COUNT]: true };

/**
 * The change classes that narrow a re-review's roster (ADR-0094): a change of
 * comments only, of documentation files only, or of test files only. Code is
 * never one: a code change is reviewed by the whole roster.
 */
export const NARROWING_CHANGE_CLASSES = ["comment", "doc", "test"] as const;
export type NarrowingChangeClass = (typeof NARROWING_CHANGE_CLASSES)[number];

/**
 * The accepted review a narrowed run was judged against: its run, authority
 * digest, Review Packet and reviewed workspace head.
 */
export type ReviewBasisReference = Readonly<{ run_id: string; authority_digest: string; packet_id: string; head_sha: string }>;

/**
 * How a Review Run's roster was narrowed (ADR-0094): the derived roster it was
 * narrowed from, the change classes that chose its roles, and the basis the
 * change was measured against. Present only on a narrowed run and on the
 * acceptance it records, so neither can pass for a whole-roster review.
 */
export type ReviewNarrowing = Readonly<{
  from: readonly [string, ...string[]];
  change: readonly [NarrowingChangeClass, ...NarrowingChangeClass[]];
  basis: ReviewBasisReference;
}>;

/** Workspace authority is either wholly absent on an unbound/legacy run or complete. */
export type LegacyReviewRun = Readonly<ReviewRunBase & ReviewRunWorkspaceAuthority & {
  reviewer_protocol?: never;
  evidence: readonly LegacyReviewRunEvidence[];
  slot_authority?: readonly [LegacyReviewRunSlotAuthority, ...LegacyReviewRunSlotAuthority[]];
}>;
/**
 * A current run issued under descriptor `D`, with the one kind of evidence
 * that descriptor stores (`evidenceVersionOf`), so a run cannot mix versions.
 * Its seal's Subject Digest covers every fact of the Task's review subject
 * except its Findings, which the run records as `prior_finding_ids`.
 */
type CurrentReviewRunOf<D extends ReviewerProtocolDescriptor, E extends CurrentReviewRunEvidence> =
  Readonly<ReviewRunBase & Extract<ReviewRunWorkspaceAuthority, { workspace_scope: readonly string[] }> & ReviewSeal<SubjectDigest> & {
  reviewer_protocol: D;
  evidence: readonly E[];
  slot_authority: readonly [CurrentReviewRunSlotAuthority, ...CurrentReviewRunSlotAuthority[]];
  /**
   * How many `advisory_dispositions` records existed when this run was
   * installed (ADR-0131). Its packets' decided-advisories section is rendered
   * over exactly those, so a decision recorded while the run collects cannot
   * change a packet already issued. Absent when there were none.
   */
  dispositions_seen?: DispositionCount;
  /**
   * How this run's roster (`expected_agents`) was narrowed from the derived
   * one (ADR-0094). Absent on a run issued its whole derived roster.
   */
  narrowing?: ReviewNarrowing;
}>;
/** A run issued under v2, v4 or v5. */
export type UncitedReviewRun = CurrentReviewRunOf<Exclude<ReviewerProtocolDescriptor, { version: 6 }>, UncitedReviewRunEvidence>;
/** A run issued under v6 (ADR-0182). */
export type CitedReviewRun = CurrentReviewRunOf<Extract<ReviewerProtocolDescriptor, { version: 6 }>, CitedReviewRunEvidence>;
export type CurrentReviewRun = UncitedReviewRun | CitedReviewRun;
export type ReviewRun = LegacyReviewRun | CurrentReviewRun;

type AcceptedReviewAuthorityBase = Readonly<{
  generation: number;
  packet_id: string;
  head_sha: string;
  scope: readonly string[];
}>;

type AcceptedReviewRunAuthority =
  | Readonly<{ run_id?: never; authority_digest?: never }>
  | Readonly<{ run_id: string; authority_digest: string }>;

/** Review authority retained after a roster closes. It is the immutable source
 * for completion integrity and completed-Wave reopening; graph summaries are
 * never substituted for it. Run authority is either wholly absent for legacy
 * evidence or complete, so a partially bound accepted run is unrepresentable. */
export type LegacyAcceptedReviewAuthority = Readonly<AcceptedReviewAuthorityBase & AcceptedReviewRunAuthority & { reviewer_protocol?: never }>;
/** A current acceptance. Its seal is its run's, with the Subject Digest bound to the Findings it left (`acceptedReviewSeal`). */
export type CurrentAcceptedReviewAuthority = Readonly<AcceptedReviewAuthorityBase & ReviewSeal<SealedSubjectDigest> & {
  run_id: string;
  authority_digest: string;
  reviewer_protocol: ReviewerProtocolDescriptor;
  /** The narrowing of the run this acceptance closed (ADR-0094); absent on a whole-roster acceptance. */
  narrowing?: ReviewNarrowing;
}>;
export type AcceptedReviewAuthority = LegacyAcceptedReviewAuthority | CurrentAcceptedReviewAuthority;

/** One reviewer's ledger entry for a retired Finding, as its resolution keeps it. */
export type FindingResolutionAssessment<A extends PriorFindingAssessment = PriorFindingAssessment> = A & Readonly<{ agent: string }>;

export type NonEmptyPriorAssessments<A extends PriorFindingAssessment = PriorFindingAssessment> = readonly [
  FindingResolutionAssessment<A>,
  ...FindingResolutionAssessment<A>[],
];

type FindingResolutionBase = Readonly<{
  kind: "resolved_by_remediation";
  generation: number;
  packet_id: string;
  head_sha: string;
  expected_agents: readonly [string, ...string[]];
  /**
   * The derived roster a narrowed run's `expected_agents` were narrowed from
   * (ADR-0094). Present only on a narrowed run's resolution, which retires a
   * Finding only on its owner's vote.
   */
  narrowed_from?: readonly [string, ...string[]];
}>;

/**
 * A resolution's votes: the ledger entries of the run that retired its Finding,
 * so their shape follows that run, not the Finding (ADR-0110). A v2, v4 or v5
 * run's ledger is engine-completed (`ledger: "engine-completed"`) and may hold
 * `not_assessed` votes, whatever protocol the retired Finding was raised
 * under. A v6 run's is `cited`: every vote carries its citations (ADR-0182). A
 * resolution without the stamp, which a historical run or an engine before
 * ADR-0110 wrote, holds judged votes only.
 */
export type ResolutionLedger =
  | Readonly<{ ledger?: never; assessments: NonEmptyPriorAssessments<JudgedPriorFindingAssessment> }>
  | Readonly<{ ledger: "engine-completed"; assessments: NonEmptyPriorAssessments<EngineCompletedAssessment> }>
  | Readonly<{ ledger: "cited"; assessments: NonEmptyPriorAssessments<CitedPriorFindingAssessment> }>;

/** Why a previously valid finding left the active set after implementation. */
export type FindingResolution = FindingResolutionBase & ResolutionLedger;

/** A remediated finding, kept separately from findings a panel proved false. */
export interface ResolvedFinding {
  readonly finding: Finding;
  readonly resolution: FindingResolution;
}

/**
 * One verifier's refutation: the lens that voted to kill a finding, and why.
 *
 * A pair, not two positionally-aligned arrays. The parallel-array form let a
 * lens list and a reason list disagree in length, which no reader could detect
 * and only a runtime check in the parser could reject; here the misalignment is
 * unrepresentable.
 *
 * `lens` is the open string form on purpose: a refutation record OUTLIVES the
 * lens table that produced it, and a stored audit trail must not become
 * unreadable because a lens was later renamed or retired.
 */
export interface Refutation {
  readonly lens: string;
  readonly reason: string;
}

/**
 * One or more refutations.
 *
 * A refuted finding always has at least one — `countRefutationVotes` (reached
 * per finding from `tallyRefutations`) destructures `[head, ...tail]` at the
 * vote site specifically to establish it, and
 * `parseStoredRefutation` rejects an empty list on the way back in. The
 * invariant was proven on write and on read and then forgotten by the type in
 * between, so `RefutedFinding` documented in a comment what `AdjudicatedFinding`
 * and `FindingOutcome` already express. The shape lives beside its consumers
 * here, so the in-flight and at-rest forms cannot disagree about whether a
 * refuted finding may have zero refutations.
 */
export type NonEmptyRefutations = readonly [Refutation, ...Refutation[]];

/**
 * A finding a refutation panel killed, together with why.
 *
 * Recorded, never deleted: a wrong refutation is a shipped bug, and a silently
 * dropped critical finding is indistinguishable from one that was never found.
 */
export interface RefutedFinding {
  readonly finding: Finding;
  /** The lenses that refuted it, with their reasoning, in lens order. */
  readonly refutations: NonEmptyRefutations;
}
