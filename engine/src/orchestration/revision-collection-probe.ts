/**
 * The shell of the revision's collection question (loom#376, ADR-0185): one
 * isolated copy of the repository, the frozen `acceptanceRunner` over the
 * contract's acceptance files, and the contract's stubs staged in that copy.
 * The real repository is only read, and nothing of the revision is recorded.
 *
 * Every fault of the copy, the runner or the stubs is `untold`: it says
 * nothing about what the operator wrote.
 */

import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type { AcceptanceContract } from "../core/acceptance-contract";
import { beneathCwd } from "../core/affected-stop-check-types";
import { outputEnds } from "../core/affected-stop-check";
import { nonEmpty, type DomainResult, type NonEmpty } from "../core/orchestration-contract";
import type { MatrixTestRun } from "../core/owner-verification/types";
import { samePlanPath } from "../core/plan-path-match";
import { frozenRedThenGreenEra } from "../core/proof-obligations";
import { observeRevisionCollection, readLoadRun, type RevisionCollection, type StubbedTries } from "../core/revision-collection";
import { renderSkeletonProblem } from "../core/skeleton/problems";
import type { GeneratedSkeleton } from "../core/skeleton/types";
import { controlFiles, readCollectionRun } from "../core/test-collection";
import { ENGINE_DEFAULT_TEST_FILES, isTestFileBySuffixes } from "../core/test-file-classification";
import { acceptanceRunnerCheck, type AcceptanceRunner } from "../core/verification-manifest";
import type { TaskGraph } from "../types";
import { describeCause } from "../utils/describe-cause";
import { listRepositoryFiles } from "../utils/repository-files";
import type { CanonicalRepositoryRoot } from "../utils/workspace-digest";
import { runProjectCommandAt } from "./completion-check-runner";
import { typedContract } from "./frozen-surface-observation";
import { removeFromCopy, replaceInCopy } from "./isolated-copy-files";
import { matrixTestRunOf } from "./mutation-run-steps";
import { withIsolatedWorktree } from "./owner-mutation-workspace";
import { canonicalContractSkeletons } from "./skeleton-refresh";

/** Port: whether the acceptance tests of the graph's contract `contractId`, as they are on disk now, load. */
export type ProbeRevision = (root: CanonicalRepositoryRoot, graph: TaskGraph, contractId: string) => Promise<RevisionCollection>;

type RunnerAnswer = Readonly<{ run: MatrixTestRun; ends: readonly string[] }>;

const untold = (reason: string): RevisionCollection => Object.freeze({ kind: "untold", reason });

/** One run of the acceptance runner over `files` in the copy. */
async function runIn(copy: CanonicalRepositoryRoot, runner: AcceptanceRunner, files: NonEmpty<string>): Promise<RunnerAnswer> {
  const command = acceptanceRunnerCheck(runner, files);
  if (!command.ok) return { run: { kind: "spawn-failed", message: command.error.errors.join("; ") }, ends: [] };
  // The report directory is usually ignored, so the copy lacks it, and not every reporter makes it.
  mkdirSync(dirname(join(copy, runner.report.path)), { recursive: true });
  const started = Date.now();
  const execution = await runProjectCommandAt(command.value, copy);
  const ends = execution.ok
    ? outputEnds({ stdout: execution.value.execution.diagnostics.stdoutTail, stderr: execution.value.execution.diagnostics.stderrTail })
    : [];
  return { run: matrixTestRunOf(execution, Date.now() - started, copy), ends };
}

/**
 * The stubs the revised types describe, at the files the engine wrote as
 * stubs of this contract and at those nobody has written yet. A file someone
 * else wrote was there when the tests first loaded, so it stays.
 */
