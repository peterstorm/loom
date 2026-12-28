/**
 * The seal of a Wave review (ADR-0091): its Subject Digest and the plan it
 * read, as a Review Run records them and an acceptance keeps them.
 *
 * A Review Run records the Subject Digest of what its packets presented
 * (`waveTaskSubjectDigest` mints it through `subjectDigestOf`). Its acceptance
 * seals that digest together with the Finding IDs the acceptance left behind,
 * so a later Successor Carry can prove that nothing the review judged, and
 * nothing it concluded, has changed since. The Finding term is the union of
 * the Task's active and refuted Finding IDs: a Refutation Panel only moves a
 * Finding from one set to the other, so its verdicts leave the seal intact,
 * while any added, resolved or removed Finding breaks it.
 *
 * The plan's path and the digest of its bytes are kept beside the Subject
 * Digest, not hashed into it, so a refusal can say what happened to the plan,
 * and can tell a review sealed to its plan from one recorded before the plan
 * was sealed.
 *
 * The two subject digests are distinct brands, each minted only here and read
 * back from the State File only through its parser, so a raw digest can never
 * stand in for a sealed one.
 *
 * A leaf: the finalisation write (`findings.ts`), the State File boundary, the
 * carry rule (`wave-review-carry.ts`) and the narrowing rules
 * (`wave-review-roles.ts`, `review-narrowing.ts`) all go through it, so they
 * cannot disagree.
 *
 * Pure: no I/O, no clock, no randomness.
 */
import { isSha256Hex, sha256Hex } from "./digest";
import type { Finding, RefutedFinding, ReviewSeal, SealedSubjectDigest, SubjectDigest } from "./findings-shape";
import type { DomainResult } from "./orchestration-contract/identity";
import { parseWaveSpecCheckDocumentAuthority, sameWaveDocument, type WaveSpecCheckDocumentAuthority } from "./wave-spec-check-document";

/** The Subject Digest of one canonically constructed subject record. */
export const subjectDigestOf = (subject: unknown): SubjectDigest => sha256Hex(JSON.stringify(subject)) as SubjectDigest;

/** A stored Subject Digest, or null when `raw` is no SHA-256 digest. */
export const parseSubjectDigest = (raw: unknown): SubjectDigest | null =>
  isSha256Hex(raw) ? raw as SubjectDigest : null;

/** A stored sealed Subject Digest, or null when `raw` is no SHA-256 digest. */
export const parseSealedSubjectDigest = (raw: unknown): SealedSubjectDigest | null =>
  isSha256Hex(raw) ? raw as SealedSubjectDigest : null;

/**
 * The seal a stored record holds, or which field is malformed. Only a
 * `current` record may hold one, and a sealed plan only beside a Subject
 * Digest. `parseDigest` reads the record's own kind of Subject Digest.
 */
export function parseReviewSeal<D>(
  raw: Readonly<Record<string, unknown>>,
  current: boolean,
  parseDigest: (raw: unknown) => D | null,
): DomainResult<ReviewSeal<D>, string> {
  const planStored = Object.hasOwn(raw, "sealed_plan");
  if (!planStored && !Object.hasOwn(raw, "subject_digest")) return { ok: true, value: {} };
  const subject = current ? parseDigest(raw.subject_digest) : null;
  if (subject === null) return { ok: false, error: "subject_digest must be a lowercase SHA-256 digest" };
  if (!planStored) return { ok: true, value: { subject_digest: subject } };
  const plan = parseWaveSpecCheckDocumentAuthority(raw.sealed_plan);
  return plan.ok
    ? { ok: true, value: { subject_digest: subject, sealed_plan: plan.value } }
    : { ok: false, error: "sealed_plan must be exactly a plan's path and lowercase SHA-256 contentDigest, or both null for a Wave with no plan," };
}

/** The seal of a newly written Review Run: what its packets presented, and the plan they named. */
export type NewReviewSeal = Readonly<{ subject_digest: SubjectDigest; sealed_plan: WaveSpecCheckDocumentAuthority }>;

/**
 * The one mint of a new run's seal: the install and a restart's rebind both
 * seal through it, so neither can leave the plan out.
 */
export const reviewSealOf = (sealed: Readonly<{ subject: SubjectDigest; plan: WaveSpecCheckDocumentAuthority }>): NewReviewSeal =>
  Object.freeze({ subject_digest: sealed.subject, sealed_plan: sealed.plan });

