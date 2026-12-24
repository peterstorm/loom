/**
 * The shell of the collection question (ADR-0175): it makes one isolated copy
 * of the repository, writes `UNLOADABLE_TEST` at each file a run names, runs
 * the frozen `affectedRunner` over them, and hands each run to the pure
 * `observeCollection`. The real repository is only read.
 *
 * Shared by both harnesses. Every fault is an undetermined observation: a
 * copy, a runner or a report that fails says nothing about the plan.
 */

import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  controlFiles,
  observeCollection,
  readCollectionRun,
  UNLOADABLE_TEST,
  type CollectingRunner,
  type CollectionObservation,
  type CollectionRun,
} from "../core/test-collection";
import { nonEmpty, type NonEmpty } from "../core/orchestration-contract/identity";
import { isTestFileBySuffixes } from "../core/test-file-classification";
import type { AffectedRunner } from "../core/verification-manifest";
import { describeCause } from "../utils/describe-cause";
import { listRepositoryFiles } from "../utils/repository-files";
import { parseCanonicalRepositoryRoot, type CanonicalRepositoryRoot } from "../utils/workspace-digest";
import { runProjectCommandAt } from "./completion-check-runner";
import { matrixTestRunOf, runnerCommandWithin } from "./mutation-run-steps";
import { withIsolatedWorktree } from "./owner-mutation-workspace";

/** The most time the runs of one question may take together. A stop hook allows 300 s for everything it does. */
export const COLLECTION_BUDGET_MS = 120_000;

/** Port: ask the collecting runner which of `files` (repository-relative) it collects. */
export type ProbeCollection = (
  root: string,
  collecting: CollectingRunner,
  files: readonly string[],
) => Promise<CollectionObservation>;

/** Whether the runner's directory holds `file`: a runner is never handed a file outside it. */
const isWithin = (cwd: string, file: string): boolean => cwd === "." || file.startsWith(`${cwd}/`);

function writeUnloadable(copy: string, files: readonly string[]): void {
  for (const file of files) {
    const target = join(copy, file);
    // A link would be written through, to whatever it names.
    rmSync(target, { force: true });
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, UNLOADABLE_TEST);
  }
}

async function runUnloadable(copy: CanonicalRepositoryRoot, runner: AffectedRunner, files: NonEmpty<string>, timeoutMs: number): Promise<CollectionRun> {
  if (timeoutMs <= 0) return { kind: "unread", reason: "the runner did not finish in time" };
  const command = runnerCommandWithin(runner, files, Math.min(timeoutMs, runner.timeoutMs));
  if (!command.ok) return { kind: "unread", reason: `the runner's command cannot be formed: ${command.error}` };
  writeUnloadable(copy, files);
  const report = join(copy, runner.report.path);
  rmSync(report, { force: true });
  mkdirSync(dirname(report), { recursive: true });
  const started = Date.now();
  const execution = await runProjectCommandAt(command.value, copy);
  return readCollectionRun(matrixTestRunOf(execution, Date.now() - started, copy), files);
}

/** The production probe. Never throws. */
export const probeCollection: ProbeCollection = async (root, { runner, testFiles }, declared) => {
  // Tasks of different Waves may declare one file, and a report path that matches two asked files is attributed to neither.
  const files = [...new Set(declared)];
  const undetermined = (reason: string): CollectionObservation => ({ kind: "undetermined", asked: files, reason });
  // A file outside the runner's directory is uncollected by the runner's own command, without asking.
  const askable = nonEmpty(files.filter((file) => isWithin(runner.cwd, file)));
  const outside = files.filter((file) => !isWithin(runner.cwd, file));
  if (askable === null) return { kind: "observed", asked: files, uncollected: outside };
  try {
    const repositoryRoot = parseCanonicalRepositoryRoot(root);
    if (!repositoryRoot.ok) return undetermined(`the repository root ${root} is not canonical`);
    const listing = listRepositoryFiles(root);
    if (!listing.ok) return undetermined(listing.error);
    const controls = controlFiles(
      listing.files.filter((file) => isWithin(runner.cwd, file) && isTestFileBySuffixes(file, testFiles.suffixes)),
      askable,
    );
    const deadline = Date.now() + COLLECTION_BUDGET_MS;
    const observed = await withIsolatedWorktree({ repositoryRoot: repositoryRoot.value, runnerCwd: runner.cwd }, (copy) =>
      observeCollection(askable, controls, (named) => runUnloadable(copy, runner, named, deadline - Date.now())));
    if (!observed.ok) return undetermined(`${observed.error.kind}: ${observed.error.detail}`);
    return observed.value.kind === "undetermined"
      ? undetermined(observed.value.reason)
      : { kind: "observed", asked: files, uncollected: [...observed.value.uncollected, ...outside] };
  } catch (cause) {
    return undetermined(describeCause(cause));
  }
};
