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
 *    The Change Gate first asks the quick changed tests (`MutationOrder`), then
 *    the tests that import the file (`direct-test-stage.ts`).
 *    The real workspace is only ever read. The read, the base and the run are
 *    the steps Owner Verification takes too (`mutation-run-steps.ts`).
 * 3. `taskMutationResultOf` tallies the runs.
 *
 * Each run of a mutant is limited by what the same tests took unmutated
 * (ADR-0172), and launches only while the time left before the deadline holds
 * its whole limit; the unmutated run gets what is left. Otherwise, and on every
 * fault outside the direct tests' runs, the result is `unavailable`, which never
 * blocks a stop. The direct tests' runs are bounded by their stage's own budget
 * instead, and one that faults is named and leaves its mutants to the affected
 * run. `runTaskMutationCheck` never throws.
 *
 * Steps 1 to 3 know no Task: `runChangedLineMutation` takes the base, the
 * files and the runners, and the Change Gate (ADR-0162) runs the same steps
 * over a diff that belongs to no TaskGraph.
 */

import { match, P } from "ts-pattern";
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
  refusalAlone,
  taskMutationResultOf,
  taskMutationStopped,
  taskMutationUnavailable,
  type FileMutants,
  type OwedTaskMutation,
  type StoppedMutation,
  type TaskMutantRun,
  type TaskMutationResult,
} from "../core/task-mutation-check";
import { fileRunnerOf, mutationAskers, testsRunAlone, type MutationAskers, type RunnableRunners } from "../core/toolchains";
import { changedHeadLines } from "../core/unified-diff";
import { frozenRedThenGreenEra } from "../core/proof-obligations";
import type { AffectedRunner, FileRunner } from "../core/verification-manifest";
import type { TaskGraph } from "../types";
import { describeCause } from "../utils/describe-cause";
import { worktreeVisibleLeafPaths } from "../utils/git-leaves";
import type { CanonicalRepositoryRoot } from "../utils/workspace-digest";
import { NO_MUTATION_EVIDENCE, repositoryCandidateTests, type FoundTest, type MutationEvidence } from "../core/direct-tests";
import { directTestStage, type DirectTests, type DirectTestStage } from "./direct-test-stage";
import { ownerAtBase, readRepositoryText, resolveWaveBase, runnerCommandWithin, runOnce, type ExecuteMatrixTest, type MatrixTestCommand, type RunTaskFile } from "./mutation-run-steps";
import { withMutationWorkspace, type MutationWorkspace, type OwnerVariant } from "./owner-mutation-workspace";
import { TASK_RECORD_CHECK_DEADLINE_MS } from "../core/task-record";

/** A quick test's run over a mutant, its limit, from how long it took unmutated, and the test file a kill is named after. */
export type QuickRun = Readonly<{ run: RunTaskFile; limitMs: number; path: string }>;

/** Asks the direct tests of a file about the mutants still open; each one killed, with the test that killed it. */
type AskDirectTests = (open: FileMutants) => ReturnType<DirectTestStage["ask"]>;

/** What bounds the runs: the instant they must end by, the clock, and the longest one execution may take. */
export type TaskMutationBudget = Readonly<{ deadlineMs: number; now: () => number; longestRunMs: number }>;

/** A file's mutants, all judged, or where judging them stopped. */
type FileRuns = DomainResult<readonly TaskMutantRun[], StoppedMutation>;

const stopped = (reason: string, judged: readonly TaskMutantRun[] = [], letLive: readonly TaskMutant[] = []): FileRuns => failure({ reason, judged, letLive });

const ranInto = (cause: unknown): string => `the check failed while it ran: ${describeCause(cause)}`;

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
    runs.push(match(outcome)
      .returnType<TaskMutantRun>()
      .with({ kind: "killed" }, () => ({ mutant, outcome: "killed", by: null }))
      .with({ kind: "survived" }, () => ({ mutant, outcome: "survived" }))
      .with({ kind: "invalid", why: "exit-unexplained" }, ({ exit }) => ({ mutant, outcome: "invalid", exit }))
      .with({ kind: "invalid", why: P.union("collection-broke", "ran-no-test") }, () => ({ mutant, outcome: "invalid", exit: null }))
      .exhaustive());
  }
  return success(runs);
}

