/**
 * The Task mutation check's execution shell (ADR-0071). It runs what
 * `helper mutation-check` asks for and decides nothing: the duty, the mutants,
 * each run's classification and the tally are the pure core's
 * (`core/task-mutation-check.ts`, `core/owner-verification/mutation-plan.ts`).
 *
 * One run, for a Task that owes the check:
 * 1. Each declared implementation file is read from the real workspace and at
 *    the Task's base commit; `changedHeadLines` names the lines the Task
 *    changed and `taskMutants` selects mutants over all the files together, at
 *    most `mutantCap`: `MUTANT_CAP_PER_TASK` for a Task.
 * 2. Per file that holds a mutant, one isolated worktree
 *    (`withMutationWorkspace`, the Wave Gate's own): the frozen runner that
 *    owns the file runs over it unmutated, then once per mutant.
 *    The Change Gate first asks the quick changed tests (`MutationOrder`).
 *    The real workspace is only ever read. The read, the base and the run are
 *    the steps Owner Verification takes too (`mutation-run-steps.ts`).
 * 3. `taskMutationResultOf` tallies the runs.
 *
 * Each run of a mutant is limited by what the same tests took unmutated
 * (ADR-0172), and launches only while the time left before the deadline holds
 * its whole limit; the unmutated run gets what is left. Otherwise, and on every
 * fault, the result is `unavailable`, which never blocks a stop.
 * `runTaskMutationCheck` never throws.
 *
 * Steps 1 to 3 know no Task: `runChangedLineMutation` takes the base, the
 * files and the runners, and the Change Gate (ADR-0162) runs the same steps
 * over a diff that belongs to no TaskGraph.
 */

import { match } from "ts-pattern";
import { graphAcceptanceExpectation, type AcceptanceExpectation } from "../core/acceptance-contract";
import { shortenedTo } from "../core/completion-suite";
import { failure, nonEmpty, success, type DomainResult, type NonEmpty } from "../core/orchestration-contract/identity";
import { applyMutant, mutationPlanRefusalText, MUTANT_CAP_PER_TASK, mutantLimitMs, ranUnder, taskMutants, unmutatedLimit, type TaskMutant, type TaskMutants } from "../core/owner-verification/mutation-plan";
import type { MatrixTestRun, MutantCap } from "../core/owner-verification/types";
import { parseReviewPath } from "../core/review-packet";
import {
  classifyTaskBaseline,
  classifyTaskMutantRun,
  mutantsByFile,
  mutationRunFiles,
  namesakesFirst,
  taskMutationResultOf,
  taskMutationStopped,
  taskMutationUnavailable,
  type FileMutants,
  type OwedTaskMutation,
  type StoppedMutation,
  type TaskMutantRun,
  type TaskMutationResult,
} from "../core/task-mutation-check";
import { ownedBy, ownerOf, owningRunner, type RunnableRunners, type ToolchainOwner } from "../core/toolchains";
import { changedHeadLines } from "../core/unified-diff";
import type { AffectedRunner, FileRunner } from "../core/verification-manifest";
import type { TaskGraph } from "../types";
import { describeCause } from "../utils/describe-cause";
import type { CanonicalRepositoryRoot } from "../utils/workspace-digest";
import { ownerAtBase, readRepositoryText, resolveWaveBase, runnerCommandWithin, runOnce, type ExecuteMatrixTest, type MatrixTestCommand } from "./mutation-run-steps";
import { withMutationWorkspace, type MutationWorkspace, type OwnerVariant } from "./owner-mutation-workspace";
import { TASK_RECORD_CHECK_DEADLINE_MS } from "../core/task-record";

/** One runner execution over a file, with that file's bytes as `variant` says, for `limitMs` at most: the port `runFileMutants` sequences. */
export type RunTaskFile = (variant: OwnerVariant, limitMs: number) => Promise<MatrixTestRun>;

/** A quick test's run over a mutant, and its limit, from how long it took unmutated. */
export type QuickRun = Readonly<{ run: RunTaskFile; limitMs: number }>;

