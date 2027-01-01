/**
 * Decompose admission's decision: given a parsed decomposition and what the
 * shell observed of the run (the plan's binding verdict and obligations, and
 * the repository), every defect that keeps it from being installed, or none
 * (ADR-0129, loom#328, loom#300, loom#346, loom#365, loom#375).
 *
 * The shell (`handlers/helpers/decompose-admission.ts`) parses the reply once,
 * observes the plan and hands both here; this module reads nothing. The
 * verdict is a `RepositoryQuestion` the shell then answers from one
 * observation: the pinning, Removal and Reshape rules each hold what they need
 * of the repository with how they judge it, asked together (loom#349).
 *
 * Pure module: no I/O, no clock, no randomness.
 */

import { lateContractProblems, renderLateContractProblem, type PlanContract } from "./acceptance-contract";
import type { DecomposeInput, DecomposeTask } from "./decompose-payload";
import { unreadImportNotices } from "./file-reference";
import { nonEmpty, type NonEmpty } from "./orchestration-contract/identity";
import { planObligationProblems, renderPlanObligationProblem, type IssuedPlanObligations } from "./plan-obligations";
import {
  declaredNonTestPaths,
  pinningQuestion,
  pinningTestProblems,
  renderPinningProblem,
  type PinningTaskView,
} from "./pinning-tests";
import {
  fileRemovals,
  readScopeWith,
  removalProblems,
  removalQuestion,
  removalReadScope,
  renderRemovalProblem,
  unreadRemovalImports,
  type RemovalTaskView,
} from "./removals";
import { askedTogether, type RepositoryQuestion } from "./repository-view";
import type { TestFileRule } from "./test-file-classification";
import { renderReshapeProblem, reshapeProblems, type ReshapeTaskView } from "./type-reshapes";

/** What the shell observed of the plan, and froze, for one parsed decomposition. */
export type AdmissionEvidence = Readonly<{
  /** The plan's executable-model binding errors against this roster; empty when they hold. */
  bindingErrors: readonly string[];
  /** The Acceptance Contracts the plan declares. */
  contracts: readonly PlanContract[];
  /** The decisions and pipeline nodes the plan issues. */
  issued: IssuedPlanObligations;
  /** The frozen manifest's rule for what a test file is. */
  testFiles: TestFileRule;
}>;

/** An admitted decomposition's `notices` say what the operator must still see to. */
export type DecompositionVerdict =
  | Readonly<{ ok: true; notices: readonly string[] }>
  | Readonly<{ ok: false; defects: NonEmpty<string> }>;

const pinningView = (task: DecomposeTask): PinningTaskView =>
  ({ id: task.id, wave: task.wave, fileList: task.file_list, waivers: task.pinning_waivers });

/** A Task's Removals: the names it removes, then the files it deletes. No Task of a decomposition has run, so each is pending. */
const removalView = (task: DecomposeTask): RemovalTaskView => ({
  id: task.id,
  wave: task.wave,
  progress: "pending",
  dependsOn: task.depends_on,
  fileList: task.file_list,
  removals: [...task.removed_symbols, ...fileRemovals(task.deleted_files)],
});

/** A Task's Reshapes, with what may answer them. */
const reshapeView = (task: DecomposeTask): ReshapeTaskView =>
  ({ id: task.id, wave: task.wave, fileList: task.file_list, deletedFiles: task.deleted_files, reshapes: task.reshaped_types });

/**
 * The verdict on a parsed decomposition, as the question it is to the
 * repository: every defect against its evidence, the binding errors, then the
 * Late Contracts and their reasons, then the unanswered, doubled or unissued
 * plan obligations, then the pinning problems, then the Removal problems, then
 * the Reshape problems. Each check reads its own declarations, so no defect is
 * named twice.
 */
export function decideDecomposition(
  { tasks, late_contracts }: DecomposeInput,
  { bindingErrors, contracts, issued, testFiles }: AdmissionEvidence,
): RepositoryQuestion<DecompositionVerdict> {
  const pinned = tasks.map(pinningView);
  const removing = tasks.map(removalView);
  const reshaping = tasks.map(reshapeView);
  const changeScope = readScopeWith(removalReadScope(removing), reshaping.flatMap(({ reshapes }) => reshapes.map(({ path }) => path)));
  const asked = askedTogether(
    pinningQuestion(declaredNonTestPaths(pinned, testFiles), testFiles),
    removalQuestion(changeScope),
  );
  return {
    need: asked.need,
    answer: (view) => {
      const [pins, sources] = asked.answer(view);
      const defects = nonEmpty([
        ...bindingErrors.map((error) => `Executable-model binding: ${error}`),
        ...lateContractProblems(contracts, tasks, late_contracts).map(renderLateContractProblem),
        ...planObligationProblems(
          issued,
          tasks.map((task) => ({ id: task.id, agent: task.agent, dependsOn: task.depends_on, answers: task.plan_obligations })),
        ).map(renderPlanObligationProblem),
        ...pinningTestProblems(pinned, pins).map(renderPinningProblem),
        ...removalProblems(removing, sources).map(renderRemovalProblem),
        ...reshapeProblems(reshaping, sources).map(renderReshapeProblem),
      ]);
      return defects === null
        ? { ok: true, notices: unreadImportNotices([...pins.unread, ...unreadRemovalImports(removing, sources)]) }
        : { ok: false, defects };
    },
  };
}
