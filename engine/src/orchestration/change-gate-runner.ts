/**
 * The Change Gate's execution shell (ADR-0162). `runChangeGateSteps` runs the
 * five steps in order and times each; what a step means is the pure core's
 * (`core/change-gate.ts`). A step that throws is `undecided`: never a pass,
 * and never the end of the run.
 *
 * The test steps run in an isolated worktree holding the working tree's exact
 * bytes, so they share no report with a stop check and take no runner lock.
 * The real workspace is only ever read. Lint and typecheck arrive as ports:
 * their adapters live with the handlers.
 */

import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  affectedStepVerdict,
  affectedTestsPlan,
  affectedTestsVerdict,
  fixProofPlan,
  fixProofStepVerdict,
  fixProofVerdict,
  mutationPlanFor,
  mutationStepVerdict,
  mutationVerdict,
  NO_EXPECTED_RED,
  undecided,
  type ChangeGateMode,
  type ChangeGateStep,
  type ChangeGateSteps,
  type ChangeScope,
  type StepRecord,
  type StepVerdict,
} from "../core/change-gate";
import { failure, success, type DomainResult, type NonEmpty } from "../core/orchestration-contract/identity";
import { MUTANT_CAP_PER_CHANGE } from "../core/owner-verification/mutation-plan";
import type { MatrixTestRun } from "../core/owner-verification/types";
import { foundTestsOf, type FoundTest } from "../core/direct-tests";
import type { AffectedRunner, FileRunner } from "../core/verification-manifest";
import { describeCause } from "../utils/describe-cause";
import type { CanonicalRepositoryRoot } from "../utils/workspace-digest";
import { runProjectCommandAt } from "./completion-check-runner";
import { matrixTestRunOf, ownerAtBase, runnerCommandWithin } from "./mutation-run-steps";
import { withIsolatedWorktree } from "./owner-mutation-workspace";
import type { ChangedLineAnswer, ChangedLineMutation, MutationOrder } from "./task-mutation-runner";

/**
 * How long one test run may take. The manifest's own limit fits the stop
 * hook's budget, which the gate does not run in, and a change to a module most
 * of the project imports affects most of its tests.
 */
const CHANGE_GATE_TEST_TIMEOUT_MS = 30 * 60_000;

/** How long every run of the mutation step together may take, the direct tests' runs left out: they have a budget of their own. */
const CHANGE_GATE_MUTATION_BUDGET_MS = 30 * 60_000;

/** The longest one run of the mutation step may take. A mutant's own limit is measured (ADR-0172) and is usually far shorter. */
const CHANGE_GATE_MUTANT_RUN_LIMIT_MS = 5 * 60_000;

/** How long one test file may take alone, unmutated, to be asked about mutants. */
const CHANGE_GATE_TEST_ALONE_LIMIT_MS = 60_000;

/** How long asking the direct tests may take, beside the mutation budget (ADR-0208). The CI job's own limit counts on it. */
const CHANGE_GATE_DIRECT_TESTS_BUDGET_MS = 10 * 60_000;

/** How many direct tests one file gets: enough for its own tests, while a file that most tests import has hundreds. */
const DIRECT_TESTS_PER_FILE = 24;

/**
 * The test files a mutant meets before the wide run. The changed ones each pass
 * alone within the limit, and together may take as long as one wide run, so a
 * mutant they all let live costs at most twice what the wide run alone would.
 * Then come those of the `found` tests that import the mutated file. Their runs
 * come on top of that, up to their own budget.
 */
const quickTestsFirst = (fileRunner: FileRunner, found: readonly FoundTest[]): MutationOrder => Object.freeze({
  kind: "quick-tests-first", fileRunner, quickLimitMs: CHANGE_GATE_TEST_ALONE_LIMIT_MS, togetherMs: CHANGE_GATE_MUTANT_RUN_LIMIT_MS,
  direct: { found, trialLimitMs: CHANGE_GATE_TEST_ALONE_LIMIT_MS, budgetMs: CHANGE_GATE_DIRECT_TESTS_BUDGET_MS, perFile: DIRECT_TESTS_PER_FILE },
});

/** One run of the project's runner over `files`, with every path in `revert` taken back to `base` first. */
export type IsolatedTestRun = Readonly<{
  root: CanonicalRepositoryRoot;
  base: string;
  runner: AffectedRunner;
  files: NonEmpty<string>;
  revert: readonly string[];
}>;

export type ChangeGatePorts = Readonly<{
  lint: (root: CanonicalRepositoryRoot, files: readonly string[]) => StepVerdict;
  typecheck: (root: CanonicalRepositoryRoot, scope: ChangeScope) => Promise<StepVerdict>;
  runTests: (run: IsolatedTestRun) => Promise<MatrixTestRun>;
  mutate: (input: ChangedLineMutation) => Promise<ChangedLineAnswer>;
  now: () => number;
}>;

export type ChangeGateInput = Readonly<{
  root: CanonicalRepositoryRoot;
  base: string;
  mode: ChangeGateMode;
  scope: ChangeScope;
}>;

