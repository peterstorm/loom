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
import { failure, nonEmpty, success, type DomainResult, type NonEmpty } from "../core/orchestration-contract/identity";
import { applyMutant, mutationPlanRefusalText, MUTANT_CAP_PER_TASK, mutantTimeoutMs, taskMutants, type TaskMutant, type TaskMutants } from "../core/owner-verification/mutation-plan";
import type { MatrixTestRun, MutantCap } from "../core/owner-verification/types";
import { parseReviewPath } from "../core/review-packet";
import {
  classifyTaskBaseline,
  classifyTaskMutantRun,
  mutantsByFile,
  mutationRunFiles,
  taskMutationResultOf,
  taskMutationStopped,
  taskMutationUnavailable,
  type FileMutants,
  type OwedTaskMutation,
  type StoppedMutation,
  type TaskMutantRun,
  type TaskMutationResult,
} from "../core/task-mutation-check";
import { changedHeadLines } from "../core/unified-diff";
import type { AffectedRunner } from "../core/verification-manifest";
import type { TaskGraph } from "../types";
import { describeCause } from "../utils/describe-cause";
import type { CanonicalRepositoryRoot } from "../utils/workspace-digest";
import { ownerAtBase, readRepositoryText, resolveWaveBase, runnerCommandWithin, runOnce, type MatrixTestCommand } from "./mutation-run-steps";
import { withMutationWorkspace, type MutationWorkspace, type OwnerVariant } from "./owner-mutation-workspace";
import { TASK_RECORD_CHECK_DEADLINE_MS } from "../core/task-record";

/** One runner execution over a file, with that file's bytes as `variant` says: the port `runFileMutants` sequences. */
export type RunTaskFile = (variant: OwnerVariant) => Promise<MatrixTestRun>;

/** What bounds a run: the instant it must end by, the clock, and the longest one execution may take. */
export type TaskMutationBudget = Readonly<{ deadlineMs: number; now: () => number; runTimeoutMs: number }>;

/** A file's mutants, all judged, or where judging them stopped. */
type FileRuns = DomainResult<readonly TaskMutantRun[], StoppedMutation>;

const stopped = (reason: string, judged: readonly TaskMutantRun[] = []): FileRuns => failure({ reason, judged });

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
 * it could not decide and the mutants judged so far; a baseline that ran no
 * test leaves every mutant of the file surviving without being run.
 */
export async function runFileMutants(
  run: RunTaskFile,
  { path, mutants }: FileMutants,
  text: string,
  expectation: AcceptanceExpectation,
  budget: TaskMutationBudget,
): Promise<FileRuns> {
  const late = exhausted(budget);
  if (late !== null) return stopped(late);
  const baseline = classifyTaskBaseline(await run(BASELINE), expectation);
  const undecided = match(baseline)
    .returnType<FileRuns | null>()
    .with({ kind: "red" }, ({ failures }) =>
      stopped(`the unmutated tests of ${path} fail (${failures.join(", ")}), so no mutant can be judged; a sibling Task's unfinished work may be the cause`))
    .with({ kind: "unobservable" }, ({ reason }) => stopped(`the unmutated run of ${path} could not be observed: ${reason}`))
    .with({ kind: "untested" }, () => success(mutants.map((mutant): TaskMutantRun => ({ mutant, outcome: "untested" }))))
    .with({ kind: "green" }, () => null)
    .exhaustive();
  if (undecided !== null) return undecided;
  const runs: TaskMutantRun[] = [];
  for (const mutant of mutants) {
    const lateMutant = exhausted(budget);
    if (lateMutant !== null) return stopped(lateMutant, runs);
    const outcome = classifyTaskMutantRun(await run({ kind: "mutant", text: applyMutant(text, mutant) }), expectation);
    if (outcome.kind === "unobservable") return stopped(`a mutant run of ${path} could not be observed: ${outcome.reason}`, runs);
    runs.push({ mutant, outcome: outcome.kind });
  }
  return success(runs);
}