function stubsOf(root: CanonicalRepositoryRoot, graph: TaskGraph, contract: AcceptanceContract): DomainResult<NonEmpty<GeneratedSkeleton>, string> {
  const typed = typedContract(contract);
  if (typed === null) return { ok: false, error: "the contract has no types file" };
  const bindings = (graph.export_bindings ?? []).filter((binding) => binding.contract === contract.id);
  const canonical = canonicalContractSkeletons(root, typed, bindings);
  if (!canonical.ok) return canonical;
  const { candidates, problems } = canonical.value;
  if (problems.length > 0) return { ok: false, error: problems.map(renderSkeletonProblem).join("; ") };
  const written = (graph.skeletons ?? []).filter((record) => record.contract === contract.id);
  const stubs = nonEmpty(candidates.map(({ skeleton }) => skeleton).filter(({ path }) =>
    written.some((record) => samePlanPath(record.path, path)) || !existsSync(join(root, path))));
  return stubs === null ? { ok: false, error: "the engine wrote no stub for it" } : { ok: true, value: stubs };
}

/** Why the runner reports nothing without the contract's tests, or null when it names another test. */
async function controlFailure(copy: CanonicalRepositoryRoot, runner: AcceptanceRunner, controls: readonly string[]): Promise<string | null> {
  const files = nonEmpty(controls);
  if (files === null) return "the repository holds no other test to show that the runner works";
  const seen = readCollectionRun((await runIn(copy, runner, files)).run, files);
  if (seen.kind === "unread") return seen.reason;
  return seen.named.length > 0 ? null : "the runner names no other test either";
}

function stubbedTries(
  copy: CanonicalRepositoryRoot,
  runner: AcceptanceRunner,
  files: NonEmpty<string>,
  controls: readonly string[],
  stubs: DomainResult<NonEmpty<GeneratedSkeleton>, string>,
): StubbedTries {
  if (!stubs.ok) return { kind: "unavailable", reason: stubs.error };
  return {
    kind: "staged",
    run: async () => {
      for (const { path, bytes } of stubs.value) replaceInCopy(copy, path, bytes);
      const { run, ends } = await runIn(copy, runner, files);
      return readLoadRun(run, files, ends);
    },
    control: () => {
      for (const file of files) removeFromCopy(copy, file);
      return controlFailure(copy, runner, controls);
    },
  };
}

/** The production probe. Never throws. */
export const probeRevision: ProbeRevision = async (root, graph, contractId) => {
  const contract = graph.acceptance_contracts?.find(({ id }) => id === contractId);
  if (contract === undefined) return untold(`the TaskGraph holds no ${contractId}`);
  const runner = graph.verification_manifest?.acceptanceRunner;
  if (runner === undefined) return untold("the project declares no acceptanceRunner");
  const [first, ...rest] = contract.acceptance;
  const files: NonEmpty<string> = [first.path, ...rest.map(({ path }) => path)];
  try {
    const listing = listRepositoryFiles(root);
    if (!listing.ok) return untold(listing.error);
    const era = frozenRedThenGreenEra(graph.verification_manifest);
    const { suffixes } = era.kind === "not-owed" ? ENGINE_DEFAULT_TEST_FILES : era.testFiles;
    const frozen = (graph.acceptance_contracts ?? []).flatMap(({ acceptance }) => acceptance.map(({ path }) => path));
    const controls = controlFiles(listing.files.filter((file) => beneathCwd(runner.cwd, file) && isTestFileBySuffixes(file, suffixes)), frozen);
    const stubs = stubsOf(root, graph, contract);
    const observed = await withIsolatedWorktree({ repositoryRoot: root, runnerCwd: runner.cwd }, (copy) =>
      observeRevisionCollection(async () => {
        const { run, ends } = await runIn(copy, runner, files);
        return readLoadRun(run, files, ends);
      }, stubbedTries(copy, runner, files, controls, stubs)));
    return observed.ok ? observed.value : untold(`${observed.error.kind}: ${observed.error.detail}`);
  } catch (cause) {
    return untold(describeCause(cause));
  }
};