/** What a record says of the plan its reviewers were pointed at. */
export type PlanSeal =
  /** Nothing: it was recorded before the plan was sealed. Never read this as "unchanged". */
  | Readonly<{ kind: "not-sealed" }>
  /** This plan, or none when its path is null. */
  | Readonly<{ kind: "sealed"; plan: WaveSpecCheckDocumentAuthority }>;

/** The plan seal of a Review Run or an acceptance: the one place that interprets `sealed_plan`; the rest only parses, copies or mints it. */
export function planSealOf(record: ReviewSeal<unknown>): PlanSeal {
  return Object.freeze(record.sealed_plan === undefined
    ? { kind: "not-sealed" }
    : { kind: "sealed", plan: record.sealed_plan });
}

/** A review sealed to `sealed`, while the Wave's plan is now `plan`; `planChangeSince` mints it only when the two differ. */
export type ChangedPlan = Readonly<{ kind: "changed"; sealed: WaveSpecCheckDocumentAuthority; plan: WaveSpecCheckDocumentAuthority }>;

/** Why a review's evidence does not rest on the plan as it stands. */
export type PlanChange = Extract<PlanSeal, { kind: "not-sealed" }> | ChangedPlan;

/**
 * Why the plan `record` was sealed to is not `plan`, the plan as it stands, or
 * null when it is. The one definition: carrying an acceptance, carrying slots
 * and narrowing a roster against a Review Basis all ask it, so no reviewer is
 * left out on the strength of a review that read another plan.
 */
export function planChangeSince(record: ReviewSeal<unknown>, plan: WaveSpecCheckDocumentAuthority): PlanChange | null {
  const seal = planSealOf(record);
  if (seal.kind === "not-sealed") return seal;
  return sameWaveDocument(seal.plan, plan) ? null : Object.freeze({ kind: "changed", sealed: seal.plan, plan });
}

/** What happened to the plan, in the operator's words. */
export function describePlanChange(change: PlanChange): string {
  if (change.kind === "not-sealed") {
    return "its review was recorded before reviews were sealed to the plan, so nothing shows which plan it read";
  }
  const { sealed, plan } = change;
  if (sealed.path === null) return `the TaskGraph now names the plan ${plan.path}, and named none at its review`;
  if (plan.path === null) return `the TaskGraph no longer names the plan ${sealed.path} its review read`;
  return sealed.path === plan.path
    ? `the plan ${plan.path} was edited since its review`
    : `the TaskGraph now names the plan ${plan.path}, and its review read ${sealed.path}`;
}

/** What an operator does about a run whose first install `change` refuses. */
export const planChangeRemedy = (change: PlanChange): string => change.kind === "not-sealed"
  ? "this run is blocked: abandon the run and start again"
  : "this run is blocked: restore the plan as it was, or abandon the run and start again";

/** What the seal reads of a Task: its active and refuted Findings. */
export type SealedFindings = Readonly<{
  findings?: readonly Finding[];
  refuted_findings?: readonly RefutedFinding[];
}>;

/** The distinct active and refuted Finding IDs, sorted. */
function findingTerm(task: SealedFindings): readonly string[] {
  const ids = [
    ...(task.findings ?? []).map(({ id }) => id),
    ...(task.refuted_findings ?? []).map(({ finding }) => finding.id),
  ];
  return [...new Set<string>(ids)].sort();
}

/** The acceptance's sealed Subject Digest: `subjectDigest` bound to the Findings `task` holds. */
export function acceptedSubjectDigest(subjectDigest: SubjectDigest, task: SealedFindings): SealedSubjectDigest {
  return sha256Hex(JSON.stringify({ subject: subjectDigest, findings: findingTerm(task) })) as SealedSubjectDigest;
}

/**
 * The seal of the acceptance that closes `run`: its Subject Digest bound to
 * the Findings `task` holds, and its sealed plan as recorded. A run that
 * recorded none leaves an acceptance without one.
 */
export function acceptedReviewSeal(run: ReviewSeal<SubjectDigest>, task: SealedFindings): ReviewSeal<SealedSubjectDigest> {
  if (run.subject_digest === undefined) return {};
  const subject_digest = acceptedSubjectDigest(run.subject_digest, task);
  return run.sealed_plan === undefined ? { subject_digest } : { subject_digest, sealed_plan: run.sealed_plan };
}
