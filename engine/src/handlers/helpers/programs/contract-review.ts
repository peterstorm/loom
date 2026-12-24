/** The contract review's shell (loom#250, ADR-0170): what its start needs before a Run Directory is claimed, and the reviews status finds owed. */
import { match } from 'ts-pattern';
import { observeResolvedTaskGraphProjectBoundary, taskGraphPath } from '../../../config';
import {
  CONTRACT_REVIEW_LENS_SECTION, contractReviewHeads, contractUnderReview, owedContractReview, renderContractReviewLens, renderContractReviewRefusal,
  writtenContracts, type OwedContractReview, type ReviewPlacement, type WrittenContract,
} from '../../../core/contract-review';
import type { GitSha } from '../../../core/git-sha';
import { success, type DomainResult } from '../../../core/orchestration-contract/identity';
import { repositoryLedger } from '../../../orchestration/branch-review-ledger';
import { StateManager } from '../../../state-manager';
import type { TaskGraph } from '../../../types';
import { describeCause } from '../../../utils/describe-cause';
import { spawnGit, type GitSpawn } from '../../../utils/git-execution-policy';
import { gitCleanNegative } from '../../../utils/git-spawn-outcome';
import { descends, type RoundGit } from './fix-round-evidence';
import { failed, type ProgramParse } from './program-result';
import type { ContractReviewStartInput } from './registration';
import type { ReviewLens } from './standalone-requests';

export type PreparedContractReview = Readonly<{ input: ContractReviewStartInput; lens: ReviewLens }>;

/** Prepare a review of the written contract the TaskGraph declares over `input.files`, or say why there is none to review. */
export function prepareContractReviewStart(input: ContractReviewStartInput): ProgramParse<PreparedContractReview> {
  try {
    const statePath = taskGraphPath();
    const state = StateManager.fromPath(statePath);
    if (state === null) return failed(`a contract review reads its contract from the TaskGraph, and there is none at ${statePath}`);
    const contract = contractUnderReview(state.load(), input.files);
    return contract.ok
      ? { ok: true, value: Object.freeze({ input, lens: Object.freeze({ label: CONTRACT_REVIEW_LENS_SECTION, text: renderContractReviewLens(contract.value) }) }) }
      : failed(renderContractReviewRefusal(contract.error));
  } catch (cause) {
    return failed(describeCause(cause));
  }
}

/** Where the review that read `head` stands to the contract Task's population. A head the repository no longer holds follows nothing in it. */
const placeReview = (port: RoundGit, { population }: WrittenContract) => (head: GitSha): ReviewPlacement =>
  match(population)
    .returnType<ReviewPlacement>()
    .with({ kind: 'not-recorded' }, () => ({ kind: 'since-population' }))
    .with({ kind: 'malformed' }, ({ recorded }) => ({ kind: 'unknown', reason: `the contract Task's start_sha is not a commit name: ${JSON.stringify(recorded)}` }))
    .with({ kind: 'recorded' }, ({ commit }) => {
      if (gitCleanNegative(port.git(['cat-file', '-e', head], { cwd: port.root, maxBuffer: 64 * 1024 }))) return { kind: 'not-since-population' };
      const follows = descends(port, commit, head);
      if (!follows.ok) return { kind: 'unknown', reason: follows.message };
      return { kind: follows.value ? 'since-population' : 'not-since-population' };
    })
    .exhaustive();

/** Where every recorded review of `contract`'s files stands, or why the records of the TaskGraph's repository cannot be read. */
function observePlacements(statePath: string, contract: WrittenContract, git: GitSpawn): DomainResult<readonly ReviewPlacement[], string> {
  const boundary = observeResolvedTaskGraphProjectBoundary(statePath, git);
  if (!boundary.ok) return boundary;
  const { root } = boundary.value;
  const ledger = repositoryLedger(root);
  const records = ledger.ok ? ledger.value.read() : ledger;
  return records.ok ? success(contractReviewHeads(records.value, contract.files).map(placeReview({ git, root }, contract))) : records;
}

/** The contract reviews this orchestration still owes. Nothing is asked of Git or the ledger while no contract is written. */
export const observeOwedContractReviews = (graph: TaskGraph, statePath: string, git: GitSpawn = spawnGit): readonly OwedContractReview[] =>
  writtenContracts(graph).flatMap((contract) => owedContractReview(contract, observePlacements(statePath, contract, git)) ?? []);
