/**
 * The shell of the revision's collection question (loom#376, ADR-0185): one
 * isolated copy of the repository, the frozen `acceptanceRunner` over the
 * contract's acceptance files, and the contract's stubs staged in that copy.
 * The real repository is only read, and nothing of the revision is recorded.
 *
 * Every fault of the copy, the runner or the stubs is `untold`: it says
 * nothing about what the operator wrote. Any other error is the engine's own and
 * is thrown, so it never passes for one of those.
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import type { AcceptanceContract } from "../core/acceptance-contract";
import { beneathCwd } from "../core/affected-stop-check-types";
import { outputEnds } from "../core/affected-stop-check";
import { nonEmpty, type DomainResult, type NonEmpty } from "../core/orchestration-contract";
import type { MatrixTestRun } from "../core/owner-verification/types";
import { frozenRedThenGreenEra } from "../core/proof-obligations";
import { observeRevisionCollection, readLoadRun, stubsToStage, type ControlRun, type LoadRun, type RevisionCollection, type StubbedTry } from "../core/revision-collection";
import { renderSkeletonProblem } from "../core/skeleton/problems";
import type { GeneratedSkeleton } from "../core/skeleton/types";
import { controlFiles, readCollectionRun } from "../core/test-collection";
import { ENGINE_DEFAULT_TEST_FILES, isTestFile, testFileRuleOf } from "../core/test-file-classification";
import { ownedBy, ownerOf } from "../core/toolchains";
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

/** What the probe learned, and why its isolated copy is still on disk, or null when it is gone. */
export type RevisionProbe = Readonly<{ collection: RevisionCollection; leftover: string | null }>;

/**
 * Port: whether the acceptance tests of the graph's contract `contractId` load,
 * as they are on disk now but for the files in `planned`, which hold the text
 * given there: what a patch is about to write (ADR-0215).
 */
export type ProbeRevision = (
  root: CanonicalRepositoryRoot,
  graph: TaskGraph,
  contractId: string,
  planned?: ReadonlyMap<string, string>,
) => Promise<RevisionProbe>;

type RunnerAnswer = Readonly<{ run: MatrixTestRun; ends: readonly string[] }>;

const untold = (reason: string): RevisionProbe => Object.freeze({ collection: Object.freeze({ kind: "untold", reason }), leftover: null });

/** Why `write` could not change the copy, or null when it did. */
function copyFault(write: () => void): string | null {
  try {
    write();
    return null;
  } catch (cause) {
    return `the isolated copy could not be prepared: ${describeCause(cause)}`;
  }
}

/** One run of the acceptance runner over `files` in the copy. */
async function runIn(copy: CanonicalRepositoryRoot, runner: AcceptanceRunner, files: NonEmpty<string>): Promise<RunnerAnswer> {
  const command = acceptanceRunnerCheck(runner, files);
  if (!command.ok) return { run: { kind: "spawn-failed", message: command.error.errors.join("; ") }, ends: [] };
  const started = Date.now();
  const execution = await runProjectCommandAt(command.value, copy);
  const ends = execution.ok
    ? outputEnds({ stdout: execution.value.execution.diagnostics.stdoutTail, stderr: execution.value.execution.diagnostics.stderrTail })
    : [];
  return { run: matrixTestRunOf(execution, Date.now() - started, copy), ends };
}

/** One run over the contract's acceptance files, as what it shows of their loading. */
async function loadRunIn(copy: CanonicalRepositoryRoot, runner: AcceptanceRunner, files: NonEmpty<string>): Promise<LoadRun> {
  const { run, ends } = await runIn(copy, runner, files);
  return readLoadRun(run, files, ends);
}

/** The stubs the revised types in the copy describe, at the files `stubsToStage` picks. */
function stubsOf(copy: CanonicalRepositoryRoot, graph: TaskGraph, contract: AcceptanceContract): DomainResult<NonEmpty<GeneratedSkeleton>, string> {
  const typed = typedContract(contract);
  if (typed === null) return { ok: false, error: "the contract has no types file" };
  const bindings = (graph.export_bindings ?? []).filter((binding) => binding.contract === contract.id);
  const canonical = canonicalContractSkeletons(copy, typed, bindings);
  if (!canonical.ok) return canonical;
  const { candidates, problems } = canonical.value;
  if (problems.length > 0) return { ok: false, error: problems.map(renderSkeletonProblem).join("; ") };
  const wrote = (graph.skeletons ?? []).filter((record) => record.contract === contract.id).map(({ path }) => path);
  const described = candidates.map(({ skeleton }) => skeleton);
  const existing = described.map(({ path }) => path).filter((path) => existsSync(join(copy, path)));
  const stubs = nonEmpty(stubsToStage(described, wrote, existing));
  return stubs === null ? { ok: false, error: "the engine wrote no stub for it" } : { ok: true, value: stubs };
}

