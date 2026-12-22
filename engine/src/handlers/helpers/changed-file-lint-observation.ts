/**
 * The shell of the Changed-File Lint (ADR-0164): full-tier lint over the files
 * one Task changed, by the Wave Gate's own scope rule and linter
 * (`lint-wave-gate.ts`), so a Task cannot settle on a file its gate would
 * refuse, and is never held for one its gate would not read.
 */

import { relative } from "node:path";
import { attributedChangedArtifacts } from "../../core/artifact-baseline";
import { changedFileLintOf, describeLintFailure, lintFindingOf, type ChangedFileLint } from "../../core/changed-file-lint";
import { failure, success, type DomainResult } from "../../core/orchestration-contract/identity";
import type { Task } from "../../types";
import { describeCause } from "../../utils/describe-cause";
import type { ResolvedBaseDirectory } from "../../utils/no-follow-fs";
import { lintFullTier, resolveLintTargets, waveLintPaths } from "./lint-wave-gate";

/**
 * Lint repository paths, each finding naming its path as the repository does.
 * An error is a file no rule could judge; it also names what the judged files
 * hold, which the agent can fix meanwhile.
 */
export function lintRepositoryFiles(root: ResolvedBaseDirectory, paths: readonly string[]): DomainResult<ChangedFileLint, string> {
  try {
    const { results, skew } = lintFullTier(root, resolveLintTargets(root, paths));
    const unjudged = results.flatMap(({ file, result }) => result.kind === "error" ? [`${relative(root, file)}: ${result.message}`] : []);
    const lint = changedFileLintOf(results.flatMap(({ file, result }) =>
      result.kind === "violations" ? result.violations.map((violation) => lintFindingOf({ ...violation, path: relative(root, file) })) : []), skew);
    if (unjudged.length === 0) return success(lint);
    return failure([...unjudged, ...(lint.kind === "failing" ? [`the files it could judge have ${describeLintFailure(lint)}`] : [])].join("; "));
  } catch (error) {
    return failure(describeCause(error));
  }
}

/**
 * The one lint scope of a Task, whoever asks: the declared artifacts its
 * writes fall in, less each one its own baselines prove restored. A write
 * below a declared directory lints the whole directory, as it does at the
 * Wave Gate; a write outside the declared scope is refused elsewhere.
 */
export type ObserveChangedFileLint = (
  root: ResolvedBaseDirectory,
  task: Task,
  writes: readonly string[],
) => DomainResult<ChangedFileLint, string>;

export const observeChangedFileLint: ObserveChangedFileLint = (root, task, writes) => {
  try {
    const changed = attributedChangedArtifacts(task.file_list ?? [], writes);
    return lintRepositoryFiles(root, waveLintPaths(root, [{ ...task, files_modified: [...changed] }]).linted);
  } catch (error) {
    return failure(describeCause(error));
  }
};