/** What bounds the runs: the instant they must end by, the clock, and the longest one execution may take. */
export type TaskMutationBudget = Readonly<{ deadlineMs: number; now: () => number; longestRunMs: number }>;

/** A file's mutants, all judged, or where judging them stopped. */
type FileRuns = DomainResult<readonly TaskMutantRun[], StoppedMutation>;

const stopped = (reason: string, judged: readonly TaskMutantRun[] = [], letLive: readonly TaskMutant[] = []): FileRuns => failure({ reason, judged, letLive });

const BASELINE: OwnerVariant = Object.freeze({ kind: "baseline" });

const cannotHold = (leftMs: number, neededMs: number): string =>
  `its deadline cannot hold another run (${Math.max(leftMs, 0)} ms left, it needs ${neededMs} ms)`;

/** Why no mutant's run of `limitMs` may launch, or null while the budget holds it whole. */
function exhausted({ deadlineMs, now }: TaskMutationBudget, limitMs: number): string | null {
  const leftMs = deadlineMs - now();
  return leftMs >= limitMs ? null : cannotHold(leftMs, limitMs);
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
  const { deadlineMs, now, longestRunMs } = budget;
  const started = now();
  const limit = unmutatedLimit({ longestRunMs, leftMs: deadlineMs - started });
  if (limit.kind === "too-late") return stopped(cannotHold(deadlineMs - started, limit.neededMs));
  const baseline = classifyTaskBaseline(ranUnder(limit, await run(BASELINE, limit.limitMs)), expectation);
  const limitMs = mutantLimitMs({ unmutatedMs: now() - started, longestRunMs });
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
    const late = exhausted(budget, limitMs);
    if (late !== null) return stopped(late, runs);
    const outcome = classifyTaskMutantRun(await run({ kind: "mutant", text: applyMutant(text, mutant) }, limitMs), expectation);
    if (outcome.kind === "unobservable") return stopped(`a mutant run of ${path} could not be observed: ${outcome.reason}`, runs);
    runs.push({ mutant, outcome: outcome.kind });
  }
  return success(runs);
}

/** What the quick runs say of one mutant together. `let-live` (it passed each of them) and `unanswered` (one was not asked, or gave no verdict) leave it to the whole affected run. */
type QuickAnswer =
  | Readonly<{ kind: "killed"; killer: QuickRun }>
  | Readonly<{ kind: "invalid" }>
  | Readonly<{ kind: "let-live" }>
  | Readonly<{ kind: "unanswered" }>;

/**
 * `runFileMutants`, asking the `quick` runs first, each known to pass
 * unmutated. The one that killed the last mutant goes first, since a file's
 * mutants tend to die in the same test, so most cost one short run. A kill
 * settles a mutant here, and so does breaking a quick test's collection when
 * every quick run was asked and none kills it: the whole affected run holds that
 * test, so the mutant cannot survive there. That needs both runners to load a
 * test file the same way, which docs/verification.md asks of the manifest.
 * Another test may still have killed it there; that kill is given up here, and
 * `decide` sees that it changes no result. Any other mutant goes to that run,
 * whose word is final. The first run in this worktree may take the longest one
 * may: it can have a whole build to do, which the quick limits, measured in a
 * worktree already built, know nothing of.
 */