/** The runner over other tests of the repository, once the contract's own are out of the copy. */
async function controlRunIn(
  copy: CanonicalRepositoryRoot,
  runner: AcceptanceRunner,
  removed: NonEmpty<string>,
  controls: readonly string[],
): Promise<ControlRun> {
  const files = nonEmpty(controls);
  if (files === null) return { kind: "no-controls" };
  const fault = copyFault(() => { for (const file of removed) removeFromCopy(copy, file); });
  return fault === null ? readCollectionRun((await runIn(copy, runner, files)).run, files) : { kind: "unread", reason: fault };
}

function stubbedTry(
  copy: CanonicalRepositoryRoot,
  runner: AcceptanceRunner,
  files: NonEmpty<string>,
  controls: readonly string[],
  stubs: DomainResult<NonEmpty<GeneratedSkeleton>, string>,
): StubbedTry {
  if (!stubs.ok) return { kind: "unavailable", reason: stubs.error };
  return {
    kind: "staged",
    run: async () => {
      const fault = copyFault(() => { for (const { path, bytes } of stubs.value) replaceInCopy(copy, path, bytes); });
      if (fault !== null) return { kind: "unread", reason: fault };
      const seen = await loadRunIn(copy, runner, files);
      return seen.kind === "no-report" ? { ...seen, control: () => controlRunIn(copy, runner, files, controls) } : seen;
    },
  };
}

/** The repository's other tests of `beside`'s toolchain, for the control: none of them is any contract's. */
function controlsOf(graph: TaskGraph, runner: AcceptanceRunner, beside: string, listed: readonly string[]): readonly string[] {
  const manifest = graph.verification_manifest;
  const era = frozenRedThenGreenEra(manifest);
  const rule = testFileRuleOf(era.kind === "not-owed" ? ENGINE_DEFAULT_TEST_FILES : era.testFiles);
  const frozen = (graph.acceptance_contracts ?? []).flatMap(({ acceptance }) => acceptance.map(({ path }) => path));
  const ownTests = ownedBy(manifest, ownerOf(manifest, beside), listed).filter((file) => beneathCwd(runner.cwd, file) && isTestFile(file, rule));
  return controlFiles(ownTests, frozen);
}

/** The production probe. */
export const probeRevision: ProbeRevision = async (root, graph, contractId, planned = new Map()) => {
  const contract = graph.acceptance_contracts?.find(({ id }) => id === contractId);
  if (contract === undefined) return untold(`the TaskGraph holds no ${contractId}`);
  const runner = graph.verification_manifest?.acceptanceRunner;
  if (runner === undefined) return untold("the project declares no acceptanceRunner");
  const [first, ...rest] = contract.acceptance;
  const files: NonEmpty<string> = [first.path, ...rest.map(({ path }) => path)];
  const listing = listRepositoryFiles(root);
  if (!listing.ok) return untold(listing.error);
  const controls = controlsOf(graph, runner, first.path, listing.files);
  // A copy that cannot be removed fails the whole use, but the runs in it are over and what they showed holds.
  const settled: { collection: RevisionCollection | null } = { collection: null };
  const used = await withIsolatedWorktree({ repositoryRoot: root, runnerCwd: runner.cwd }, async (copy) => {
    const fault = copyFault(() => { for (const [path, text] of planned) replaceInCopy(copy, path, text); });
    settled.collection = fault === null
      ? await observeRevisionCollection(
        () => loadRunIn(copy, runner, files),
        stubbedTry(copy, runner, files, controls, stubsOf(copy, graph, contract)),
      )
      : { kind: "untold", reason: fault };
    return settled.collection;
  });
  if (used.ok) return { collection: used.value, leftover: null };
  return settled.collection === null ? untold(used.error.detail) : { collection: settled.collection, leftover: used.error.detail };
};