export async function runChangeGateSteps({ root, base, mode, scope }: ChangeGateInput, ports: ChangeGatePorts): Promise<ChangeGateSteps> {
  const timed = async <Step extends ChangeGateStep, Judged extends Readonly<{ verdict: StepVerdict }>>(
    name: Step, judge: () => Promise<Judged>,
  ): Promise<Readonly<{ record: StepRecord<Step>; judged: Judged | null }>> => {
    const started = ports.now();
    const judged = await caught(judge);
    const verdict = judged.ok ? judged.value.verdict : undecided(judged.error);
    return { record: Object.freeze({ step: name, verdict, durationMs: ports.now() - started }), judged: judged.ok ? judged.value : null };
  };
  const step = async <Step extends ChangeGateStep>(name: Step, judge: () => StepVerdict | Promise<StepVerdict>): Promise<StepRecord<Step>> =>
    (await timed(name, async () => ({ verdict: await judge() }))).record;
  const lint = await step("lint", () => ports.lint(root, scope.present));
  const typecheck = await step("typecheck", () => ports.typecheck(root, scope));
  const { record: affected, judged } = await timed("affected-tests", () => affectedTests({ root, base, scope }, ports));
  const found = judged?.found ?? [];
  const mutation = await step("mutation", async () => {
    const plan = mutationPlanFor(scope, affected.verdict);
    if (plan.kind === "settled") return plan.verdict;
    const { runners, fileRunner, mutable, tests } = plan;
    const { result, evidence } = await ports.mutate({
      root, subject: "the change", base, runners, mutable, tests, expectation: NO_EXPECTED_RED, order: quickTestsFirst(fileRunner, found),
      mutantCap: MUTANT_CAP_PER_CHANGE,
      longestRunMs: CHANGE_GATE_MUTANT_RUN_LIMIT_MS, budgetMs: CHANGE_GATE_MUTATION_BUDGET_MS, now: ports.now,
    });
    return mutationVerdict(result, evidence);
  });
  const fixProof = await step("fix-proof", async () => {
    const plan = fixProofPlan(mode, scope);
    if (plan.kind === "settled") return plan.verdict;
    return fixProofVerdict(await ports.runTests({ root, base, runner: plan.runner, files: plan.tests, revert: plan.revert }));
  });
  // Only now: a mutant is judged by the affected runner's own tests, whatever another toolchain leaves open.
  return Object.freeze([
    lint,
    typecheck,
    Object.freeze({ ...affected, verdict: affectedStepVerdict(scope, affected.verdict) }),
    Object.freeze({ ...mutation, verdict: mutationStepVerdict(scope, mutation.verdict) }),
    Object.freeze({ ...fixProof, verdict: fixProofStepVerdict(scope, fixProof.verdict) }),
  ] as const);
}

/** The affected tests' verdict, and the tests their run found by itself. */
async function affectedTests(
  { root, base, scope }: Omit<ChangeGateInput, "mode">, { runTests }: Pick<ChangeGatePorts, "runTests">,
): Promise<Readonly<{ verdict: StepVerdict; found: readonly FoundTest[] }>> {
  const plan = affectedTestsPlan(scope);
  if (plan.kind === "settled") return { verdict: plan.verdict, found: [] };
  const run = await runTests({ root, base, runner: plan.runner, files: plan.files, revert: [] });
  return { verdict: affectedTestsVerdict(run), found: foundTestsOf(run, plan.files, plan.runner.cwd) };
}

/** What `judge` returned, or the reason a step that threw is undecided. */
async function caught<T>(judge: () => Promise<T>): Promise<DomainResult<T, string>> {
  try {
    return success(await judge());
  } catch (cause) {
    return failure(`the step failed while it ran: ${describeCause(cause)}`);
  }
}

/** Each path's text at the base, null for a file the change created. */
function baseTexts(root: CanonicalRepositoryRoot, base: string, paths: readonly string[]): DomainResult<ReadonlyMap<string, string | null>, string> {
  const texts = new Map<string, string | null>();
  for (const path of paths) {
    const before = ownerAtBase(root, base, path);
    if (!before.ok) return failure(before.error.detail);
    texts.set(path, before.value);
  }
  return success(texts);
}

function takeBack(worktree: string, texts: ReadonlyMap<string, string | null>): void {
  for (const [path, text] of texts) {
    const target = join(worktree, path);
    rmSync(target, { force: true });
    if (text === null) continue;
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, text);
  }
}

/**
 * The production test run. A fault it can name, a worktree that could not be
 * removed among them, is a run that could not start; one that throws reaches
 * the step, which is then undecided. No verdict reads either as a pass.
 */
export async function runTestsIsolated({ root, base, runner, files, revert }: IsolatedTestRun): Promise<MatrixTestRun> {
  const couldNot = (message: string): MatrixTestRun => Object.freeze({ kind: "spawn-failed", message });
  const command = runnerCommandWithin(runner, files, CHANGE_GATE_TEST_TIMEOUT_MS);
  if (!command.ok) return couldNot(command.error);
  const texts = baseTexts(root, base, revert);
  if (!texts.ok) return couldNot(texts.error);
  const ran = await withIsolatedWorktree({ repositoryRoot: root, runnerCwd: runner.cwd }, async (worktree) => {
    takeBack(worktree, texts.value);
    // The report directory is usually ignored, so the worktree lacks it.
    mkdirSync(dirname(join(worktree, runner.report.path)), { recursive: true });
    const started = Date.now();
    const execution = await runProjectCommandAt(command.value, worktree);
    return matrixTestRunOf(execution, Date.now() - started, worktree);
  });
  return ran.ok ? ran.value : couldNot(`${ran.error.kind}: ${ran.error.detail}`);
}
