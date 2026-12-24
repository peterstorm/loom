/** The contract review's shell (loom#250, ADR-0170): the lens its start needs, and the reviews status finds owed. */
import { taskGraphPath } from '../../../config';
import {
  CONTRACT_REVIEW_LENS_SECTION, contractReviewHeads, contractUnderReview, renderContractReviewLens, renderContractReviewRefusal,
  writtenContracts, type OwedContractReview, type WrittenContract,
} from '../../../core/contract-review';
import type { GitSha } from '../../../core/git-sha';
import { repositoryLedger } from '../../../orchestration/branch-review-ledger';
import { StateManager } from '../../../state-manager';
import type { TaskGraph } from '../../../types';
import { spawnGit } from '../../../utils/git-execution-policy';
import { gitExitedWith } from '../../../utils/git-spawn-outcome';
import { failed, type ProgramParse } from './program-result';
import type { ReviewLens } from './standalone-requests';

/** The lens of a contract review of `files`, from the contract the TaskGraph declares over them. */
export function contractReviewLens(files: readonly string[]): ProgramParse<ReviewLens> {
  const statePath = taskGraphPath();
  const state = StateManager.fromPath(statePath);
  if (state === null) return failed(`a contract review reads its contract from the TaskGraph, and there is none at ${statePath}`);
  const contract = contractUnderReview(state.load().acceptance_contracts ?? [], files);
  return contract.ok
    ? { ok: true, value: Object.freeze({ label: CONTRACT_REVIEW_LENS_SECTION, text: renderContractReviewLens(contract.value) }) }
    : failed(renderContractReviewRefusal(contract.error));
}

/** Whether Git proves that `head` is `populatedAt` or comes after it. A head it does not hold proves nothing. */
const readSincePopulation = (root: string, { populatedAt }: WrittenContract) => (head: GitSha): boolean =>
  populatedAt === null || gitExitedWith(spawnGit(['merge-base', '--is-ancestor', populatedAt, head], { cwd: root, maxBuffer: 64 * 1024 }), [0]);

/** The contract reviews this orchestration still owes, for the repository at `root`. */
export function observeOwedContractReviews(graph: TaskGraph, root: string): readonly OwedContractReview[] {
  const written = writtenContracts(graph);
  if (written.length === 0) return [];
  const ledger = repositoryLedger(root);
  const records = ledger.ok ? ledger.value.read() : ledger;
  if (!records.ok) return written.map((contract) => ({ contract, standing: { kind: 'unknown', reason: records.error } }));
  return written
    .filter((contract) => !contractReviewHeads(records.value, contract.files).some(readSincePopulation(root, contract)))
    .map((contract) => ({ contract, standing: { kind: 'unreviewed' } }));
}