/** Why a file was left undecided once an earlier one had ended the affected runs. */
const noAffectedRun = (path: string): string => `${path} got no affected run after that`;

/** The affected run's word on the mutants still open, if any. A throw is a stop, so it takes back nothing the shorter runs settled. */
async function askAffected(
  affected: RunTaskFile | null, path: string, open: NonEmpty<TaskMutant> | null, text: string, expectation: AcceptanceExpectation, budget: TaskMutationBudget,
): Promise<FileRuns> {
  if (open === null) return success([]);
  if (affected === null) return stopped(noAffectedRun(path));
  return runFileMutants(affected, { path, mutants: open }, text, expectation, budget).catch((cause: unknown) => stopped(ranInto(cause)));
}

/** What the quick runs say of one mutant together. `let-live` (it passed each of them) and `unanswered` (one was not asked, or gave no verdict) leave it to the whole affected run. */
type QuickAnswer =
  | Readonly<{ kind: "killed"; killer: QuickRun }>
  | Readonly<{ kind: "invalid" }>
  | Readonly<{ kind: "let-live" }>
  | Readonly<{ kind: "unanswered" }>;

/** What the quick runs settled of a file, the other mutants they let live, and the throw that ended them, if one did. */
type QuickAnswers = Readonly<{ settled: ReadonlyMap<TaskMutant, TaskMutantRun>; letLive: readonly TaskMutant[]; fault: string | null }>;

/** Ask the `quick` runs about each mutant in turn. A throw ends the asking, and takes back nothing they said before it. */
async function askQuick(quick: readonly QuickRun[], { mutants }: FileMutants, text: string, expectation: AcceptanceExpectation, budget: TaskMutationBudget): Promise<QuickAnswers> {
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
  try {
    for (const mutant of mutants) {
      match(await quickly(mutant, order))
        .with({ kind: "killed" }, ({ killer }) => {
          settled.set(mutant, { mutant, outcome: "killed", by: killer.path });
          order = [killer, ...order.filter((run) => run !== killer)];
        })
        .with({ kind: "invalid" }, () => { settled.set(mutant, { mutant, outcome: "invalid", exit: null }); })
        .with({ kind: "let-live" }, () => { letLive.push(mutant); })
        .with({ kind: "unanswered" }, () => undefined)
        .exhaustive();
    }
    return { settled, letLive, fault: null };
  } catch (cause) {
    return { settled, letLive, fault: ranInto(cause) };
  }
}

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
 * whose word is final. The first quick run over a mutant in this worktree may
 * take the longest one may: it can have a whole build to do, which the quick
 * limits, measured in a worktree already built, know nothing of.
 *
 * `direct` is asked about what the quick runs leave open, before that run is
 * (ADR-0208). Only a kill of its settles a mutant. A direct test gets no such
 * allowance: its trial has the trial's limit even when it is the first run here,
 * and one that a build cuts short leaves its mutants open.
 *
 * A quick run that throws stops the file there, as an affected run that throws
 * does, and what was settled before it is kept.
 *
 * `affected` is null once an earlier file could not be decided, for whatever
 * reason: the whole result is undecided by then, so it is not run again.
 */
