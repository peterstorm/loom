/**
 * Decompose admission's decision: given a parsed decomposition and what the
 * shell observed of the run (the plan's binding verdict and obligations, and
 * the repository), every defect that keeps it from being installed, or none
 * (ADR-0129, loom#328, loom#300, loom#346, loom#365, loom#375).
 *
 * The shell (`handlers/helpers/decompose-admission.ts`) parses the reply once,
 * observes the plan and, once, what `admissionNeed` names of the repository,
 * and hands both here; this module reads nothing. The pinning, Removal and
 * Reshape rules each select what they judge from that one view (loom#349).
 *
 * Pure module: no I/O, no clock, no randomness.
 */

import type { DecomposeInput, DecomposeTask } from "./decompose-payload";
import { nonEmpty, type NonEmpty } from "./orchestration-contract/identity";
import { planObligationProblems, renderPlanObligationProblem, type IssuedPlanObligations } from "./plan-obligations";
import {
  declaredNonTestPaths,
  observePins,
  pinningNeed,
  pinningTestProblems,
  renderPinningProblem,
  type PinningTaskView,
} from "./pinning-tests";
import {
  fileRemovals,
  readScopeWith,
  removalNeed,
  removalProblems,
  removalReadScope,
  renderRemovalProblem,
  type RemovalReadScope,
  type RemovalSources,
  type RemovalTaskView,
} from "./removals";
import { unitedNeed, type RepositoryNeed, type RepositoryView } from "./repository-view";
import { renderReshapeProblem, reshapeProblems, type ReshapeTaskView } from "./type-reshapes";

/** What the shell observed for one parsed decomposition. */
export type AdmissionEvidence = Readonly<{
  /** The plan's executable-model binding errors against this roster; empty when they hold. */
  bindingErrors: readonly string[];
  /** The decisions and pipeline nodes the plan issues. */
  issued: IssuedPlanObligations;
  /** The frozen manifest's suffixes, which say what a test file is. */
  testFileSuffixes: readonly string[];
  /** The repository, observed once for `admissionNeed`. */
  repository: RepositoryView;
}>;

export type DecompositionVerdict =
  | Readonly<{ ok: true }>
  | Readonly<{ ok: false; defects: NonEmpty<string> }>;

const pinningView = (task: DecomposeTask): PinningTaskView =>
  ({ id: task.id, wave: task.wave, fileList: task.file_list, waivers: task.pinning_waivers });

/** The declared non-test files whose pinning tests are looked for. */
const pinningTargets = (decompose: DecomposeInput, testFileSuffixes: readonly string[]): readonly string[] =>
  declaredNonTestPaths(decompose.tasks.map(pinningView), testFileSuffixes);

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

/** The repository files the roster's Removals and Reshapes are judged over. */
const changeScope = (decompose: DecomposeInput): RemovalReadScope =>
  readScopeWith(removalReadScope(decompose.tasks.map(removalView)), decompose.tasks.flatMap((task) => task.reshaped_types.map(({ path }) => path)));

/** What the shell observes of the repository, once, for every rule that judges the roster by it. */
export const admissionNeed = (decompose: DecomposeInput, testFileSuffixes: readonly string[]): RepositoryNeed =>
  unitedNeed([pinningNeed(pinningTargets(decompose, testFileSuffixes), testFileSuffixes), removalNeed(changeScope(decompose))]);

/**
 * Every defect of a parsed decomposition against its evidence: the binding
 * errors, then the unanswered, doubled or unissued plan obligations, then the
 * pinning problems, then the Removal problems, then the Reshape problems.
 * Each check reads its own declarations, so no defect is named twice.
 */
export function decideDecomposition(decompose: DecomposeInput, evidence: AdmissionEvidence): DecompositionVerdict {
  const { repository, testFileSuffixes } = evidence;
  const pins = observePins(repository, pinningTargets(decompose, testFileSuffixes), testFileSuffixes);
  const sources: RemovalSources = { scope: changeScope(decompose), texts: repository.texts };
  const defects = nonEmpty([
    ...evidence.bindingErrors.map((error) => `Executable-model binding: ${error}`),
    ...planObligationProblems(
      evidence.issued,
      decompose.tasks.map((task) => ({ id: task.id, agent: task.agent, dependsOn: task.depends_on, answers: task.plan_obligations })),
    ).map(renderPlanObligationProblem),
    ...pinningTestProblems(decompose.tasks.map(pinningView), pins).map(renderPinningProblem),
    ...removalProblems(decompose.tasks.map(removalView), sources).map(renderRemovalProblem),
    ...reshapeProblems(decompose.tasks.map(reshapeView), sources).map(renderReshapeProblem),
  ]);
  return defects === null ? { ok: true } : { ok: false, defects };
}
