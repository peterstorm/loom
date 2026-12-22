/**
 * The Fix Review's preflight (loom#425): read the completed reviews its input
 * names, derive what changed after the head they read, and check that a review
 * of only that change can vouch for the files it reads. It runs before a Run
 * Directory is claimed.
 */
import { dirname } from 'node:path';
import { canonicalStructuralEquals, nonEmpty, nonEmptyOf, type NonEmpty } from '../../../core/orchestration-contract/identity';
import { isBranchReview, isOfThisChange, readBy } from '../../../core/branch-review';
import { FIX_REVIEW_LENS_SECTION, fixReviewScope, renderFixReviewLens, unreadFoundations } from '../../../core/fix-review';
import { changedPathUnion } from '../../../core/scope-classification';
import type { StandalonePublicationReference } from '../../../core/standalone-lineage-contract';
import type { BranchReviewLedger } from '../../../orchestration/branch-review-ledger';
import { describeCause } from '../../../utils/describe-cause';
import { spawnGit, type GitSpawn } from '../../../utils/git-execution-policy';
import { resolveCanonicalGitRepositoryRoot } from '../../../utils/workspace-digest';
import { observeBranch } from './branch-review-judgment';
import { readReviewOf, type ReadReview } from './branch-review-record';
import { branchPoint, bytesAt, deriveChangedPathsAfter, type DerivedChangedPaths } from './changed-paths';
import { failed, type ProgramParse } from './program-result';
import type { FixReviewStartInput } from './registration';
import type { ReviewLens } from './standalone-requests';
import { readAuthenticatedStandaloneRun } from './standalone-source';

/** `scope` is the change and the files its answered criticals are in. */
export type PreparedFixReview = Readonly<{
  input: FixReviewStartInput;
  changed: DerivedChangedPaths;
  scope: NonEmpty<string>;
  lens: ReviewLens;
}>;

async function readAnsweredReview(reference: StandalonePublicationReference): Promise<ProgramParse<ReadReview>> {
  const read = await readAuthenticatedStandaloneRun(dirname(reference.locator), reference.locator);
  if (!read.ok) return failed(`the review ${reference.runId} cannot be read: ${read.message}`);
  return canonicalStructuralEquals(read.value.lineage.publication, reference)
    ? readReviewOf(read.value)
    : failed(`the review ${reference.runId} published another result than the one since names`);
}

/** Read the reviews in the order they are named, and check that they all read one head. */
async function readAnsweredReviews([head, ...tail]: NonEmpty<StandalonePublicationReference>): Promise<ProgramParse<NonEmpty<ReadReview>>> {
  const first = await readAnsweredReview(head);
  if (!first.ok) return first;
  const { headRevision, publication } = first.value.record;
  const rest: ReadReview[] = [];
  for (const reference of tail) {
    const review = await readAnsweredReview(reference);
    if (!review.ok) return review;
    const { record } = review.value;
    if (record.headRevision !== headRevision) {
      return failed(`a Fix Review answers reviews of one head, but ${publication.runId} read ${headRevision} and `
        + `${record.publication.runId} read ${record.headRevision}`);
    }
    rest.push(review.value);
  }
  return { ok: true, value: nonEmptyOf(first.value, ...rest) };
}

/** Prepare a Fix Review of what changed since the reviews `input` names in the repository at `cwd`, or say why one cannot vouch for the change. */
export async function prepareFixReviewStart(input: FixReviewStartInput, ledger: BranchReviewLedger, cwd: string): Promise<ProgramParse<PreparedFixReview>> {
  try {
    const root = resolveCanonicalGitRepositoryRoot(cwd);
    if (!root.ok) return failed(`no Git repository was found from ${cwd}: ${JSON.stringify(root.error)}`);
    const spawn: GitSpawn = (args, options) => spawnGit(args, { cwd: root.value, ...options });
    const answered = await readAnsweredReviews(input.since);
    if (!answered.ok) return answered;
    const reviewedHead = answered.value[0].record.headRevision;
    const changed = deriveChangedPathsAfter(reviewedHead, spawn);
    const paths = nonEmpty(changedPathUnion(changed.authority));
    if (paths === null) return failed(`nothing to review changed since ${reviewedHead}, the head the answered reviews read`);
    const branch = observeBranch(root.value);
    if (!branch.ok) return failed(branch.error);
    const ofThisChange = isOfThisChange(branch.value.changed);
    const stranger = answered.value.find(({ record }) => {
      // Its place in the ledger's order plays no part in whether it is of this change.
      const placed = branch.value.place({ record, sequence: 0 });
      return placed === null || !ofThisChange(placed);
    });
    if (stranger !== undefined) {
      return failed(`${stranger.record.publication.runId} read ${reviewedHead}, which holds none of this branch's commits, and the branch now holds `
        + 'nothing as that review read it, so it may be a review of other work; run a full review of the branch');
    }
    const kept = ledger.read();
    if (!kept.ok) return failed(kept.error);
    const criticals = answered.value.flatMap((review) => review.criticals);
    const scope = fixReviewScope(paths, criticals);
    const records = kept.value.filter(isBranchReview).map(({ record }) => record);
    const wasRead = readBy([...answered.value.map(({ record }) => record), ...records]);
    const left = branchPoint(reviewedHead, spawn);
    const unread = unreadFoundations(
      paths.map((path) => ({ path, atReviewedHead: bytesAt(reviewedHead, path, spawn), atBranchPoint: bytesAt(left, path, spawn) })), wasRead);
    if (unread !== null) {
      return failed(`a Fix Review reads only what changed since ${reviewedHead}, but the branch had already changed `
        + `${unread.join(', ')} by then, and no recorded review read that; run a full review of the branch`);
    }
    const lens = { label: FIX_REVIEW_LENS_SECTION, text: renderFixReviewLens(criticals) };
    return { ok: true, value: Object.freeze({ input, changed, scope, lens }) };
  } catch (cause) {
    return failed(describeCause(cause));
  }
}