/**
 * `runFileMutants`, asking the `quick` runs first, each known to pass
 * unmutated. The one that killed the last mutant goes first, since a file's
 * mutants tend to die in the same test, so most cost one short run. Only a
 * kill settles anything here: a mutant every quick run lets live, or gives no
 * answer about, goes to the whole affected run, whose word is final.
 */
export async function runFileMutantsQuickFirst(
  { quick, affected }: Readonly<{ quick: readonly RunTaskFile[]; affected: RunTaskFile }>,
  file: FileMutants,
  text: string,
  expectation: AcceptanceExpectation,
  budget: TaskMutationBudget,
): Promise<FileRuns> {
  const killerOf = async (mutant: TaskMutant, runs: readonly RunTaskFile[]): Promise<RunTaskFile | null> => {
    const variant: OwnerVariant = { kind: "mutant", text: applyMutant(text, mutant) };
    for (const run of runs) {
      if (exhausted(budget) !== null) return null;
      if (classifyTaskMutantRun(await run(variant), expectation).kind === "killed") return run;
    }
    return null;
  };
  let order = quick;
  const killed = new Set<TaskMutant>();
  for (const mutant of file.mutants) {
    const killer = await killerOf(mutant, order);
    if (killer === null) continue;
    killed.add(mutant);
    order = [killer, ...order.filter((run) => run !== killer)];
  }
  const open = nonEmpty(file.mutants.filter((mutant) => !killed.has(mutant)));
  const wide = open === null ? success([]) : await runFileMutants(affected, { path: file.path, mutants: open }, text, expectation, budget);
  const inPlanOrder = (runs: readonly TaskMutantRun[]): readonly TaskMutantRun[] => {
    const byMutant = new Map(runs.map((run) => [run.mutant, run]));
    return file.mutants.flatMap((mutant): TaskMutantRun | readonly TaskMutantRun[] =>
      killed.has(mutant) ? { mutant, outcome: "killed" } : byMutant.get(mutant) ?? []);
  };
  return wide.ok ? success(inPlanOrder(wide.value)) : stopped(wide.error.reason, inPlanOrder(wide.error.judged));
}

/**
 * Which tests meet a mutant first. `quick-tests-first` times each changed test
 * file alone, once, and asks those that pass within `quickLimitMs` before the
 * whole affected run. A slow changed test is left to the affected run, which
 * holds it anyway.
 */
export type MutationOrder =
  | Readonly<{ kind: "affected-only" }>
  | Readonly<{ kind: "quick-tests-first"; quickLimitMs: number }>;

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
  order: MutationOrder;
  /** How many mutants are run at most, over all the files together. */
  mutantCap: MutantCap;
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
function planChangedLines({ root, subject, base: sha, mutable, mutantCap }: ChangedLineMutation): DomainResult<Planned, string> {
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
  const selected = taskMutants(changes, mutantCap);
  return selected.ok
    ? success({ selected: selected.value, texts })
    : failure(`${selected.error.path} ${mutationPlanRefusalText(selected.error)}`);
}

/** Run `steps` in an isolated worktree whose one rewritable file is `path`. */
async function inWorkspace<T>(
  { root, runner }: ChangedLineMutation,
  path: string,
  steps: (workspace: MutationWorkspace) => Promise<T>,
): Promise<DomainResult<T, string>> {
  const ownerPath = parseReviewPath(path, "implementation file");
  if (!ownerPath.ok) return failure(ownerPath.errors.join("; "));
  const ran = await withMutationWorkspace(
    { repositoryRoot: root, ownerPath: ownerPath.value, reportPath: runner.report.path, runnerCwd: runner.cwd }, steps);
  return ran.ok ? ran : failure(`${ran.error.kind}: ${ran.error.detail}`);
}

