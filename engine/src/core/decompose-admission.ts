/**
 * Decompose admission's decision: given a parsed decomposition and what the
 * shell observed of the run (the plan's binding verdict and obligations, the
 * repository's pinning tests, the files a declared Removal or Type Reshape can
 * break), every defect that keeps it from being installed, or none (ADR-0129,
 * loom#328, loom#300, loom#346, loom#365, loom#375).
 *
 * The shell (`handlers/helpers/decompose-admission.ts`) parses the reply once,
 * observes the plan and the repository for the Tasks that parsed, and hands
 * both here; this module reads nothing and decides everything else.
 *
 * Pure module: no I/O, no clock, no randomness.
 */

import type { DecomposeInput, DecomposeTask } from "./decompose-payload";
import { nonEmpty, type NonEmpty } from "./orchestration-contract/identity";
import { planObligationProblems, renderPlanObligationProblem, type IssuedPlanObligations } from "./plan-obligations";
import {
  declaredNonTestPaths,
  pinningTestProblems,
  renderPinningProblem,
  type PinningObservation,
  type PinningTaskView,
} from "./pinning-tests";
import {
  fileRemovals,
  readScopeWith,
  removalProblems,
  removalReadScope,
  renderRemovalProblem,
  type RemovalReadScope,
  type RemovalSources,
  type RemovalTaskView,
} from "./removals";
import { renderReshapeProblem, reshapeProblems, type ReshapeTaskView } from "./type-reshapes";

/** What the shell observed for one parsed decomposition. */
export type AdmissionEvidence = Readonly<{
  /** The plan's executable-model binding errors against this roster; empty when they hold. */
  bindingErrors: readonly string[];
  /** The decisions and pipeline nodes the plan issues. */
  issued: IssuedPlanObligations;
  /** The repository's pinning tests of each declared non-test file, and which declared files exist. */
  pinning: PinningObservation;
  /** Every repository file `removalScanScope` names, path → text. */
  removalSources: RemovalSources;
}>;

export type DecompositionVerdict =
  | Readonly<{ ok: true }>
  | Readonly<{ ok: false; defects: NonEmpty<string> }>;

const pinningView = (task: DecomposeTask): PinningTaskView =>
  ({ id: task.id, wave: task.wave, fileList: task.file_list, waivers: task.pinning_waivers });

/** The declared non-test files the shell scans the repository for. */
export const pinningScanTargets = (decompose: DecomposeInput, testFileSuffixes: readonly string[]): readonly string[] =>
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

/** A Task's Type Reshapes, with what may answer them. */
const reshapeView = (task: DecomposeTask): ReshapeTaskView =>
  ({ id: task.id, wave: task.wave, fileList: task.file_list, deletedFiles: task.deleted_files, reshapes: task.reshaped_types });

/** The repository files the shell reads for the roster's Removals and Type Reshapes. */
export const removalScanScope = (decompose: DecomposeInput): RemovalReadScope =>
  readScopeWith(removalReadScope(decompose.tasks.map(removalView)), decompose.tasks.flatMap((task) => task.reshaped_types.map(({ path }) => path)));

/**
 * Every defect of a parsed decomposition against its evidence: the binding
 * errors, then the unanswered, doubled or unissued plan obligations, then the
 * pinning problems, then the Removal problems, then the Type Reshape problems.
 * Each check reads its own declarations, so no defect is named twice.
 */
export function decideDecomposition(decompose: DecomposeInput, evidence: AdmissionEvidence): DecompositionVerdict {
  const defects = nonEmpty([
    ...evidence.bindingErrors.map((error) => `Executable-model binding: ${error}`),
    ...planObligationProblems(
      evidence.issued,
      decompose.tasks.map((task) => ({ id: task.id, agent: task.agent, dependsOn: task.depends_on, answers: task.plan_obligations })),
    ).map(renderPlanObligationProblem),
    ...pinningTestProblems(decompose.tasks.map(pinningView), evidence.pinning).map(renderPinningProblem),
    ...removalProblems(decompose.tasks.map(removalView), evidence.removalSources).map(renderRemovalProblem),
    ...reshapeProblems(decompose.tasks.map(reshapeView), evidence.removalSources).map(renderReshapeProblem),
  ]);
  return defects === null ? { ok: true } : { ok: false, defects };
}