export async function runFileMutantsQuickFirst(
  { quick, affected, direct }: Readonly<{ quick: readonly QuickRun[]; affected: RunTaskFile | null; direct?: AskDirectTests }>,
  file: FileMutants,
  text: string,
  expectation: AcceptanceExpectation,
  budget: TaskMutationBudget,
): Promise<FileRuns> {
  const answers = await askQuick(quick, file, text, expectation, budget);
  const settled = new Map(answers.settled);
  const inPlanOrder = (runs: readonly TaskMutantRun[]): readonly TaskMutantRun[] => {
    const judged = new Map([...settled, ...runs.map((run) => [run.mutant, run] as const)]);
    return file.mutants.flatMap((mutant) => judged.get(mutant) ?? []);
  };
  const stoppedAfter = (reason: string, runs: readonly TaskMutantRun[]): FileRuns => {
    const judged = inPlanOrder(runs);
    return stopped(reason, judged, answers.letLive.filter((mutant) => judged.every((run) => run.mutant !== mutant)));
  };
  if (answers.fault !== null) return stoppedAfter(answers.fault, []);
  const stillOpen = (): NonEmpty<TaskMutant> | null => nonEmpty(file.mutants.filter((mutant) => !settled.has(mutant)));
  const undirected = stillOpen();
  if (undirected !== null && direct !== undefined) {
    for (const [mutant, by] of await direct({ path: file.path, mutants: undirected })) settled.set(mutant, { mutant, outcome: "killed", by });
  }
  const wide = await askAffected(affected, file.path, stillOpen(), text, expectation, budget);
  return wide.ok ? success(inPlanOrder(wide.value)) : stoppedAfter(wide.error.reason, wide.error.judged);
}

/** One changed test file, run alone and unmutated for `limitMs` at most, and what stands for it once it is admitted, given how long that took. */
export type QuickCandidate<T> = Readonly<{ path: string; runAlone: (limitMs: number) => Promise<MatrixTestRun>; use: (unmutatedMs: number) => T }>;

/** A test that is not asked first, and why. `deferred`: only time kept it out, so nothing it did says it may not be asked later. */
export type LeftOutTest = Readonly<{ path: string; reason: string; deferred: boolean }>;

/** The tests to ask first, fastest first, and each other one. */
export type QuickTests<T> = Readonly<{ admitted: readonly T[]; leftOut: readonly LeftOutTest[] }>;

/**
 * A trial of the first round may take this share of the limit, so a few slow
 * tests cannot use up the time of the many fast ones. It holds for the first
 * run in the worktree too: a trial that a build cuts short defers a test, and
 * decides no mutant.
 */
const FIRST_ROUND_SHARE = 1 / 6;

/** A candidate no trial has answered yet: none was made, or it was still running at the last one's limit. */
type Open<T> = Readonly<{ candidate: QuickCandidate<T>; state: Readonly<{ kind: "untried" }> | Readonly<{ kind: "outlasted"; limitMs: number }> }>;

/** An open candidate, left out. One that never got `wholeLimitMs` says so, and only time keeps it out. */
function leftOpen<T>({ candidate: { path }, state }: Open<T>, wholeLimitMs: number): LeftOutTest {
  if (state.kind === "untried") return { path, reason: "no time to try it alone", deferred: true };
  const deferred = state.limitMs < wholeLimitMs;
  return { path, reason: `still running alone after ${state.limitMs} ms${deferred ? ", and no time to try it longer" : ""}`, deferred };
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
  const leftOut: LeftOutTest[] = [];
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
      const refusal = refusalAlone(run, roundLimitMs, expectation);
      if (refusal === null) passed.push({ path, use, elapsedMs: now() - started });
      else leftOut.push({ path, reason: refusal, deferred: false });
    }
    return [...unreached, ...slow];
  };
  const started = now();
  const untried = candidates.map((candidate): Open<T> => ({ candidate, state: { kind: "untried" } }));
  const afterFirst = await round(untried, Math.ceil(limitMs * FIRST_ROUND_SHARE), started + (untilMs - started) / 2);
  const unanswered = await round(afterFirst, limitMs, untilMs);
  leftOut.push(...unanswered.map((open) => leftOpen(open, limitMs)));
  const admitted: T[] = [];
  let totalMs = 0;
  for (const { path, use, elapsedMs } of passed.toSorted((left, right) => left.elapsedMs - right.elapsedMs)) {
    totalMs += elapsedMs;
    if (totalMs <= togetherMs) admitted.push(use(elapsedMs));
    else leftOut.push({ path, reason: `faster ones fill the ${togetherMs} ms`, deferred: true });
  }
  return { admitted, leftOut };
}