/** The runner's command over `files`, or why none can be authorized, naming the files. */
function commandOver(runner: AffectedRunner, files: NonEmpty<string>, limitMs: number): DomainResult<MatrixTestCommand, string> {
  const command = runnerCommandWithin(runner, files, limitMs);
  return command.ok ? command : failure(`the affectedRunner cannot run over ${files.join(", ")}: ${command.error}`);
}

/** The changed test files that pass alone within the limit, fastest first, each as the command that runs it. */
async function quickTests(input: ChangedLineMutation, anyFile: string, deadlineMs: number): Promise<DomainResult<readonly MatrixTestCommand[], string>> {
  const { order, runner, tests, expectation, runLimitMs, now } = input;
  if (order.kind === "affected-only" || tests.length === 0) return success([]);
  const candidates: { probe: MatrixTestCommand; command: MatrixTestCommand }[] = [];
  for (const test of tests) {
    const probe = commandOver(runner, [test], order.quickLimitMs);
    if (!probe.ok) return probe;
    const command = commandOver(runner, [test], runLimitMs);
    if (!command.ok) return command;
    candidates.push({ probe: probe.value, command: command.value });
  }
  return inWorkspace(input, anyFile, async (workspace) => {
    const timed: { command: MatrixTestCommand; elapsedMs: number }[] = [];
    for (const { probe, command } of candidates) {
      const started = now();
      if (deadlineMs - started < order.quickLimitMs) break;
      const baseline = classifyTaskBaseline(await runOnce(workspace, probe, BASELINE), expectation);
      if (baseline.kind === "green") timed.push({ command, elapsedMs: now() - started });
    }
    return timed.toSorted((left, right) => left.elapsedMs - right.elapsedMs).map(({ command }) => command);
  });
}

/** One file's runs in its own isolated worktree, or why they could not decide. */
async function runFile(
  input: ChangedLineMutation,
  file: FileMutants,
  text: string,
  quick: readonly MatrixTestCommand[],
  deadlineMs: number,
): Promise<FileRuns> {
  const { runner, tests, expectation } = input;
  // A related-tests runner resolves the mutated file; one that runs exactly the files it is given runs the change's tests.
  const targets = mutationRunFiles(file.path, tests);
  const command = commandOver(runner, targets, input.runLimitMs);
  if (!command.ok) return stopped(command.error);
  const budget: TaskMutationBudget = { deadlineMs, now: input.now, runTimeoutMs: command.value.timeoutMs };
  const ran = await inWorkspace(input, file.path, (workspace) => {
    const over = (formed: MatrixTestCommand): RunTaskFile => (variant) => runOnce(workspace, formed, variant);
    return runFileMutantsQuickFirst({ quick: quick.map(over), affected: over(command.value) }, file, text, expectation, budget);
  });
  return ran.ok ? ran.value : stopped(ran.error);
}

async function decide(input: ChangedLineMutation): Promise<TaskMutationResult> {
  const deadlineMs = input.now() + input.budgetMs;
  const planned = planChangedLines(input);
  if (!planned.ok) return taskMutationUnavailable(planned.error);
  const { selected, texts } = planned.value;
  const files = mutantsByFile(selected.mutants);
  const [first] = files;
  const quick = first === undefined ? success([]) : await quickTests(input, first.path, deadlineMs);
  if (!quick.ok) return taskMutationUnavailable(quick.error);
  const runs: TaskMutantRun[] = [];
  for (const file of files) {
    const text = texts.get(file.path);
    if (text === undefined) return taskMutationUnavailable(`${file.path} holds a mutant but its text was not read`);
    const ran = await runFile(input, file, text, quick.value, deadlineMs);
    if (!ran.ok) return taskMutationStopped({ reason: ran.error.reason, judged: [...runs, ...ran.error.judged] }, selected.mutants.length);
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
    root, subject: `Task ${taskId}`, base: startSha, runner, mutable, tests, expectation: graphAcceptanceExpectation(graph, wave), order: { kind: "affected-only" }, mutantCap: MUTANT_CAP_PER_TASK,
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
