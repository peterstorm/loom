/**
 * The Fix Review's preflight (loom#425): read the completed reviews its input
 * names, derive what changed after the head they read, and check that a review
 * of only that change can vouch for the files it reads. It runs before a Run
 * Directory is claimed.
 */
import { dirname } from 'node:path';
import { canonicalStructuralEquals, nonEmpty, type NonEmpty } from '../../../core/orchestration-contract/identity';
import { readBy, type BranchReviewRecord } from '../../../core/branch-review';
import { sha256Bytes } from '../../../core/digest';
import { FIX_REVIEW_LENS_SECTION, renderFixReviewLens, unreadFoundations, type AnsweredCritical, type FileBytes } from '../../../core/fix-review';
import { changedPathUnion } from '../../../core/scope-classification';
import { projectStandaloneLineageSource } from '../../../core/standalone-review';
import type { StandalonePublicationReference } from '../../../core/standalone-lineage-contract';
import type { BranchReviewLedger } from '../../../orchestration/branch-review-ledger';
import { describeCause } from '../../../utils/describe-cause';
import { branchReviewRecordOf } from './branch-review-record';
import { baselineBlob, branchPoint, deriveChangedPathsAfter, type DerivedChangedPaths } from './changed-paths';
import { failed, type ProgramParse } from './program-result';
import type { FixReviewStartInput } from './registration';
import type { ReviewLens } from './standalone-requests';
import { readAuthenticatedStandaloneRun } from './standalone-source';

export type PreparedFixReview = Readonly<{ input: FixReviewStartInput; changed: DerivedChangedPaths; lens: ReviewLens }>;

type AnsweredReview = Readonly<{ record: BranchReviewRecord; criticals: readonly AnsweredCritical[] }>;

async function readAnsweredReview(reference: StandalonePublicationReference): Promise<ProgramParse<AnsweredReview>> {
  const read = await readAuthenticatedStandaloneRun(dirname(reference.locator), reference.locator);
  if (!read.ok) return failed(`the review ${reference.runId} cannot be read: ${read.message}`);
  if (!canonicalStructuralEquals(read.value.lineage.publication, reference)) {
    return failed(`the review ${reference.runId} published another result than the one since names`);
  }
  const record = branchReviewRecordOf(read.value);
  if (!record.ok) return record;
  const projected = projectStandaloneLineageSource(read.value.lineage, { kind: 'historical-decision-unavailable' });
  if (!projected.ok) return failed(projected.error.message);
  const criticals = projected.value.inventory.filter(({ finding, state }) => finding.severity === 'critical' && state === 'active')
    .map(({ finding }): AnsweredCritical => ({ id: finding.id, runId: reference.runId, file: finding.file, line: finding.line, claim: finding.claim }));
  return { ok: true, value: Object.freeze({ record: record.value, criticals }) };
}

async function readAnsweredReviews(since: NonEmpty<StandalonePublicationReference>): Promise<ProgramParse<NonEmpty<AnsweredReview>>> {
  const reviews: AnsweredReview[] = [];
  for (const reference of since) {
    const review = await readAnsweredReview(reference);
    if (!review.ok) return review;
    reviews.push(review.value);
  }
  const read = nonEmpty(reviews);
  if (read === null) return failed('a Fix Review names at least one review');
  const [first] = read;
  const other = read.find(({ record }) => record.headRevision !== first.record.headRevision);
  return other === undefined
    ? { ok: true, value: read }
    : failed(`a Fix Review answers reviews of one head, but ${first.record.publication.runId} read ${first.record.headRevision} and `
      + `${other.record.publication.runId} read ${other.record.headRevision}`);
}

const bytesAt = (revision: string | null, path: string): FileBytes => {
  const blob = revision === null ? null : baselineBlob(revision, path);
  return blob === null ? null : sha256Bytes(blob);
};

/** Prepare a Fix Review of what changed since the reviews `input` names, or say why one cannot vouch for the change. */
export async function prepareFixReviewStart(input: FixReviewStartInput, ledger: BranchReviewLedger): Promise<ProgramParse<PreparedFixReview>> {
  try {
    const answered = await readAnsweredReviews(input.since);
    if (!answered.ok) return answered;
    const reviewedHead = answered.value[0].record.headRevision;
    const changed = deriveChangedPathsAfter(reviewedHead);
    const scope = changedPathUnion(changed.authority);
    if (scope.length === 0) return failed(`nothing to review changed since ${reviewedHead}, the head the answered reviews read`);
    const kept = ledger.read();
    if (!kept.ok) return failed(kept.error);
    const records = kept.value.filter((record): record is BranchReviewRecord => record.kind === 'branch-review');
    const wasRead = readBy([...answered.value.map(({ record }) => record), ...records]);
    const left = branchPoint(reviewedHead);
    const unread = unreadFoundations(
      scope.map((path) => ({ path, atReviewedHead: bytesAt(reviewedHead, path), atBranchPoint: bytesAt(left, path) })), wasRead);
    if (unread !== null) {
      return failed(`a Fix Review reads only what changed since ${reviewedHead}, but the branch had already changed `
        + `${unread.join(', ')} by then, and no recorded review read that; run a full review of the branch`);
    }
    const lens = { label: FIX_REVIEW_LENS_SECTION, text: renderFixReviewLens(answered.value.flatMap(({ criticals }) => criticals)) };
    return { ok: true, value: Object.freeze({ input, changed, lens }) };
  } catch (cause) {
    return failed(describeCause(cause));
  }
}
