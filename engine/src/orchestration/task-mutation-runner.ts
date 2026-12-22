/**
 * The Task mutation check's execution shell (ADR-0071). It runs what
 * `helper mutation-check` asks for and decides nothing: the duty, the mutants,
 * each run's classification and the tally are the pure core's
 * (`core/task-mutation-check.ts`, `core/owner-verification/mutation-plan.ts`).
 *
 * One run, for a Task that owes the check:
 * 1. Each declared implementation file is read from the real workspace and at
 *    the Task's base commit; `changedHeadLines` names the lines the Task
 *    changed and `taskMutants` selects at most `MUTANT_CAP_PER_TASK` mutants
 *    over all the files together.
 * 2. Per file that holds a mutant, one isolated worktree
 *    (`withMutationWorkspace`, the Wave Gate's own): the frozen
 *    `affectedRunner` runs over that file unmutated, then once per mutant.
 *    The real workspace is only ever read. The read, the base and the run are
 *    the steps Owner Verification takes too (`mutation-run-steps.ts`).
 * 3. `taskMutationResultOf` tallies the runs.
 *
 * A run launches only while the time left before the deadline holds its whole
 * timeout; otherwise, and on every fault, the result is `unavailable`, which
 * never blocks a stop. `runTaskMutationCheck` never throws.
 *
 * Steps 1 to 3 know no Task: `runChangedLineMutation` takes the base, the
 * files and the runner, and the Change Gate (ADR-0162) runs the same steps
 * over a diff that belongs to no TaskGraph.
 */

import { match } from "ts-pattern";
import { graphAcceptanceExpectation, type AcceptanceExpectation } from "../core/acceptance-contract";
import { failure, nonEmpty, success, type DomainResult } from "../core/orchestration-contract/identity";
import { applyMutant, mutationPlanRefusalText, MUTANT_CAP_PER_TASK, mutantTimeoutMs, taskMutants, type TaskMutants } from "../core/owner-verification/mutation-plan";
import type { MatrixTestRun } from "../core/owner-verification/types";
import { parseReviewPath } from "../core/review-packet";
import {
  classifyTaskBaseline,
  classifyTaskMutantRun,
  mutantsByFile,
  mutationRunFiles,
  taskMutationResultOf,
  taskMutationUnavailable,
  type FileMutants,
  type OwedTaskMutation,
  type TaskMutantRun,
  type TaskMutationResult,
} from "../core/task-mutation-check";
import { changedHeadLines } from "../core/unified-diff";
import type { AffectedRunner } from "../core/verification-manifest";
import type { TaskGraph } from "../types";
import { describeCause } from "../utils/describe-cause";
import type { CanonicalRepositoryRoot } from "../utils/workspace-digest";
import { ownerAtBase, readRepositoryText, resolveWaveBase, runnerCommandWithin, runOnce, type MatrixTestCommand } from "./mutation-run-steps";
import { withMutationWorkspace, type OwnerVariant } from "./owner-mutation-workspace";
import { TASK_RECORD_CHECK_DEADLINE_MS } from "../core/task-record";

/** One runner execution over a file, with that file's bytes as `variant` says: the port `runFileMutants` sequences. */
export type RunTaskFile = (variant: OwnerVariant) => Promise<MatrixTestRun>;

/** What bounds a run: the instant it must end by, the clock, and the longest one execution may take. */
export type TaskMutationBudget = Readonly<{ deadlineMs: number; now: () => number; runTimeoutMs: number }>;

const BASELINE: OwnerVariant = Object.freeze({ kind: "baseline" });

/** Why no further execution may launch, or null while the budget holds a whole one. */
function exhausted({ deadlineMs, now, runTimeoutMs }: TaskMutationBudget): string | null {
  const left = deadlineMs - now();
  return left >= runTimeoutMs
    ? null
    : `its deadline cannot hold another run (${Math.max(left, 0)} ms left, one run may take ${runTimeoutMs} ms)`;
}

/**
 * The sequencing policy for one file: the unmutated run first, then each
 * mutant in plan order. A red or unobservable baseline, an unobservable
 * mutant run and an exhausted budget each end the whole check with the reason
 * it could not decide; a baseline that ran no test leaves every mutant of the
 * file surviving without being run.
 */