export async function runFileMutantsQuickFirst(
  { quick, affected }: Readonly<{ quick: readonly QuickRun[]; affected: RunTaskFile }>,
  file: FileMutants,
  text: string,
  expectation: AcceptanceExpectation,
  budget: TaskMutationBudget,
): Promise<FileRuns> {
  let built = false;
  const quickly = async (mutant: TaskMutant, runs: readonly QuickRun[]): Promise<QuickAnswer> => {
    const variant: OwnerVariant = { kind: "mutant", text: applyMutant(text, mutant) };
    let answer: QuickAnswer = { kind: runs.length === 0 ? "unanswered" : "let-live" };
    for (const quickRun of runs) {
      const limitMs = built ? quickRun.limitMs : budget.longestRunMs;
      if (exhausted(budget, limitMs) !== null) return { kind: "unanswered" };
      const outcome = classifyTaskMutantRun(await quickRun.run(variant, limitMs), expectation);
      built = true;
      if (outcome.kind === "killed") return { kind: "killed", killer: quickRun };
      if (outcome.kind === "invalid" && outcome.why === "collection-broke") answer = { kind: "invalid" };
      else if (outcome.kind !== "survived" && answer.kind !== "invalid") answer = { kind: "unanswered" };
    }
    return answer;
  };
  let order = quick;
  const settled = new Map<TaskMutant, TaskMutantRun>();
  const letLive: TaskMutant[] = [];
  for (const mutant of file.mutants) {
    const answer = await quickly(mutant, order);
    match(answer)
      .with({ kind: "killed" }, ({ killer }) => {
        settled.set(mutant, { mutant, outcome: "killed" });
        order = [killer, ...order.filter((run) => run !== killer)];
      })
      .with({ kind: "invalid" }, () => { settled.set(mutant, { mutant, outcome: "invalid" }); })
      .with({ kind: "let-live" }, () => { letLive.push(mutant); })
      .with({ kind: "unanswered" }, () => undefined)
      .exhaustive();
  }
  const open = nonEmpty(file.mutants.filter((mutant) => !settled.has(mutant)));
  const wide = open === null ? success([]) : await runFileMutants(affected, { path: file.path, mutants: open }, text, expectation, budget);
  const inPlanOrder = (runs: readonly TaskMutantRun[]): readonly TaskMutantRun[] => {
    const judged = new Map([...settled, ...runs.map((run) => [run.mutant, run] as const)]);
    return file.mutants.flatMap((mutant) => judged.get(mutant) ?? []);
  };
  if (wide.ok) return success(inPlanOrder(wide.value));
  const { reason, judged } = wide.error;
  return stopped(reason, inPlanOrder(judged), letLive.filter((mutant) => judged.every((run) => run.mutant !== mutant)));
}

/** One changed test file, run alone and unmutated for `limitMs` at most, and what stands for it once it is admitted, given how long that took. */
export type QuickCandidate<T> = Readonly<{ path: string; runAlone: (limitMs: number) => Promise<MatrixTestRun>; use: (unmutatedMs: number) => T }>;

/** The tests to ask first, fastest first, and each other one with the reason it is not among them. */
export type QuickTests<T> = Readonly<{ admitted: readonly T[]; leftOut: readonly string[] }>;

/**
 * A trial of the first round may take this share of the limit, so a few slow
 * tests cannot use up the time of the many fast ones. It holds for the first
 * run in the worktree too: a trial that a build cuts short defers a test, and
 * decides no mutant.
 */
const FIRST_ROUND_SHARE = 1 / 6;

/** A candidate no trial has answered yet: none was made, or it was still running at the last one's limit. */
type Open<T> = Readonly<{ candidate: QuickCandidate<T>; state: Readonly<{ kind: "untried" }> | Readonly<{ kind: "outlasted"; limitMs: number }> }>;

/** Why an open candidate is left out. One cut before `wholeLimitMs` never got the whole limit, and the text says so. */
function openText<T>({ candidate: { path }, state }: Open<T>, wholeLimitMs: number): string {
  if (state.kind === "untried") return `${path} (no time to try it alone)`;
  const cut = state.limitMs < wholeLimitMs ? ", and no time to try it longer" : "";
  return `${path} (still running alone after ${state.limitMs} ms${cut})`;
}

/**
 * Try each candidate alone and admit those that pass, while together they fit
 * in `togetherMs`: a mutant they all let live pays for every one of them. A
 * test that fails alone would seem to kill every mutant, so it is never
 * admitted. There are two rounds. The first gives each test a short limit and
 * ends halfway to `untilMs`; the second gives `limitMs` to what it left, the
 * tests it never reached before those that outlasted it. Nothing is tried once
 * a round's end cannot hold a run of its limit.
 */
