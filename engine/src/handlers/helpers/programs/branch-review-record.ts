/** The ledger records a completed program leaves (loom#425): what a review read, and the Fix Round a disposition closed. */
import { existsSync } from 'node:fs';
import { dirname } from 'node:path';
import { latestEarlierFixRound, type BranchRecord, type BranchReviewRecord, type FixRoundRecord } from '../../../core/branch-review';
import type { AnsweredCritical } from '../../../core/fix-review';
import { parseGitSha } from '../../../core/git-sha';
import { projectStandaloneLineageSource } from '../../../core/standalone-review';
import type { DeclaredStandaloneDispositionStart } from '../../../core/standalone-disposition-machine';
import { PLAN_DESIGN_REVIEW_KIND } from '../../../core/standalone-review-kinds';
import { repositoryLedger } from '../../../orchestration/branch-review-ledger';
import type { RunDirHandle } from '../../../orchestration/run-directory-handle';
import { describeCause } from '../../../utils/describe-cause';
import { spawnGit, type GitSpawn } from '../../../utils/git-execution-policy';
import { observeGitRepositoryRootFrom } from '../../../config';
import { branchPoint, commitsSince } from './changed-paths';
import { holdsReviewedHead } from './fix-round-evidence';
import { failed, type FacadeAction, type ProgramParse } from './program-result';
import { parseRegisteredFacadeProgram, type RegisteredFacadeProgram, type RegisteredStandaloneProgram } from './registration';
import { readAuthenticatedStandaloneRun, type AuthenticatedStandaloneRun } from './standalone-source';

function answersOf({ input }: RegisteredStandaloneProgram): readonly string[] {
  if ('schemaVersion' in input) return [input.successor.source.resultDigest];
  return 'since' in input ? input.since.map(({ resultDigest }) => resultDigest) : [];
}

/** A completed review: the record it leaves, and its surviving criticals in full. */
export type ReadReview = Readonly<{ record: BranchReviewRecord; criticals: readonly AnsweredCritical[] }>;

/** What an authenticated completed review read and found. One that did not record the bytes it read vouches for nothing. */
export function readReviewOf({ done, lineage, registration }: AuthenticatedStandaloneRun): ProgramParse<ReadReview> {
  const { headRevision: recorded } = done.authority.changedPaths;
  const headRevision = parseGitSha(recorded);
  if (headRevision === null) return failed(`the review's head ${recorded} is not a commit name`);
  const projected = projectStandaloneLineageSource(lineage, { kind: 'historical-decision-unavailable' });
  if (!projected.ok) return failed(projected.error.message);
  const criticals = projected.value.inventory.filter(({ finding, state }) => finding.severity === 'critical' && state === 'active')
    .map(({ finding }): AnsweredCritical => ({ id: finding.id, runId: lineage.publication.runId, file: finding.file, line: finding.line, claim: finding.claim }));
  const reviewed: { path: string; sha256: string | null }[] = [];
  for (const row of lineage.snapshot) {
    if (row.kind === 'historical-unknown') return failed(`the review did not record the bytes it read of ${row.path}`);
    reviewed.push({ path: row.path, sha256: row.kind === 'present' ? row.digest : null });
  }
  const record: BranchReviewRecord = Object.freeze({
    schemaVersion: 1, kind: 'branch-review', publication: lineage.publication,
    reviewKind: registration.input.kind,
    headRevision,
    survivingCriticals: criticals.map(({ file }) => ({ file })),
    answers: answersOf(registration),
    reviewed,
  });
  return { ok: true, value: Object.freeze({ record, criticals }) };
}

export async function readReview(runDirectory: string): Promise<ProgramParse<ReadReview>> {
  const read = await readAuthenticatedStandaloneRun(dirname(runDirectory), runDirectory);
  return read.ok ? readReviewOf(read.value) : read;
}

/**
 * Keep the ledger record of a program this drive completed. A completed review
 * or disposition stands without its record, so a record that cannot be kept is
 * returned as the reason, never as a failed drive: resuming the Run keeps it
 * again. A repository that does not hold the reviewed head is another one, and
 * keeps nothing. A plan design review reads a plan, not a branch, and leaves none.
 */
