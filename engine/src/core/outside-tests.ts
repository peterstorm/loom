/**
 * The failing test files a Task may not change (ADR-0178). Such a failure
 * still counts against the Task, for its change may have broken the test. The
 * other case is a test that must admit the change, and that one the Task
 * cannot repair: its stop and its settlement name the file and say how it gets
 * changed. Nothing here moves a verdict.
 *
 * Pure.
 */

import type { Task } from "../types";
import { isDistillTask } from "./distill-task";
import { within } from "./owner-verification/repo-path";
import { normalizePlanPath } from "./plan-path-match";
import { regressionScope } from "./regression-attribution";
import { attributeReportedFile, reportedFileCandidates, repositoryRelative } from "./report-file-attribution";
import type { FrozenVerificationManifest } from "./verification-manifest";

/** One failing test file outside a Task's file list, as the report names it, and the unfinished Tasks of the Wave that list it. */
export type OutsideTest = Readonly<{ reported: string; unfinishedOwners: readonly string[] }>;

/**
 * The files of `reported` that lie outside `task`'s file list, each once. A
 * file that could be a listed one, or that is not known to lie in the
 * repository, is left out. A Task without a list has no outside, and a Distill
 * Task's list is the engine's to derive, so neither has any.
 */
export function outsideTests(
  tasks: readonly Task[],
  task: Task,
  reported: readonly string[],
  repositoryRoot: string,
): readonly OutsideTest[] {
  const listed = task.file_list ?? [];
  if (listed.length === 0 || isDistillTask(task)) return [];
  const scope = regressionScope(tasks, task, repositoryRoot);
  const owners: ReadonlyMap<string, readonly string[]> = scope.kind === "attributed" ? scope.owners : new Map();
  return [...new Set(reported)]
    .filter((file) => reportedFileCandidates(listed, file, repositoryRoot)?.length === 0)
    .map((file) => {
      const owned = attributeReportedFile([...owners.keys()], file, repositoryRoot);
      return Object.freeze({ reported: file, unfinishedOwners: (owned === null ? undefined : owners.get(owned)) ?? [] });
    });
}

/** The directories the project's checks and runners launch in, from which a report may name its files. */
export function runnerDirectories(manifest: FrozenVerificationManifest | undefined): readonly string[] {
  if (manifest === undefined) return [];
  const runners = [manifest.acceptanceRunner, manifest.affectedRunner, ...(manifest.toolchainRunners ?? []).map(({ runner }) => runner)];
  return [...manifest.projectChecks, ...runners].flatMap((launched) => (launched === undefined ? [] : [launched.cwd]));
}

/**
 * The repository path of a reported test file: the one path that `exists`,
 * read from the root or from one of `directories`. Null when none or several
 * do, as for a JVM class, since a command must not name a guessed file.
 */
export function reportedRepositoryPath(
  reported: string,
  directories: readonly string[],
  repositoryRoot: string,
  exists: (path: string) => boolean,
): string | null {
  const written = normalizePlanPath(reported);
  const relative = repositoryRelative(written, repositoryRoot);
  if (relative === null) return null;
  // An absolute path says where the file is; only a relative one depends on where the runner launched.
  const bases = relative === written ? ["", ...directories] : [""];
  const present = [...new Set(bases.map((directory) => within(directory, relative)))]
    .filter((path) => path !== null)
    .filter(exists);
  return present.length === 1 ? present[0] : null;
}