/**
 * Which tests meet a mutant first. `quick-tests-first` asks the changed test
 * files that pass alone within `quickLimitMs` and fit in `togetherMs`
 * (`admitQuickTests`) before the whole affected run, which holds the others.
 * `fileRunner` runs each of them, in the affected runner's `cwd`, and each of
 * the `direct` tests, which are asked after them (ADR-0208). Which tests those
 * are, and which files' mutants meet them, `testsRunAlone` and `mutationAskers`
 * decide: a file of another toolchain goes straight to its own runner (ADR-0207).
 */
export type MutationOrder = Readonly<{ kind: "affected-only" }> | QuickTestsFirst;

type QuickTestsFirst = Readonly<{
  kind: "quick-tests-first";
  fileRunner: FileRunner;
  quickLimitMs: number;
  togetherMs: number;
  direct: DirectTests;
  /**
   * `"separate"` (default, Change Gate per ADR-0208) pauses the outer mutation
   * clock while direct tests run; `"shared"` (Task Mutation Check, loom#620)
   * bounds direct tests by the outer deadline and counts their time against it.
   */
  directBudget?: "separate" | "shared";
}>;

/** What runs one test file alone: `fileRunner`, from where the affected runner runs. */
const aloneRunner = (fileRunner: FileRunner, { cwd }: AffectedRunner): AffectedRunner => ({ ...fileRunner, cwd });

/** A run's result, and what the test files that were run alone said on the way to it. */
export type ChangedLineAnswer = Readonly<{ result: TaskMutationResult; evidence: MutationEvidence }>;

const unavailable = (reason: string): ChangedLineAnswer => ({ result: taskMutationUnavailable(reason), evidence: NO_MUTATION_EVIDENCE });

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
  graph: Pick<TaskGraph, "tasks" | "acceptance_contracts" | "verification_manifest">;
  duty: OwedTaskMutation;
  now: () => number;
}>;

