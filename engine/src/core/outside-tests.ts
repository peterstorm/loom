/**
 * The failing test files a Task may not change (ADR-0178). Such a failure
 * still counts against the Task, for its change may have broken the test. The
 * other case is a test that must admit the change, and that one the Task
 * cannot repair: its stop and its settlement name the file and say how it gets
 * changed. Nothing here moves a verdict.
 *
 * A report names a file from the directory its runner launched in, so one file
 * has many names, some with a leading `../`. Whether it is outside, and whose
 * it is, is decided on the repository path a name means, never on the name.
 *
 * Pure: the caller supplies the presence of a path.
 */

import type { Task, TaskGraph } from "../types";
import { isDistillTask } from "./distill-task";
import { fileOwners } from "./file-repair";
import { nonEmpty, type NonEmpty } from "./orchestration-contract/identity";
import { within } from "./owner-verification/repo-path";
import { listsFile, normalizePlanPath } from "./plan-path-match";
import { settledItsImplementation } from "./regression-attribution";
import { reportedFileCandidates, repositoryRelative } from "./report-file-attribution";
import { parseReviewPath, type ReviewPath } from "./review-path";
import { launchedCommands, type FrozenVerificationManifest } from "./verification-manifest";

/**
 * One failing test file outside a Task's file list, with every name the report
 * gives it. `placed`: at its one repository path, and `unfinishedOwners` are
 * the unfinished Tasks of the Wave that list it. `unplaced`: the name fits no
 * present file, or several, and `unfinishedOwners` are the Tasks it could
 * belong to; no command may name it.
 */
export type OutsideTest =
  | Readonly<{ kind: "placed"; path: ReviewPath; names: NonEmpty<string>; unfinishedOwners: readonly string[] }>
  | Readonly<{ kind: "unplaced"; names: NonEmpty<string>; unfinishedOwners: readonly string[] }>;

/** The repository a report was made in: its root, the directories its runners may have launched in, and whether a path may exist there. */
export type ReportedRepository = Readonly<{
  repositoryRoot: string;
  directories: readonly string[];
  mayExist: (path: ReviewPath) => boolean;
}>;

/** The paths a reported name could mean: read from a directory, and as the end of a path some Task lists. */
type Readings = Readonly<{ fromDirectory: readonly ReviewPath[]; byName: readonly ReviewPath[] }>;

const canonical = (paths: readonly (string | null)[]): readonly ReviewPath[] =>
  [...new Set(paths)].flatMap((path) => {
    const parsed = parseReviewPath(path);
    return parsed.ok ? [parsed.value] : [];
  });

/** Every reading of `reported`, or null when it is not known to lie in the repository. Only a relative name depends on where the runner launched. */
function readingsOf(tasks: readonly Task[], reported: string, { repositoryRoot, directories }: ReportedRepository): Readings | null {
  const written = normalizePlanPath(reported);
  const relative = repositoryRelative(written, repositoryRoot);
  if (relative === null) return null;
  if (relative !== written) return { fromDirectory: canonical([within("", relative)]), byName: [] };
  // The runner may have launched somewhere the manifest does not name: past its leading `../`, the name still ends the path.
  const tail = relative.replace(/^(?:\.\.\/)+/u, "");
  return {
    fromDirectory: canonical(["", ...directories].map((directory) => within(directory, relative))),
    byName: canonical(tasks.flatMap(({ file_list }) => reportedFileCandidates(file_list ?? [], tail, repositoryRoot) ?? []).map(normalizePlanPath)),
  };
}

/** The one path the readings settle on, or null, and the paths it was chosen from: the present ones, from a directory before by name, else all of them. */
function placeOf({ fromDirectory, byName }: Readings, mayExist: ReportedRepository["mayExist"]): Readonly<{ path: ReviewPath | null; paths: readonly ReviewPath[] }> {
  const present = [fromDirectory, byName].map((paths) => paths.filter(mayExist)).find((paths) => paths.length > 0);
  return present === undefined
    ? { path: null, paths: [...fromDirectory, ...byName] }
    : { path: present.length === 1 ? present[0] : null, paths: present };
}

/**
 * The failing files of `reported` that lie outside `task`'s file list: each
 * placed file once, then each name that could not be placed. A name that could
 * mean a listed file, or that is not known to lie in the repository, is left
 * out. A Task without a list has no outside, and a Distill Task's list is the
 * engine's to derive, so neither has any.
 */
export function outsideTests(
  graph: Pick<TaskGraph, "tasks">,
  task: Task,
  reported: readonly string[],
  repository: ReportedRepository,
): readonly OutsideTest[] {
  const listed = task.file_list ?? [];
  if (listed.length === 0 || isDistillTask(task)) return [];
  // Never `task` itself: a name with a reading on its list is left out below.
  const unfinishedOwners = (paths: readonly ReviewPath[]): readonly string[] => [...new Set(paths
    .flatMap((path) => fileOwners(graph, path))
    .filter(({ wave, status }) => wave === task.wave && !settledItsImplementation(status))
    .map(({ id }) => id))];

  const outside = [...new Set(reported)].flatMap((name) => {
    const readings = readingsOf(graph.tasks, name, repository);
    if (readings === null || [...readings.fromDirectory, ...readings.byName].some((path) => listsFile(listed, path))) return [];
    return [{ name, ...placeOf(readings, repository.mayExist) }];
  });
  const placed = [...new Set(outside.map(({ path }) => path))].flatMap((path): readonly OutsideTest[] => {
    const names = nonEmpty(outside.filter((test) => test.path === path).map(({ name }) => name));
    return path === null || names === null ? [] : [{ kind: "placed", path, names, unfinishedOwners: unfinishedOwners([path]) }];
  });
  const unplaced = outside.flatMap(({ name, paths, path }): readonly OutsideTest[] =>
    path === null ? [{ kind: "unplaced", names: [name], unfinishedOwners: unfinishedOwners(paths) }] : []);
  return [...placed, ...unplaced];
}

/** The directories the project's checks and runners launch in, from which a report may name its files. */
export const runnerDirectories = (manifest: FrozenVerificationManifest | undefined): readonly string[] =>
  manifest === undefined ? [] : launchedCommands(manifest).map(({ cwd }) => cwd);