export async function admitQuickTests<T>(
  candidates: readonly QuickCandidate<T>[],
  expectation: AcceptanceExpectation,
  { limitMs, togetherMs, untilMs, now }: Readonly<{ limitMs: number; togetherMs: number; untilMs: number; now: () => number }>,
): Promise<QuickTests<T>> {
  const passed: { path: string; use: QuickCandidate<T>["use"]; elapsedMs: number }[] = [];
  const leftOut: string[] = [];
  const round = async (open: readonly Open<T>[], roundLimitMs: number, roundEndMs: number): Promise<readonly Open<T>[]> => {
    const unreached: Open<T>[] = [];
    const slow: Open<T>[] = [];
    for (const one of open) {
      const { path, runAlone, use } = one.candidate;
      const started = now();
      if (roundEndMs - started < roundLimitMs) {
        unreached.push(one);
        continue;
      }
      const run = await runAlone(roundLimitMs);
      if (run.kind === "timed-out") {
        slow.push({ candidate: one.candidate, state: { kind: "outlasted", limitMs: roundLimitMs } });
        continue;
      }
      match(classifyTaskBaseline(run, expectation))
        .with({ kind: "green" }, () => { passed.push({ path, use, elapsedMs: now() - started }); })
        .with({ kind: "red" }, () => { leftOut.push(`${path} (fails alone)`); })
        .with({ kind: "untested" }, () => { leftOut.push(`${path} (runs no test alone)`); })
        .with({ kind: "unobservable" }, ({ reason }) => { leftOut.push(`${path} (${reason})`); })
        .exhaustive();
    }
    return [...unreached, ...slow];
  };
  const started = now();
  const untried = candidates.map((candidate): Open<T> => ({ candidate, state: { kind: "untried" } }));
  const afterFirst = await round(untried, Math.ceil(limitMs * FIRST_ROUND_SHARE), started + (untilMs - started) / 2);
  leftOut.push(...(await round(afterFirst, limitMs, untilMs)).map((open) => openText(open, limitMs)));
  const admitted: T[] = [];
  let totalMs = 0;
  for (const { path, use, elapsedMs } of passed.toSorted((left, right) => left.elapsedMs - right.elapsedMs)) {
    totalMs += elapsedMs;
    if (totalMs <= togetherMs) admitted.push(use(elapsedMs));
    else leftOut.push(`${path} (faster ones fill the ${togetherMs} ms)`);
  }
  return { admitted, leftOut };
}

/**
 * Which tests meet a mutant first. `quick-tests-first` asks the changed test
 * files that pass alone within `quickLimitMs` and fit in `togetherMs`
 * (`admitQuickTests`) before the whole affected run, which holds the others.
 * `fileRunner` runs each of them, in the affected runner's `cwd`, so only the
 * tests and mutants of files the `affectedRunner` owns are asked this way.
 */
export type MutationOrder =
  | Readonly<{ kind: "affected-only" }>
  | Readonly<{ kind: "quick-tests-first"; fileRunner: FileRunner; quickLimitMs: number; togetherMs: number }>;