/** Optional ports for `runTaskMutationCheck`: production uses `runOnce` and Git worktree listing. */
export type TaskMutationRunPorts = Readonly<{
  execute?: ExecuteMatrixTest;
  listTree?: (root: CanonicalRepositoryRoot) => readonly string[];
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

/**
 * The changed tests, the one with the most changed lines first. Their trials
 * may run out of time, and a test that only follows a renamed identifier seldom
 * kills a mutant. A test file at a new path counts whole, a moved one too.
 */
function mostWrittenFirst(root: CanonicalRepositoryRoot, base: string, tests: readonly string[]): DomainResult<readonly string[], string> {
  const written: { path: string; lines: number }[] = [];
  for (const path of tests) {
    const changed = changedTextOf(root, base, path);
    if (!changed.ok) return changed;
    written.push({ path, lines: changed.value?.changedLines.size ?? 0 });
  }
  return success(written.toSorted((left, right) => right.lines - left.lines).map(({ path }) => path));
}

/** The most one run of `runner` may take. */
const longestRunOf = ({ longestRunMs }: ChangedLineMutation, runner: AffectedRunner): number => longestRunMs ?? runner.timeoutMs;

/** Those of the `changed` tests that are asked first, each as the command that runs it over a mutant. */
async function quickTests(
  input: MutationRun, order: QuickTestsFirst, changed: readonly string[], base: string, anyFile: string,
): Promise<DomainResult<QuickTests<QuickTest>, string>> {
  const { runners: { affectedRunner: runner }, expectation, budgetMs, now, execute } = input;
  if (changed.length === 0) return success({ admitted: [], leftOut: [] });
  const longestRunMs = longestRunOf(input, runner);
  const ordered = mostWrittenFirst(input.root, base, changed);
  if (!ordered.ok) return ordered;
  const alongside = aloneRunner(order.fileRunner, runner);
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

/** What a step runs alone: the changed tests asked first, the direct tests' stage asked next, what runs each of the stage's tests, and whether the outer clock pauses during the direct stage. */
type AloneRuns = Readonly<{ quick: readonly QuickTest[]; stage: DirectTestStage; runner: AffectedRunner; pauseOuterClock: boolean }>;

/** One file's place in the step: who may be asked about it, how many after it may ask the direct tests, whether the affected run may still be asked, and the step's end. */
type FileStep = Readonly<{ file: FileMutants; text: string; askers: MutationAskers<AloneRuns>; filesToCome: number; mayAskAffected: boolean; deadlineMs: number }>;

/** One file's runs in its own isolated worktree, or why they could not decide, with what they had judged. */
async function runFile(input: MutationRun, { file, text, askers, filesToCome, mayAskAffected, deadlineMs }: FileStep): Promise<FileRuns> {
  const { runner, tests } = askers;
  const alone = askers.kind === "primary" ? askers.alone : null;
  // A related-tests runner resolves the mutated file; one that runs exactly the files it is given runs the change's tests.
  const targets = mutationRunFiles(file.path, tests);
  const command = commandOver(runner, targets, longestRunOf(input, runner));
  if (!command.ok) return stopped(command.error);
  const budget: TaskMutationBudget = { deadlineMs, now: input.now, longestRunMs: command.value.timeoutMs };
  // Kept outside the worktree's own result: a worktree that cannot be removed takes no verdict with it.
  const finished: FileRuns[] = [];
  const ran = await inWorkspace(input, runner, file.path, async (workspace) => {
    const over = (formed: MatrixTestCommand): RunTaskFile => (variant, limitMs) => input.execute(workspace, shortenedTo(formed, limitMs), variant);
    const quick = namesakesFirst(file.path, alone?.quick ?? []).map(({ path, command: test, limitMs }) => ({ path, run: over(test), limitMs }));
    const direct = alone === null ? undefined : (open: FileMutants) => alone.stage.ask({
      file: open,
      text,
      filesToCome,
      launch: (test) => {
        const formed = commandOver(alone.runner, [test], longestRunOf(input, runner));
        return formed.ok ? success(over(formed.value)) : formed;
      },
    });
    const affected = mayAskAffected ? over(command.value) : null;
    const runs = await runFileMutantsQuickFirst({ quick, affected, direct }, file, text, input.expectation, budget);
    finished.push(runs);
    return runs;
  });
  return ran.ok ? ran.value : stopped(
    ran.error,
    finished.flatMap((runs) => runs.ok ? runs.value : runs.error.judged),
    finished.flatMap((runs) => runs.ok ? [] : runs.error.letLive),
  );
}

/**
 * Every file's runs in turn. One that could not decide leaves the whole result
 * undecided, and every judged mutant is kept. The `primary` files after it still
 * meet the tests that are run alone, so the result says more, but no affected
 * run. An `owner-only` file has only that run to ask, so it is not run at all
 * then, and the reason names it.
 */
async function runFiles(
  input: MutationRun, files: readonly FileMutants[], texts: ReadonlyMap<string, string>, alone: AloneRuns | null, deadlineMs: number,
): Promise<FileRuns> {
  const runs: TaskMutantRun[] = [];
  const stops: StoppedMutation[] = [];
  const planned = files.map((file) => ({ file, askers: mutationAskers(input.runners, input.tests, alone, file.path) }));
  for (const [index, { file, askers }] of planned.entries()) {
    const mayAskAffected = stops.length === 0;
    if (!mayAskAffected && askers.kind === "owner-only") {
      stops.push({ reason: noAffectedRun(file.path), judged: [], letLive: [] });
      continue;
    }
    const text = texts.get(file.path);
    const filesToCome = planned.slice(index + 1).filter((later) => later.askers.kind === "primary").length;
    const ran = text === undefined
      ? stopped(`${file.path} holds a mutant but its text was not read`)
      : await runFile(input, { file, text, askers, filesToCome, mayAskAffected, deadlineMs }).catch((cause: unknown) => stopped(ranInto(cause)));
    runs.push(...(ran.ok ? ran.value : ran.error.judged));
    if (!ran.ok) stops.push(ran.error);
  }
  return stops.length === 0 ? success(runs) : stopped(stops.map(({ reason }) => reason).join("; "), runs, stops.flatMap(({ letLive }) => letLive));
}

/**
 * What the step runs alone, and the changed tests it does not ask first; null
 * when its order asks no test alone. The direct tests are those the affected
 * run found, and the changed ones that only time kept from being asked first.
 * Another toolchain's test is left out before both, so it takes no place of a
 * file's.
 */
async function aloneRuns(
  input: MutationRun, base: string, anyFile: string, deadlineMs: number,
): Promise<DomainResult<AloneRuns & Readonly<{ leftOut: readonly LeftOutTest[] }> | null, string>> {
  const { order, runners, root, expectation, now } = input;
  if (order.kind === "affected-only") return success(null);
  const { affectedRunner } = runners;
  const own = testsRunAlone(runners, { changed: input.tests, found: order.direct.found });
  const tried = await quickTests(input, order, own.changed, base, anyFile);
  if (!tried.ok) return tried;
  const { admitted, leftOut } = tried.value;
  const found = [...own.found, ...leftOut.flatMap(({ path, deferred }) => deferred ? [{ path, tookMs: null }] : [])];
  const sharesBudget = order.directBudget === "shared";
  return success({
    quick: admitted,
    leftOut,
    pauseOuterClock: !sharesBudget,
    stage: directTestStage({
      direct: { ...order.direct, found },
      expectation,
      longestRunMs: longestRunOf(input, affectedRunner),
      now,
      read: (path) => readRepositoryText(root, path),
      ...(sharesBudget ? { deadlineMs } : {}),
    }),
    runner: aloneRunner(order.fileRunner, affectedRunner),
  });
}

/**
 * The quick runs may count as invalid a mutant that another affected test would
 * kill. That matters only when no mutant is killed and none survives, so such a
 * result is never given on their word: the affected run is asked about them all.
 *
 * When `directBudget` is `"separate"` (default, ADR-0208), the outer clock
 * stands still while the direct tests are asked, so they take no time from the
 * affected run; when `"shared"` (loom#620), they share the outer deadline.
 */
async function decide(input: MutationRun): Promise<ChangedLineAnswer> {
  const deadlineMs = input.now() + input.budgetMs;
  const planned = planChangedLines(input);
  if (!planned.ok) return unavailable(planned.error);
  const { base, selected, texts } = planned.value;
  const files = mutantsByFile(selected.mutants);
  const [firstFile] = files;
  if (firstFile === undefined) return { result: taskMutationResultOf([], selected.candidates), evidence: NO_MUTATION_EVIDENCE };
  const formed = await aloneRuns(input, base, firstFile.path, deadlineMs);
  if (!formed.ok) return unavailable(formed.error);
  const alone = formed.value;
  const leftOut = alone?.leftOut ?? [];
  const outsideStage: MutationRun = alone?.pauseOuterClock === true
    ? { ...input, now: () => input.now() - alone.stage.spentMs() }
    : input;
  const under = (runs: AloneRuns | null): Promise<FileRuns> => runFiles(outsideStage, files, texts, runs, deadlineMs);
  const first = await under(alone);
  const onlyInvalid = first.ok && first.value.every(({ outcome }) => outcome === "invalid");
  const ran = onlyInvalid && alone !== null && alone.quick.length > 0 ? await under({ ...alone, quick: [] }) : first;
  const answer = (result: TaskMutationResult, runs: readonly TaskMutantRun[]): ChangedLineAnswer => ({
    result,
    evidence: {
      kills: runs.flatMap((run) => run.outcome === "killed" && run.by !== null ? [{ by: run.by, mutant: run.mutant }] : []),
      notAsked: alone?.stage.notAsked() ?? [],
    },
  });
  if (ran.ok) return answer(taskMutationResultOf(ran.value, selected.candidates), ran.value);
  const reason = [ran.error.reason, ...(leftOut.length === 0 ? [] : [`changed tests not asked first: ${leftOut.map(({ path, reason: why }) => `${path} (${why})`).join(", ")}`])].join("; ");
  return answer(taskMutationStopped({ ...ran.error, reason }, selected.mutants.length), ran.error.judged);
}

/**
 * Mutate the changed lines and run their tests. Never throws: whatever a step
 * throws is the `unavailable` result naming it. `execute` is `runOnce` in
 * production.
 */
export async function runChangedLineMutation(input: ChangedLineMutation, execute: ExecuteMatrixTest = runOnce): Promise<ChangedLineAnswer> {
  return faultAsUnavailable(() => decide({ ...input, execute }));
}

/** How long one test file may run alone unmutated during a Task mutation check (loom#620). */
const TASK_MUTATION_TEST_ALONE_LIMIT_MS = 60_000;
/** How long admitted Task tests may take together unmutated before extra ones defer to the direct/affected stages. */
const TASK_MUTATION_TOGETHER_LIMIT_MS = 120_000;
/** Share of the 480 s Task mutation budget direct-importing tests may spend before falling back to the affected runner. */
const TASK_MUTATION_DIRECT_BUDGET_MS = 120_000;
/** Cap on direct-importing tests asked per mutated file during a Task mutation check. */
const TASK_MUTATION_DIRECT_PER_FILE = 12;

function taskCandidateTests(
  root: CanonicalRepositoryRoot,
  graph: TaskMutationRunInput["graph"],
  duty: OwedTaskMutation,
  listTree: (root: CanonicalRepositoryRoot) => readonly string[],
): readonly FoundTest[] {
  const era = frozenRedThenGreenEra(graph.verification_manifest);
  if (era.kind === "not-owed") return [];
  try {
    return repositoryCandidateTests(listTree(root), duty.runners, era.testFiles, duty.tests);
  } catch (cause) {
    process.stderr.write(`loom(mutation-check): skipping direct-import discovery for ${duty.taskId}: ${describeCause(cause)}\n`);
    return [];
  }
}

function taskMutationOrder(
  root: CanonicalRepositoryRoot,
  graph: TaskMutationRunInput["graph"],
  duty: OwedTaskMutation,
  listTree: (root: CanonicalRepositoryRoot) => readonly string[],
): MutationOrder {
  const fileRunner = fileRunnerOf(duty.runners.affectedRunner, graph.verification_manifest?.acceptanceRunner);
  const quickLimitMs = Math.min(TASK_MUTATION_TEST_ALONE_LIMIT_MS, fileRunner.timeoutMs);
  const togetherMs = Math.min(TASK_MUTATION_TOGETHER_LIMIT_MS, duty.runners.affectedRunner.timeoutMs);
  return Object.freeze({
    kind: "quick-tests-first",
    fileRunner,
    quickLimitMs,
    togetherMs,
    directBudget: "shared",
    direct: Object.freeze({
      found: taskCandidateTests(root, graph, duty, listTree),
      trialLimitMs: quickLimitMs,
      budgetMs: TASK_MUTATION_DIRECT_BUDGET_MS,
      perFile: TASK_MUTATION_DIRECT_PER_FILE,
    }),
  });
}

/** Run the Task mutation check for a Task that owes it, prioritizing declared and direct-importing tests before the full affected run (loom#620). Never throws. */
export async function runTaskMutationCheck(
  { root, graph, duty, now }: TaskMutationRunInput,
  ports: TaskMutationRunPorts = {},
): Promise<TaskMutationResult> {
  const { taskId, startSha, runners, mutable, tests, wave } = duty;
  if (startSha === null) return taskMutationUnavailable(`Task ${taskId} records no start_sha, so the lines it changed cannot be told`);
  const execute = ports.execute ?? runOnce;
  const listTree = ports.listTree ?? ((at) => worktreeVisibleLeafPaths(at, "."));
  const order = taskMutationOrder(root, graph, duty, listTree);
  const { result, evidence } = await faultAsUnavailable(() => decide({
    root, subject: `Task ${taskId}`, base: startSha, runners, mutable, tests, expectation: graphAcceptanceExpectation(graph, wave), order, mutantCap: MUTANT_CAP_PER_TASK,
    longestRunMs: null, budgetMs: TASK_RECORD_CHECK_DEADLINE_MS, now, execute,
  }));
  if (evidence.notAsked.length > 0) {
    process.stderr.write(`loom(mutation-check): direct tests not asked for ${taskId}: ${evidence.notAsked.join("; ")}\n`);
  }
  return result;
}

async function faultAsUnavailable(run: () => Promise<ChangedLineAnswer>): Promise<ChangedLineAnswer> {
  try {
    return await run();
  } catch (cause) {
    return unavailable(ranInto(cause));
  }
}
