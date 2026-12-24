/**
 * The shell of the collection question (ADR-0175): it makes one isolated copy
 * of the repository, writes `UNLOADABLE_TEST` at each file a run names, runs
 * the frozen `affectedRunner` over them, and hands each run to the pure
 * `observeCollection`. The real repository is only read.
 *
 * Shared by both harnesses. Every fault is an undetermined observation: a
 * copy, a runner or a report that fails says nothing about the plan.
 */

import { lstatSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { beneathCwd } from "../core/affected-stop-check-types";
import {
  controlFiles,
  NOTHING_ASKED,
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

/** Refuse a file beneath a linked directory: writing it would leave the copy for wherever the link leads. */
function assertNoLinkedParent(copy: string, file: string): void {
  for (let parent = dirname(file); parent !== "."; parent = dirname(parent)) {
    if (lstatSync(join(copy, parent), { throwIfNoEntry: false })?.isSymbolicLink() === true) {
      throw new Error(`${parent}, above ${file}, is a symbolic link`);
    }
  }
}

function writeUnloadable(copy: string, files: readonly string[]): void {
  for (const file of files) {
    assertNoLinkedParent(copy, file);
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

/** The probe whose runs of one question take at most `budgetMs` together. Never throws. */
export const createProbeCollection = (budgetMs: number): ProbeCollection => async (root, { runner, testFiles }, declared) => {
  // Tasks of different Waves may declare one file, and a report path that matches two asked files is attributed to neither.
  const files = [...new Set(declared)];
  // The runner is never handed a file outside its directory, so it collects none of them, whatever it says of the others.
  const outside = files.filter((file) => !beneathCwd(runner.cwd, file));
  const withOutside = (seen: CollectionObservation): CollectionObservation => ({ ...seen, asked: files, uncollected: [...seen.uncollected, ...outside] });
  const undetermined = (reason: string): CollectionObservation => withOutside({ kind: "undetermined", asked: files, uncollected: [], reason });
  const askable = nonEmpty(files.filter((file) => beneathCwd(runner.cwd, file)));
  if (askable === null) return withOutside(NOTHING_ASKED);
  try {
    const repositoryRoot = parseCanonicalRepositoryRoot(root);
    if (!repositoryRoot.ok) return undetermined(`the repository root ${root} is not canonical`);
    const listing = listRepositoryFiles(root);
    if (!listing.ok) return undetermined(listing.error);
    const controls = controlFiles(
      listing.files.filter((file) => beneathCwd(runner.cwd, file) && isTestFileBySuffixes(file, testFiles.suffixes)),
      askable,
    );
    const deadline = Date.now() + budgetMs;
    const observed = await withIsolatedWorktree({ repositoryRoot: repositoryRoot.value, runnerCwd: runner.cwd }, (copy) =>
      observeCollection(askable, controls, (named) => runUnloadable(copy, runner, named, deadline - Date.now())));
    return observed.ok ? withOutside(observed.value) : undetermined(`${observed.error.kind}: ${observed.error.detail}`);
  } catch (cause) {
    return undetermined(describeCause(cause));
  }
};

/** The production probe. */
export const probeCollection: ProbeCollection = createProbeCollection(COLLECTION_BUDGET_MS);