/** The changed lines to mutate, and what runs their tests. No Task is named: `subject` is only how a fault names the change. */
export type ChangedLineMutation = Readonly<{
  /** The real workspace. It is only ever read. */
  root: CanonicalRepositoryRoot;
  subject: string;
  /** The commit the changed lines are told against. */
  base: string;
  /** Each mutated file is run by the runner that owns it, over the `tests` that runner owns (ADR-0207). */
  runners: RunnableRunners;
  mutable: readonly string[];
  tests: readonly string[];
  expectation: AcceptanceExpectation;
  order: MutationOrder;
  /** How many mutants are run at most, over all the files together. */
  mutantCap: MutantCap;
  /** The longest any one run may take, or null for each runner's own limit: it limits the unmutated run, and caps a mutant's measured limit (`mutantLimitMs`). */
  longestRunMs: number | null;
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

/** The input with how one run is executed. */
type MutationRun = ChangedLineMutation & Readonly<{ execute: ExecuteMatrixTest }>;

type Planned = Readonly<{ base: string; selected: TaskMutants; texts: ReadonlyMap<string, string> }>;

type ChangedText = Readonly<{ text: string; changedLines: ReadonlySet<number> }>;

/** The file's text and the lines of it the change wrote, or null when it was not written or was deleted. */
function changedTextOf(root: CanonicalRepositoryRoot, base: string, path: string): DomainResult<ChangedText | null, string> {
  const read = readRepositoryText(root, path);
  if (read.kind === "unreadable") return failure(read.failure.detail);
  if (read.kind === "absent") return success(null);
  const before = ownerAtBase(root, base, path);
  return before.ok ? success({ text: read.text, changedLines: changedHeadLines(before.value, read.text) }) : failure(before.error.detail);
}

/** The mutants of the changed lines and each mutated file's text, or why they cannot be told. */
function planChangedLines({ root, subject, base: sha, mutable, mutantCap }: ChangedLineMutation): DomainResult<Planned, string> {
  const base = resolveWaveBase(root, subject, { kind: "commit", sha });
  if (!base.ok) return failure(base.error.detail);
  const changes: (ChangedText & Readonly<{ path: string }>)[] = [];
  for (const path of mutable) {
    const changed = changedTextOf(root, base.value, path);
    if (!changed.ok) return changed;
    if (changed.value !== null) changes.push({ path, ...changed.value });
  }
  const selected = taskMutants(changes, mutantCap);
  return selected.ok
    ? success({ base: base.value, selected: selected.value, texts: new Map(changes.map(({ path, text }) => [path, text])) })
    : failure(`${selected.error.path} ${mutationPlanRefusalText(selected.error)}`);
}

/** Run `steps` in an isolated worktree whose one rewritable file is `path`. */
async function inWorkspace<T>(
  { root, order }: ChangedLineMutation,
  runner: AffectedRunner,
  path: string,
  steps: (workspace: MutationWorkspace) => Promise<T>,
): Promise<DomainResult<T, string>> {
  const ownerPath = parseReviewPath(path, "implementation file");
  if (!ownerPath.ok) return failure(ownerPath.errors.join("; "));
  const quickReports = order.kind === "affected-only" ? [] : [order.fileRunner.report.path];
  const ran = await withMutationWorkspace(
    { repositoryRoot: root, ownerPath: ownerPath.value, reportPaths: [runner.report.path, ...quickReports], runnerCwd: runner.cwd }, steps);
  return ran.ok ? ran : failure(`${ran.error.kind}: ${ran.error.detail}`);
}

/** The runner's command over `files`, or why none can be authorized, naming the files. */
function commandOver(runner: AffectedRunner, files: NonEmpty<string>, limitMs: number): DomainResult<MatrixTestCommand, string> {
  const command = runnerCommandWithin(runner, files, limitMs);
  return command.ok ? command : failure(`the runner cannot run over ${files.join(", ")}: ${command.error}`);
}

/** Trying changed tests alone may take this share of the budget, so most of it is left for the mutants. */
const QUICK_TRIAL_SHARE = 1 / 6;

/** One admitted test file, the command that runs it over a mutant and how long that may take. */
type QuickTest = Readonly<{ path: string; command: MatrixTestCommand; limitMs: number }>;

const NO_QUICK_TESTS: QuickTests<QuickTest> = Object.freeze({ admitted: [], leftOut: [] });

/**
 * The changed tests, the one with the most changed lines first. Their trials
 * may run out of time, and a test that only follows a renamed identifier seldom
 * kills a mutant. A test file at a new path counts whole, a moved one too.
 */
function mostWrittenFirst({ root, tests }: ChangedLineMutation, base: string): DomainResult<readonly string[], string> {
  const written: { path: string; lines: number }[] = [];
  for (const path of tests) {
    const changed = changedTextOf(root, base, path);
    if (!changed.ok) return changed;
    written.push({ path, lines: changed.value?.changedLines.size ?? 0 });
  }
  return success(written.toSorted((left, right) => right.lines - left.lines).map(({ path }) => path));
}

/** The change's tests that `owner` owns: no runner is handed another toolchain's. */
const testsOf = ({ runners, tests }: ChangedLineMutation, owner: ToolchainOwner): readonly string[] => ownedBy(runners, owner, tests);

/** The most one run of `runner` may take. */
const longestRunOf = ({ longestRunMs }: ChangedLineMutation, runner: AffectedRunner): number => longestRunMs ?? runner.timeoutMs;

/** The quick tests of the change, the `affectedRunner`'s own, each as the command that runs it over a mutant. */
async function quickTests(input: MutationRun, base: string, anyFile: string): Promise<DomainResult<QuickTests<QuickTest>, string>> {
  const { order, expectation, budgetMs, now, execute } = input;
  const runner = input.runners.affectedRunner;
  const longestRunMs = longestRunOf(input, runner);
  const tests = testsOf(input, null);
  if (order.kind === "affected-only" || tests.length === 0) return success(NO_QUICK_TESTS);
  const ordered = mostWrittenFirst({ ...input, tests }, base);
  if (!ordered.ok) return ordered;
  const alongside: AffectedRunner = { ...order.fileRunner, cwd: runner.cwd };
  const commands: { path: string; alone: MatrixTestCommand; command: MatrixTestCommand }[] = [];
  for (const path of ordered.value) {
    const alone = commandOver(alongside, [path], order.quickLimitMs);
    if (!alone.ok) return alone;
    const command = commandOver(alongside, [path], longestRunMs);
    if (!command.ok) return command;
    commands.push({ path, alone: alone.value, command: command.value });
  }
  return inWorkspace(input, runner, anyFile, (workspace) => admitQuickTests(
    commands.map(({ path, alone, command }) => ({
      path,
      use: (unmutatedMs): QuickTest => ({ path, command, limitMs: mutantLimitMs({ unmutatedMs, longestRunMs }) }),
      runAlone: (limitMs) => execute(workspace, shortenedTo(alone, limitMs), BASELINE),
    })),
    expectation,
    { limitMs: order.quickLimitMs, togetherMs: order.togetherMs, untilMs: now() + budgetMs * QUICK_TRIAL_SHARE, now },
  ));
}

/** One file's runs in its own isolated worktree, or why they could not decide, with what they had judged. */
async function runFile(
  input: MutationRun,
  file: FileMutants,
  text: string,
  quick: readonly QuickTest[],
  deadlineMs: number,
): Promise<FileRuns> {
  const { runners, expectation } = input;
  const owner = ownerOf(runners, file.path);
  const runner = owningRunner(runners, file.path);
  const tests = testsOf(input, owner);
  // A related-tests runner resolves the mutated file; one that runs exactly the files it is given runs the change's tests.
  const targets = mutationRunFiles(file.path, tests);
  const command = commandOver(runner, targets, longestRunOf(input, runner));
  if (!command.ok) return stopped(command.error);
  const budget: TaskMutationBudget = { deadlineMs, now: input.now, longestRunMs: command.value.timeoutMs };
  // Kept outside the worktree's own result: a worktree that cannot be removed takes no verdict with it.
  const finished: FileRuns[] = [];
  const ran = await inWorkspace(input, runner, file.path, async (workspace) => {
    const over = (formed: MatrixTestCommand): RunTaskFile => (variant, limitMs) => input.execute(workspace, shortenedTo(formed, limitMs), variant);
    const quickRuns = namesakesFirst(file.path, owner === null ? quick : []).map(({ command: test, limitMs }) => ({ run: over(test), limitMs }));
    const runs = await runFileMutantsQuickFirst({ quick: quickRuns, affected: over(command.value) }, file, text, expectation, budget);
    finished.push(runs);
    return runs;
  });
  return ran.ok ? ran.value : stopped(
    ran.error,
    finished.flatMap((runs) => runs.ok ? runs.value : runs.error.judged),
    finished.flatMap((runs) => runs.ok ? [] : runs.error.letLive),
  );
}

const ranInto = (cause: unknown): string => `the check failed while it ran: ${describeCause(cause)}`;

/** Every file's runs in turn, until one could not decide; the judged mutants of the files before it are kept. */
async function runFiles(
  input: MutationRun,
  files: readonly FileMutants[],
  texts: ReadonlyMap<string, string>,
  quick: readonly QuickTest[],
  deadlineMs: number,
): Promise<FileRuns> {
  const runs: TaskMutantRun[] = [];
  for (const file of files) {
    const text = texts.get(file.path);
    if (text === undefined) return stopped(`${file.path} holds a mutant but its text was not read`, runs);
    const ran = await runFile(input, file, text, quick, deadlineMs).catch((cause: unknown) => stopped(ranInto(cause)));
    if (!ran.ok) return failure({ ...ran.error, judged: [...runs, ...ran.error.judged] });
    runs.push(...ran.value);
  }
  return success(runs);
}

/**
 * The quick runs may count as invalid a mutant that another affected test would
 * kill. That matters only when no mutant is killed and none survives, so such a
 * result is never given on their word: the affected run is asked about them all.
 */
async function decide(input: MutationRun): Promise<TaskMutationResult> {
  const deadlineMs = input.now() + input.budgetMs;
  const planned = planChangedLines(input);
  if (!planned.ok) return taskMutationUnavailable(planned.error);
  const { base, selected, texts } = planned.value;
  const files = mutantsByFile(selected.mutants);
  const [firstFile] = files;
  const quick = firstFile === undefined ? success(NO_QUICK_TESTS) : await quickTests(input, base, firstFile.path);
  if (!quick.ok) return taskMutationUnavailable(quick.error);
  const { admitted, leftOut } = quick.value;
  const under = (tests: readonly QuickTest[]): Promise<FileRuns> => runFiles(input, files, texts, tests, deadlineMs);
  const first = await under(admitted);
  const onlyInvalid = first.ok && first.value.length > 0 && first.value.every(({ outcome }) => outcome === "invalid");
  const ran = onlyInvalid && admitted.length > 0 ? await under([]) : first;
  if (ran.ok) return taskMutationResultOf(ran.value, selected.candidates);
  const reason = [ran.error.reason, ...(leftOut.length === 0 ? [] : [`changed tests not asked first: ${leftOut.join(", ")}`])].join("; ");
  return taskMutationStopped({ ...ran.error, reason }, selected.mutants.length);
}

/**
 * Mutate the changed lines and run their tests. Never throws: whatever a step
 * throws is the `unavailable` result naming it. `execute` is `runOnce` in
 * production.
 */
export async function runChangedLineMutation(input: ChangedLineMutation, execute: ExecuteMatrixTest = runOnce): Promise<TaskMutationResult> {
  return faultAsUnavailable(() => decide({ ...input, execute }));
}

/** Run the Task mutation check for a Task that owes it. Never throws. */
export async function runTaskMutationCheck({ root, graph, duty, now }: TaskMutationRunInput): Promise<TaskMutationResult> {
  const { taskId, startSha, runners, mutable, tests, wave } = duty;
  if (startSha === null) return taskMutationUnavailable(`Task ${taskId} records no start_sha, so the lines it changed cannot be told`);
  return faultAsUnavailable(() => decide({
    root, subject: `Task ${taskId}`, base: startSha, runners, mutable, tests, expectation: graphAcceptanceExpectation(graph, wave), order: { kind: "affected-only" }, mutantCap: MUTANT_CAP_PER_TASK,
    longestRunMs: null, budgetMs: TASK_RECORD_CHECK_DEADLINE_MS, now, execute: runOnce,
  }));
}

async function faultAsUnavailable(run: () => Promise<TaskMutationResult>): Promise<TaskMutationResult> {
  try {
    return await run();
  } catch (cause) {
    return taskMutationUnavailable(ranInto(cause));
  }
}
