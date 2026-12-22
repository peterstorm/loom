/** The ledger records a completed program leaves (loom#425): what a review read, and the Fix Round a disposition closed. */
import { existsSync } from 'node:fs';
import { dirname } from 'node:path';
import { earlierFixRounds, type BranchRecord, type BranchReviewRecord, type FixRoundRecord } from '../../../core/branch-review';
import { parseGitSha } from '../../../core/git-sha';
import { projectStandaloneLineageSource } from '../../../core/standalone-review';
import type { DeclaredStandaloneDispositionStart } from '../../../core/standalone-disposition-machine';
import { PLAN_DESIGN_REVIEW_KIND } from '../../../core/standalone-review-kinds';
import { repositoryLedger } from '../../../orchestration/branch-review-ledger';
import type { RunDirHandle } from '../../../orchestration/run-directory-handle';
import { describeCause } from '../../../utils/describe-cause';
import { spawnGit, type GitSpawn } from '../../../utils/git-execution-policy';
import { branchPoint, commitsSince } from './changed-paths';
import { failed, type FacadeAction, type ProgramParse } from './program-result';
import type { RegisteredFacadeProgram, RegisteredStandaloneProgram } from './registration';
import { readAuthenticatedStandaloneRun, type AuthenticatedStandaloneRun } from './standalone-source';

function answersOf({ input }: RegisteredStandaloneProgram): readonly string[] {
  if ('schemaVersion' in input) return [input.successor.source.resultDigest];
  return 'since' in input ? input.since.map(({ resultDigest }) => resultDigest) : [];
}

/** What an authenticated completed review read and found. */
export function branchReviewRecordOf({ done, lineage, registration }: AuthenticatedStandaloneRun): ProgramParse<BranchReviewRecord> {
  const { headRevision: recorded } = done.authority.changedPaths;
  const headRevision = parseGitSha(recorded);
  if (headRevision === null) return failed(`the review's head ${recorded} is not a commit name`);
  const projected = projectStandaloneLineageSource(lineage, { kind: 'historical-decision-unavailable' });
  if (!projected.ok) return failed(projected.error.message);
  return { ok: true, value: Object.freeze({
    schemaVersion: 1, kind: 'branch-review', publication: lineage.publication,
    reviewKind: registration.input.kind,
    headRevision,
    survivingCriticals: projected.value.counts.survivingCritical,
    answers: answersOf(registration),
    // A path whose bytes an old review did not record was read by nobody we can name.
    reviewed: lineage.snapshot.flatMap((row) => row.kind === 'historical-unknown' ? []
      : [{ path: row.path, sha256: row.kind === 'present' ? row.digest : null }]),
  }) };
}

export async function readBranchReviewRecord(runDirectory: string): Promise<ProgramParse<BranchReviewRecord>> {
  const read = await readAuthenticatedStandaloneRun(dirname(runDirectory), runDirectory);
  return read.ok ? branchReviewRecordOf(read.value) : read;
}

/**
 * Keep the ledger record of a program this drive completed. A completed review
 * or disposition stands without its record, so a record that cannot be kept is
 * returned as the reason, never as a failed drive: resuming the Run keeps it
 * again. A plan design review reads a plan, not a branch, and leaves none.
 */
export async function keepCompletion(handle: RunDirHandle, program: RegisteredFacadeProgram, action: FacadeAction, cwd: string): Promise<string | null> {
  if (action.kind !== 'done') return null;
  const record = await completionRecord(handle, program, action);
  if (record === null) return null;
  if (!record.ok) return record.message;
  const ledger = repositoryLedger(cwd);
  const kept = ledger.ok ? ledger.value.keep(record.value) : ledger;
  return kept.ok ? null : kept.error;
}

async function completionRecord(handle: RunDirHandle, program: RegisteredFacadeProgram, action: Extract<FacadeAction, { kind: 'done' }>,
): Promise<ProgramParse<BranchRecord> | null> {
  if (program.kind === 'standalone-review' && program.input.kind !== PLAN_DESIGN_REVIEW_KIND) return readBranchReviewRecord(handle.runDirectory);
  if (program.kind !== 'standalone-disposition' || !('kind' in action.outcome) || action.outcome.kind !== 'standalone-disposition-published') return null;
  const source = await readBranchReviewRecord(program.input.source.locator);
  if (!source.ok) return source;
  return source.value.reviewKind === PLAN_DESIGN_REVIEW_KIND ? null : { ok: true, value: Object.freeze({
    schemaVersion: 1, kind: 'fix-round', publication: action.outcome.publication, headRevision: source.value.headRevision }) };
}

/**
 * Why a disposition may not call its Fix Round the first (loom#425), or null
 * when it may: an earlier round's disposition is on record for a commit of
 * this branch before the reviewed head, and its Run Directory still exists to
 * be named.
 */
export async function earlierRoundRefusal(declared: DeclaredStandaloneDispositionStart, cwd: string): Promise<string | null> {
  if (declared.record.round.kind !== 'first' || declared.record.revision.kind !== 'initial') return null;
  const ledger = repositoryLedger(cwd);
  // A first round asks the working directory nothing, so it may be declared outside any repository.
  if (!ledger.ok) return null;
  const records = ledger.value.read();
  if (!records.ok) return records.error;
  const rounds = records.value.filter((record): record is FixRoundRecord => record.kind === 'fix-round' && existsSync(record.publication.locator));
  if (rounds.length === 0) return null;
  const source = await readBranchReviewRecord(declared.source.locator);
  // The publication itself refuses a source it cannot read, in its own words.
  if (!source.ok || source.value.reviewKind === PLAN_DESIGN_REVIEW_KIND) return null;
  const { headRevision } = source.value;
  const spawn: GitSpawn = (args, options) => spawnGit(args, { cwd, ...options });
  try {
    const commits = commitsSince(branchPoint(headRevision, spawn), headRevision, spawn);
    const [earlier] = earlierFixRounds(rounds, headRevision, commits).slice(-1);
    return earlier === undefined ? null
      : `this is not the branch's first Fix Round: ${earlier.publication.runId} already closed one over a review of ${earlier.headRevision}. `
        + `Declare round {"kind":"later","previous":${JSON.stringify(earlier.publication)}}, or the disposition of whichever round came last.`;
  } catch (cause) {
    return `the branch's earlier Fix Rounds cannot be placed: ${describeCause(cause)}`;
  }
}