export async function runFileMutants(
  run: RunTaskFile,
  { path, mutants }: FileMutants,
  text: string,
  expectation: AcceptanceExpectation,
  budget: TaskMutationBudget,
): Promise<DomainResult<readonly TaskMutantRun[], string>> {
  const late = exhausted(budget);
  if (late !== null) return failure(late);
  const baseline = classifyTaskBaseline(await run(BASELINE), expectation);
  const undecided = match(baseline)
    .returnType<DomainResult<readonly TaskMutantRun[], string> | null>()
    .with({ kind: "red" }, ({ failures }) =>
      failure(`the unmutated tests of ${path} fail (${failures.join(", ")}), so no mutant can be judged; a sibling Task's unfinished work may be the cause`))
    .with({ kind: "unobservable" }, ({ reason }) => failure(`the unmutated run of ${path} could not be observed: ${reason}`))
    .with({ kind: "untested" }, () => success(mutants.map((mutant): TaskMutantRun => ({ mutant, outcome: "untested" }))))
    .with({ kind: "green" }, () => null)
    .exhaustive();
  if (undecided !== null) return undecided;
  const runs: TaskMutantRun[] = [];
  for (const mutant of mutants) {
    const lateMutant = exhausted(budget);
    if (lateMutant !== null) return failure(lateMutant);
    const outcome = classifyTaskMutantRun(await run({ kind: "mutant", text: applyMutant(text, mutant) }), expectation);
    if (outcome.kind === "unobservable") return failure(`a mutant run of ${path} could not be observed: ${outcome.reason}`);
    runs.push({ mutant, outcome: outcome.kind });
  }
  return success(runs);
}

/**
 * `runFileMutants`, asking the change's own tests first when `changedTests`
 * is given. A mutant they kill needs no wider run, so a module most tests
 * import is decided in the time its own tests take. Whatever they do not
 * settle, a mutant they let live or a run that gave no answer, goes to the
 * whole affected run, whose word is final. When that one gives no answer
 * either, the failure names both.
 */
export async function runFileMutantsNarrowFirst(
  { changedTests, affected }: Readonly<{ changedTests: RunTaskFile | null; affected: RunTaskFile }>,
  file: FileMutants,
  text: string,
  expectation: AcceptanceExpectation,
  budget: TaskMutationBudget,
): Promise<DomainResult<readonly TaskMutantRun[], string>> {
  if (changedTests === null) return runFileMutants(affected, file, text, expectation, budget);
  const narrow = await runFileMutants(changedTests, file, text, expectation, budget);
  const killed = new Map((narrow.ok ? narrow.value : []).filter(({ outcome }) => outcome === "killed").map((run) => [run.mutant, run]));
  const open = nonEmpty(file.mutants.filter((mutant) => !killed.has(mutant)));
  const wide = open === null ? success([]) : await runFileMutants(affected, { path: file.path, mutants: open }, text, expectation, budget);
  if (!wide.ok) return narrow.ok ? wide : failure(`${wide.error}; before it, the change's own tests gave no answer: ${narrow.error}`);
  const judged = new Map([...killed, ...wide.value.map((run) => [run.mutant, run] as const)]);
  return success(file.mutants.flatMap((mutant) => judged.get(mutant) ?? []));
}

/** The changed lines to mutate, and what runs their tests. No Task is named: `subject` is only how a fault names the change. */
export type ChangedLineMutation = Readonly<{
  /** The real workspace. It is only ever read. */
  root: CanonicalRepositoryRoot;
  subject: string;
  /** The commit the changed lines are told against. */
  base: string;
  runner: AffectedRunner;
  mutable: readonly string[];
  tests: readonly string[];
  expectation: AcceptanceExpectation;
  /** `changed-tests-first` spends a second run on each mutant the change's own tests let live, to spare the wide run for the rest. */
  order: "affected-only" | "changed-tests-first";
  /** How long one run may take. */
  runLimitMs: number;
  /** How long all the runs together may take. */
  budgetMs: number;
  now: () => number;
}>;

export type TaskMutationRunInput = Readonly<{
  /** The real workspace. It is only ever read. */
  root: CanonicalRepositoryRoot;
  graph: Pick<TaskGraph, "tasks" | "acceptance_contracts">;
  duty: OwedTaskMutation;
  now: () => number;
}>;

type Planned = Readonly<{ selected: TaskMutants; texts: ReadonlyMap<string, string> }>;

