/**
 * The shell of the collection question (ADR-0175): it makes one isolated copy
 * of the repository, writes `UNLOADABLE_TEST` at each file a run names, runs
 * over them the frozen runner that owns them, and hands each run to the pure
 * `observeCollection`. The real repository is only read.
 *
 * It lists the repository itself instead of taking decompose admission's one
 * observation (loom#349). It runs a command, so it is asked only once that
 * observation admitted the roster, and its listing only picks the control
 * files of the copy it then makes. It reads no text, and a control that is
 * stale by then can at most leave the answer undetermined.
 *
 * Shared by both harnesses. Every fault is an undetermined observation: a
 * copy, a runner or a report that fails says nothing about the plan.
 */

import { beneathCwd } from "../core/affected-stop-check-types";
import {
  controlFiles,
  joinObservations,
  NOTHING_ASKED,
  observeCollection,
  readCollectionRun,
  UNLOADABLE_TEST,
  type CollectingRunner,
  type CollectionObservation,
  type CollectionRun,
  type OwnerObservation,
} from "../core/test-collection";
import { nonEmpty, type NonEmpty } from "../core/orchestration-contract/identity";
import { isTestFile, testFileRuleOf } from "../core/test-file-classification";
import { ownedBy, toolchainRuns, type ToolchainRun } from "../core/toolchains";
import type { AffectedRunner } from "../core/verification-manifest";
import { describeCause } from "../utils/describe-cause";
import { listRepositoryFiles } from "../utils/repository-files";
import { parseCanonicalRepositoryRoot, type CanonicalRepositoryRoot } from "../utils/workspace-digest";
import { runProjectCommandAt } from "./completion-check-runner";
import { replaceInCopy } from "./isolated-copy-files";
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

async function runUnloadable(copy: CanonicalRepositoryRoot, runner: AffectedRunner, files: NonEmpty<string>, timeoutMs: number): Promise<CollectionRun> {
  if (timeoutMs <= 0) return { kind: "unread", reason: "the runner did not finish in time" };
  const command = runnerCommandWithin(runner, files, Math.min(timeoutMs, runner.timeoutMs));
  if (!command.ok) return { kind: "unread", reason: `the runner's command cannot be formed: ${command.error}` };
  for (const file of files) replaceInCopy(copy, file, UNLOADABLE_TEST);
  const started = Date.now();
  const execution = await runProjectCommandAt(command.value, copy);
  return readCollectionRun(matrixTestRunOf(execution, Date.now() - started, copy), files);
}

/** Ask one runner about the `files` it owns, with controls from its toolchain's own tests. Never throws. */
async function askRunner(
  root: string,
  { owner, runner, files }: ToolchainRun,
  { runners, testFiles }: CollectingRunner,
  deadline: number,
): Promise<CollectionObservation> {
  // The runner is never handed a file outside its directory, so it collects none of them, whatever it says of the others.
  const outside = files.filter((file) => !beneathCwd(runner.cwd, file));
  const withOutside = (seen: CollectionObservation): CollectionObservation => ({ ...seen, asked: files, uncollected: [...seen.uncollected, ...outside] });
  const askable = nonEmpty(files.filter((file) => beneathCwd(runner.cwd, file)));
  if (askable === null) return withOutside(NOTHING_ASKED);
  const undetermined = (reason: string): CollectionObservation =>
    withOutside({ kind: "undetermined", asked: askable, uncollected: [], untold: askable, reason });
  try {
    const repositoryRoot = parseCanonicalRepositoryRoot(root);
    if (!repositoryRoot.ok) return undetermined(`the repository root ${root} is not canonical`);
    const listing = listRepositoryFiles(root);
    if (!listing.ok) return undetermined(listing.error);
    const rule = testFileRuleOf(testFiles);
    const ownTests = ownedBy(runners, owner, listing.files).filter((file) => beneathCwd(runner.cwd, file) && isTestFile(file, rule));
    const controls = controlFiles(ownTests, askable);
    const observed = await withIsolatedWorktree({ repositoryRoot: repositoryRoot.value, runnerCwd: runner.cwd }, (copy) =>
      observeCollection(askable, controls, (named) => runUnloadable(copy, runner, named, deadline - Date.now())));
    return observed.ok ? withOutside(observed.value) : undetermined(`${observed.error.kind}: ${observed.error.detail}`);
  } catch (cause) {
    return undetermined(describeCause(cause));
  }
}

/**
 * The probe whose runs of one question take at most `budgetMs` together.
 * Each file is asked of the runner that owns it (ADR-0207), one runner after
 * another. Never throws.
 */
export const createProbeCollection = (budgetMs: number): ProbeCollection => async (root, collecting, declared) => {
  // Tasks of different Waves may declare one file, and a report path that matches two asked files is attributed to neither.
  const files = nonEmpty([...new Set(declared)]);
  if (files === null) return NOTHING_ASKED;
  const deadline = Date.now() + budgetMs;
  const told: OwnerObservation[] = [];
  for (const run of toolchainRuns(collecting.runners, files)) {
    told.push({ owner: run.owner, observation: await askRunner(root, run, collecting, deadline) });
  }
  return joinObservations(files, told);
};

/** The production probe. */
export const probeCollection: ProbeCollection = createProbeCollection(COLLECTION_BUDGET_MS);
