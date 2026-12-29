/** The contract review's shell (loom#250, ADR-0170, ADR-0222): what its start needs before a Run Directory is claimed, and the reviews found owed. */
import { readFileSync } from 'node:fs';
import { match } from 'ts-pattern';
import { taskGraphPath } from '../../../config';
import type { Recorded } from '../../../core/branch-review';
import { NO_LIFECYCLES, readLifecycles, type LifecycleReading } from '../../../core/contract-lifecycles';
import {
  CONTRACT_REVIEW_LENS_SECTION, contractReviewHeads, contractUnderReview, renderContractReviewLens, renderContractReviewRefusal,
  writtenContracts, type ReviewPlacement, type WrittenContract,
} from '../../../core/contract-review';
import { recordedPlanPath } from '../../../core/decompose-capture';
import { artifactDigestOfBytes } from '../../../core/digest';
import type { GitSha } from '../../../core/git-sha';
import { success, type ArtifactDigest, type DomainResult } from '../../../core/orchestration-contract/identity';
import { comparedAtDigest, owedRevisionReview, owedWrittenReview, revisedTypes, type OwedContractReview } from '../../../core/owed-contract-review';
import { repositoryLedger } from '../../../orchestration/branch-review-ledger';
import { locateInProject, observeGraphProject, type GraphProjectObservation } from '../../../orchestration/graph-project';
import { StateManager } from '../../../state-manager';
import type { TaskGraph } from '../../../types';
import { describeCause } from '../../../utils/describe-cause';
import { spawnGit, type GitSpawn } from '../../../utils/git-execution-policy';
import { gitCleanNegative } from '../../../utils/git-spawn-outcome';
import { descends, type RoundGit } from './fix-round-evidence';
import { failed, type ProgramParse } from './program-result';
import type { ContractReviewStartInput } from './registration';
import type { ReviewLens } from './standalone-requests';

/** The lens of a contract review, naming by its digest the plan whose lifecycles it puts to the reviewers, if it puts any. */
export type ContractReviewLens = ReviewLens & Readonly<{ lifecyclePlan?: ArtifactDigest }>;

/** What a contract review starts from; `unread` is why its lens could not read the plan's lifecycles, or null. */
export type PreparedContractReview = Readonly<{ input: ContractReviewStartInput; lens: ContractReviewLens; unread: string | null }>;

/** Prepare a review of the unfrozen contract the TaskGraph declares over `input.files`, or say why there is none to review. */
export function prepareContractReviewStart(input: ContractReviewStartInput): ProgramParse<PreparedContractReview> {
  try {
    const statePath = taskGraphPath();
    const state = StateManager.fromPath(statePath);
    if (state === null) return failed(`a contract review reads its contract from the TaskGraph, and there is none at ${statePath}`);
    const graph = state.load();
    const contract = contractUnderReview(graph, input.files);
    if (!contract.ok) return failed(renderContractReviewRefusal(contract.error));
    // A contract without a types file holds no lifecycle's states, so its lens shows none.
    const lifecycles = contract.value.types.kind === 'file' ? observeLifecycles(graph, observeGraphProject(statePath)) : NO_LIFECYCLES;
    const lens: ContractReviewLens = Object.freeze({
      label: CONTRACT_REVIEW_LENS_SECTION,
      text: renderContractReviewLens(contract.value, lifecycles),
      ...(lifecycles.kind === 'declared' ? { lifecyclePlan: lifecycles.plan.sha256 } : {}),
    });
    return { ok: true, value: Object.freeze({ input, lens, unread: lifecycles.kind === 'unread' ? lifecycles.reason : null }) };
  } catch (cause) {
    return failed(describeCause(cause));
  }
}

/** The lifecycles of the plan the run records, read as its file stands now. */
function observeLifecycles(graph: TaskGraph, project: GraphProjectObservation): LifecycleReading {
  const path = recordedPlanPath(graph);
  if (path === null) return NO_LIFECYCLES;
  if (!project.ok) return { kind: 'unread', reason: project.error };
  try {
    const bytes = readFileSync(locateInProject(project.value, path));
    return readLifecycles({ path, sha256: artifactDigestOfBytes(bytes), text: bytes.toString('utf8') }, graph.plan_design_review);
  } catch (cause) {
    return { kind: 'unread', reason: `${path}: ${describeCause(cause)}` };
  }
}

/** Every record of the ledger of the repository at `root`. */
type ReadLedger = Readonly<{ root: string; records: readonly Recorded[] }>;

function readLedger(root: string): DomainResult<ReadLedger, string> {
  const ledger = repositoryLedger(root);
  const records = ledger.ok ? ledger.value.read() : ledger;
  return records.ok ? success({ root, records: records.value }) : records;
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

/**
 * The contract reviews this run owes: before a first freeze (ADR-0170), and
 * after a Contract Revision of the types (ADR-0222). Both are judged over one
 * read of the project and its ledger. Nothing is asked of Git, the plan or the
 * ledger while no contract is written and no types file revised.
 */
export function observeOwedContractReviews(graph: TaskGraph, statePath: string, git: GitSpawn = spawnGit): readonly OwedContractReview[] {
  const [written, revised] = [writtenContracts(graph), revisedTypes(graph)];
  if (written.length === 0 && revised.length === 0) return [];
  const project = observeGraphProject(statePath, git);
  const ledger = project.ok ? readLedger(project.value.root) : project;
  const judged = <T>(judge: (ledger: ReadLedger) => T): DomainResult<T, string> => ledger.ok ? success(judge(ledger.value)) : ledger;
  const lifecycles = revised.length === 0 ? NO_LIFECYCLES : observeLifecycles(graph, project);
  return [
    ...written.flatMap((contract) => owedWrittenReview(contract, judged(({ root, records }) =>
      contractReviewHeads(records, contract.files).map(placeReview({ git, root }, contract)))) ?? []),
    ...revised.flatMap((contract) => owedRevisionReview(contract, lifecycles, judged(({ records }) => comparedAtDigest(records, contract))) ?? []),
  ];
}