/** The mutants of the changed lines and each mutated file's text, or why they cannot be told. */
function planChangedLines({ root, subject, base: sha, mutable }: ChangedLineMutation): DomainResult<Planned, string> {
  const base = resolveWaveBase(root, subject, { kind: "commit", sha });
  if (!base.ok) return failure(base.error.detail);
  const texts = new Map<string, string>();
  const changes: { path: string; text: string; changedLines: ReadonlySet<number> }[] = [];
  for (const path of mutable) {
    const read = readRepositoryText(root, path);
    if (read.kind === "unreadable") return failure(read.failure.detail);
    // A file that was not written, or was deleted, holds no line to mutate.
    if (read.kind === "absent") continue;
    const before = ownerAtBase(root, base.value, path);
    if (!before.ok) return failure(before.error.detail);
    texts.set(path, read.text);
    changes.push({ path, text: read.text, changedLines: changedHeadLines(before.value, read.text) });
  }
  const selected = taskMutants(changes, MUTANT_CAP_PER_TASK);
  return selected.ok
    ? success({ selected: selected.value, texts })
    : failure(`${selected.error.path} ${mutationPlanRefusalText(selected.error)}`);
}

/** One file's runs in its own isolated worktree, or why they could not decide. */
async function runFile(
  input: ChangedLineMutation,
  file: FileMutants,
  text: string,
  deadlineMs: number,
): Promise<DomainResult<readonly TaskMutantRun[], string>> {
  const { runner, tests, expectation } = input;
  // A related-tests runner resolves the mutated file; one that runs exactly the files it is given runs the change's tests.
  const targets = mutationRunFiles(file.path, tests);
  const command = runnerCommandWithin(runner, targets, input.runLimitMs);
  if (!command.ok) return failure(`the affectedRunner cannot run over ${targets.join(", ")}: ${command.error}`);
  const changed = input.order === "changed-tests-first" ? nonEmpty(tests) : null;
  const narrow = changed === null ? null : runnerCommandWithin(runner, changed, input.runLimitMs);
  if (narrow !== null && !narrow.ok) return failure(`the affectedRunner cannot run over ${tests.join(", ")}: ${narrow.error}`);
  const ownerPath = parseReviewPath(file.path, "implementation file");
  if (!ownerPath.ok) return failure(ownerPath.errors.join("; "));
  const budget: TaskMutationBudget = { deadlineMs, now: input.now, runTimeoutMs: command.value.timeoutMs };
  const ran = await withMutationWorkspace(
    { repositoryRoot: input.root, ownerPath: ownerPath.value, reportPath: runner.report.path, runnerCwd: runner.cwd },
    (workspace) => {
      const over = (formed: MatrixTestCommand): RunTaskFile => (variant) => runOnce(workspace, formed, variant);
      return runFileMutantsNarrowFirst({ changedTests: narrow === null ? null : over(narrow.value), affected: over(command.value) }, file, text, expectation, budget);
    },
  );
  return ran.ok ? ran.value : failure(`${ran.error.kind}: ${ran.error.detail}`);
}

async function decide(input: ChangedLineMutation): Promise<TaskMutationResult> {
  const deadlineMs = input.now() + input.budgetMs;
  const planned = planChangedLines(input);
  if (!planned.ok) return taskMutationUnavailable(planned.error);
  const { selected, texts } = planned.value;
  const runs: TaskMutantRun[] = [];
  for (const file of mutantsByFile(selected.mutants)) {
    const text = texts.get(file.path);
    if (text === undefined) return taskMutationUnavailable(`${file.path} holds a mutant but its text was not read`);
    const ran = await runFile(input, file, text, deadlineMs);
    if (!ran.ok) return taskMutationUnavailable(ran.error);
    runs.push(...ran.value);
  }
  return taskMutationResultOf(runs, selected.candidates);
}

/**
 * Mutate the changed lines and run their tests. Never throws: whatever a step
 * throws is the `unavailable` result naming it.
 */
export async function runChangedLineMutation(input: ChangedLineMutation): Promise<TaskMutationResult> {
  return faultAsUnavailable(() => decide(input));
}

/** Run the Task mutation check for a Task that owes it. Never throws. */
export async function runTaskMutationCheck({ root, graph, duty, now }: TaskMutationRunInput): Promise<TaskMutationResult> {
  const { taskId, startSha, runner, mutable, tests, wave } = duty;
  if (startSha === null) return taskMutationUnavailable(`Task ${taskId} records no start_sha, so the lines it changed cannot be told`);
  return faultAsUnavailable(() => decide({
    root, subject: `Task ${taskId}`, base: startSha, runner, mutable, tests, expectation: graphAcceptanceExpectation(graph, wave), order: "affected-only",
    runLimitMs: mutantTimeoutMs(runner.timeoutMs), budgetMs: TASK_RECORD_CHECK_DEADLINE_MS, now,
  }));
}

async function faultAsUnavailable(run: () => Promise<TaskMutationResult>): Promise<TaskMutationResult> {
  try {
    return await run();
  } catch (cause) {
    return taskMutationUnavailable(`the check failed while it ran: ${describeCause(cause)}`);
  }
}