export async function keepCompletion(handle: RunDirHandle, action: FacadeAction, cwd: string): Promise<string | null> {
  if (action.kind !== 'done') return null;
  try {
    const registered = await handle.readProgramRegistration();
    if (!registered.ok) return registered.error.message;
    const parsed = parseRegisteredFacadeProgram(registered.value);
    if (parsed.kind === 'invalid') return parsed.message;
    if (parsed.kind === 'unclaimed') return null;
    const record = await completionRecord(handle, parsed.program, action);
    if (record === null) return null;
    if (!record.ok) return record.message;
    const ledger = repositoryLedger(cwd);
    if (!ledger.ok) return ledger.error;
    const { publication: { runId }, headRevision } = record.value;
    const held = holdsReviewedHead({ git: spawnGit, root: cwd }, { runId, headRevision });
    if (!held.ok) return held.message;
    const kept = ledger.value.keep(record.value);
    return kept.ok ? null : kept.error;
  } catch (cause) {
    return describeCause(cause);
  }
}

async function completionRecord(handle: RunDirHandle, program: RegisteredFacadeProgram, action: Extract<FacadeAction, { kind: 'done' }>,
): Promise<ProgramParse<BranchRecord> | null> {
  if (program.kind === 'standalone-review' && program.input.kind !== PLAN_DESIGN_REVIEW_KIND) {
    const read = await readReview(handle.runDirectory);
    return read.ok ? { ok: true, value: read.value.record } : read;
  }
  if (program.kind !== 'standalone-disposition' || !('kind' in action.outcome) || action.outcome.kind !== 'standalone-disposition-published') return null;
  const source = await readReview(program.input.source.locator);
  if (!source.ok) return source;
  const { reviewKind, headRevision } = source.value.record;
  return reviewKind === PLAN_DESIGN_REVIEW_KIND ? null : { ok: true, value: Object.freeze({
    schemaVersion: 1, kind: 'fix-round', publication: action.outcome.publication, headRevision }) };
}

/**
 * Why a disposition may not call its Fix Round the first (loom#425), or null
 * when it may: an earlier round's disposition is on record for a commit of
 * this branch before the reviewed head, and its Run Directory still exists to
 * be named. A repository that does not hold the reviewed head cannot say.
 */
export async function earlierRoundRefusal(declared: DeclaredStandaloneDispositionStart, cwd: string): Promise<string | null> {
  if (declared.record.round.kind !== 'first' || declared.record.revision.kind !== 'initial') return null;
  const ledger = repositoryLedger(cwd);
  if (!ledger.ok) {
    // A first round may be declared outside any repository. Only a proven absence says so, never a Git fault.
    const repository = observeGitRepositoryRootFrom(cwd);
    return repository.ok && repository.value === null ? null : ledger.error;
  }
  const records = ledger.value.read();
  if (!records.ok) return records.error;
  const source = await readReview(declared.source.locator);
  // The publication itself refuses a source it cannot read, in its own words.
  if (!source.ok || source.value.record.reviewKind === PLAN_DESIGN_REVIEW_KIND) return null;
  const { publication: { runId }, headRevision } = source.value.record;
  const held = holdsReviewedHead({ git: spawnGit, root: cwd }, { runId, headRevision });
  if (!held.ok) return held.message;
  const rounds = records.value.map(({ record }) => record).filter((record): record is FixRoundRecord => record.kind === 'fix-round' && existsSync(record.publication.locator));
  if (rounds.length === 0) return null;
  const spawn: GitSpawn = (args, options) => spawnGit(args, { cwd, ...options });
  try {
    const commits = commitsSince(branchPoint(headRevision, spawn), headRevision, spawn);
    const earlier = latestEarlierFixRound(rounds, headRevision, commits);
    return earlier === null ? null
      : `this is not the branch's first Fix Round: ${earlier.publication.runId} already closed one over a review of ${earlier.headRevision}. `
        + `Declare round {"kind":"later","previous":${JSON.stringify(earlier.publication)}}, or that disposition's latest revision.`;
  } catch (cause) {
    return `the branch's earlier Fix Rounds cannot be placed: ${describeCause(cause)}`;
  }
}
