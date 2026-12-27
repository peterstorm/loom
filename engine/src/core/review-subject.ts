/**
 * The seal of a Wave review (ADR-0091): its Subject Digest and plan digest, as
 * a Review Run records them and an acceptance keeps them.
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
 * The digest of the plan's bytes is kept beside the Subject Digest, not hashed
 * into it, so a carry can say that the plan changed, and can tell a review
 * sealed to its plan from one recorded before the plan was sealed.
 *
 * The two subject digests are distinct brands, each minted only here and read
 * back from the State File only through its parser, so a raw digest can never
 * stand in for a sealed one.
 *
 * A leaf: the finalisation write (`findings.ts`), the State File boundary and
 * the carry rule (`wave-review-carry.ts`) all go through it, so they cannot
 * disagree.
 *
 * Pure: no I/O, no clock, no randomness.
 */
import { isSha256Hex, sha256Hex } from "./digest";
import type { Finding, RefutedFinding, ReviewSeal, SealedSubjectDigest, SubjectDigest } from "./findings-shape";
import { parseArtifactDigest, type ArtifactDigest, type DomainResult } from "./orchestration-contract/identity";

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
 * `current` record may hold one, and a plan digest only beside a Subject
 * Digest. `parseDigest` reads the record's own kind of Subject Digest.
 */
export function parseReviewSeal<D>(
  raw: Readonly<Record<string, unknown>>,
  current: boolean,
  parseDigest: (raw: unknown) => D | null,
): DomainResult<ReviewSeal<D>, string> {
  const planStored = Object.hasOwn(raw, "plan_digest");
  if (!planStored && !Object.hasOwn(raw, "subject_digest")) return { ok: true, value: {} };
  const subject = current ? parseDigest(raw.subject_digest) : null;
  if (subject === null) return { ok: false, error: "subject_digest must be a lowercase SHA-256 digest" };
  if (!planStored) return { ok: true, value: { subject_digest: subject } };
  if (raw.plan_digest === null) return { ok: true, value: { subject_digest: subject, plan_digest: null } };
  const plan = parseArtifactDigest(raw.plan_digest);
  return plan.ok
    ? { ok: true, value: { subject_digest: subject, plan_digest: plan.value } }
    : { ok: false, error: "plan_digest must be a lowercase SHA-256 digest, or null for a Wave with no plan," };
}

/** What a record says of the plan its reviewers were pointed at. */
export type PlanSeal =
  /** Nothing: it was recorded before the plan was sealed. Never read this as "unchanged". */
  | Readonly<{ kind: "not-sealed" }>
  | Readonly<{ kind: "no-plan" }>
  | Readonly<{ kind: "sealed"; contentDigest: ArtifactDigest }>;

/** The plan seal of a Review Run or an acceptance: the one reader of `plan_digest`. */
export function planSealOf(record: ReviewSeal<unknown>): PlanSeal {
  if (record.plan_digest === undefined) return Object.freeze({ kind: "not-sealed" });
  return Object.freeze(record.plan_digest === null
    ? { kind: "no-plan" }
    : { kind: "sealed", contentDigest: record.plan_digest });
}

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
 * the Findings `task` holds, and its plan digest as recorded. A run that
 * recorded none leaves an acceptance without one.
 */
export function acceptedReviewSeal(run: ReviewSeal<SubjectDigest>, task: SealedFindings): ReviewSeal<SealedSubjectDigest> {
  if (run.subject_digest === undefined) return {};
  const subject_digest = acceptedSubjectDigest(run.subject_digest, task);
  return run.plan_digest === undefined ? { subject_digest } : { subject_digest, plan_digest: run.plan_digest };
}
