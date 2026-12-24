/**
 * The skeleton core's read of a TaskGraph: a Task's production files (never
 * an entry that is not a repository path, ADR-0142),
 * which of them it holds bindings at (`skeletonHolderFiles`), and which
 * contracts are stubbed by the engine alone (`engineStubbedContracts`). Both
 * the outcome derivation (`outcomes.ts`, INV-4 owner) and the conformance
 * scope (`scope.ts`, INV-5 owner) depend on this module, never on each
 * other, so each invariant owner stays independent. The G2 fields
 * themselves (`export_bindings`, `skeletons`, `skeleton_outcomes`) are
 * declared on the canonical `TaskGraph` and `Task`. Pure.
 */

import { taskRolePolicy } from "../distill-task";
import { observableEntries } from "../file-list-entry";
import { samePlanPath } from "../plan-path-match";
import { frozenRedThenGreenEra } from "../proof-obligations";
import { ENGINE_DEFAULT_TEST_FILES, nonTestFiles } from "../test-file-classification";
import type { Task, TaskGraph } from "../../types";
import type { ExportBinding } from "./persisted";

/**
 * A Task's production files: its non-test file_list paths (`nonTestFiles`),
 * in file_list order, under the graph's frozen test-file classification (the
 * engine default for a graph frozen before the classification existed).
 *
 * A Test Support File (ADR-0152) is a production file: a fixture another Task
 * compiles against may hold export bindings, and a Skeleton for it.
 *
 * A glob a graph populated before ADR-0142 may hold (`unobservableGlobOf`) is
 * no production file: no skeleton is written, observed or judged at it.
 * `notPathEntries` names those entries for the readers that report them.
 */
export function productionFiles(graph: TaskGraph, task: Task): readonly string[] {
  const era = frozenRedThenGreenEra(graph.verification_manifest);
  const testFiles = era.kind === "owed-if-new-tests" ? era.testFiles : ENGINE_DEFAULT_TEST_FILES;
  return observableEntries(nonTestFiles(task.file_list ?? [], testFiles));
}

/**
 * The production files a Task holds export bindings at: the paths whose
 * bindings its registration resolves (stage two) and may write a Skeleton
 * for. A Distill Task holds none (ADR-0068 §9). It lists its siblings' files
 * to simplify them and implements nothing, so no Skeleton is written or
 * refreshed on its behalf, and a binding whose real holder is not being
 * registered cannot block its spawn. Its files still owe conformance
 * (`conformanceScope` reads `productionFiles`): a distill move may not break
 * a bound export.
 */
export function skeletonHolderFiles(graph: TaskGraph, task: Task): readonly string[] {
  return taskRolePolicy(task).holdsSkeletons ? productionFiles(graph, task) : Object.freeze([]);
}

/**
 * The contracts whose every bound file is a Skeleton the engine wrote, so that
 * missing behaviour is expected to show as a stub's marker, or as an assertion
 * over one. A file that was there before, one its Task stubs by hand, or one
 * found modified at a Contract Revision (`stale`), may fail in any way.
 */
export function engineStubbedContracts({ export_bindings = [], skeletons = [] }: Pick<TaskGraph, "export_bindings" | "skeletons">): ReadonlySet<string> {
  const written = (binding: ExportBinding): boolean =>
    skeletons.some(({ path, contract, stale }) => stale === null && samePlanPath(path, binding.path) && contract === binding.contract);
  const unwritten = new Set(export_bindings.filter((binding) => !written(binding)).map(({ contract }) => contract));
  return new Set(export_bindings.map(({ contract }) => contract).filter((contract) => !unwritten.has(contract)));
}
