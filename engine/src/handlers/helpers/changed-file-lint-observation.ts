/**
 * The shell of the Changed-File Lint (ADR-0164): full-tier lint over the files
 * one Task changed, by the Wave Gate's own scope rule and linter
 * (`lint-wave-gate.ts`), so a Task cannot settle on a file its gate would
 * refuse, and is never held for one its gate would not read.
 */

import { join } from "node:path";
import { DEFAULT_RULES_DIR, projectRulesDir } from "../../config";
import { changedFileLintOf, type ChangedFileLint, type LintFinding } from "../../core/changed-file-lint";
import { failure, success, type DomainResult } from "../../core/orchestration-contract/identity";
import type { Violation } from "../../linter/index";
import type { Task } from "../../types";
import { describeCause } from "../../utils/describe-cause";
import type { ResolvedBaseDirectory } from "../../utils/no-follow-fs";
import { lintFiles, lintRuntimeSkewNote, resolveLintTargets, waveLintPaths } from "./lint-wave-gate";

const oneLine = (text: string): string => text.replace(/\s+/gu, " ").trim();

const findingOf = (path: string, { line, rule, text, fixHint }: Violation): LintFinding =>
  oneLine(`${path}:${line} [${rule}] ${text} — ${fixHint}`);

/** Lint repository paths, each finding naming its path as the repository does. An error is a file no rule could judge. */
export function lintRepositoryFiles(root: ResolvedBaseDirectory, paths: readonly string[]): DomainResult<ChangedFileLint, string> {
  try {
    const targets = resolveLintTargets(root, paths);
    const results = lintFiles(targets, DEFAULT_RULES_DIR, projectRulesDir(root));
    const pathOf = (file: string): string => file.startsWith(join(root, "/")) ? file.slice(join(root, "/").length) : file;
    const errors = results.flatMap(({ file, result }) => result.kind === "error" ? [`${pathOf(file)}: ${oneLine(result.message)}`] : []);
    if (errors.length > 0) return failure(errors.join("; "));
    const findings = results.flatMap(({ file, result }) =>
      result.kind === "violations" ? result.violations.map((violation) => findingOf(pathOf(file), violation)) : []);
    // Lint that ran another checkout's rules says so, or the agent cannot tell why a rule it reads does not match.
    const skew = findings.length === 0 ? null : lintRuntimeSkewNote(root);
    return success(changedFileLintOf(skew === null ? findings : [...findings, oneLine(skew)]));
  } catch (error) {
    return failure(describeCause(error));
  }
}

/** The files a settlement judges: every path the Task wrote, less each one its own baselines prove restored. */
export type ObserveChangedFileLint = (
  root: ResolvedBaseDirectory,
  task: Task,
  modifiedPaths: readonly string[],
) => DomainResult<ChangedFileLint, string>;

export const observeChangedFileLint: ObserveChangedFileLint = (root, task, modifiedPaths) => {
  try {
    return lintRepositoryFiles(root, waveLintPaths(root, [{ ...task, files_modified: [...modifiedPaths] }]).linted);
  } catch (error) {
    return failure(describeCause(error));
  }
};
