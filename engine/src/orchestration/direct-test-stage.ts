/**
 * The mutation step's stage between the changed tests and the whole affected
 * run (ADR-0208): the tests that import a mutated file (`core/direct-tests.ts`),
 * each alone, are asked about the mutants the changed tests left open.
 *
 * - A test is tried unmutated first. One that does not pass alone within the
 *   trial's limit would seem to kill every mutant, so it is never asked.
 * - Only a test that fails settles a mutant. One that a test lets live, keeps
 *   from loading or gives no answer about stays open, and the whole affected
 *   run decides it. So does one whose run was stopped: the whole run has a
 *   longer limit, and the mutant may pass within that.
 * - The stage has its own time, in turns between the changed files (`fileTurn`),
 *   and launches a run only while what is left holds its whole limit. `spentMs`
 *   lets the caller stop its own clock meanwhile, so the whole affected run
 *   loses none.
 */

import type { AcceptanceExpectation } from "../core/acceptance-contract";
import { directTestFinder, fileTurn, mayStart, type FileTurn, type FoundTest } from "../core/direct-tests";
import type { DomainResult } from "../core/orchestration-contract/identity";
import { applyMutant, mutantLimitMs, type TaskMutant } from "../core/owner-verification/mutation-plan";
import { describeStoppedRun, isStoppedRun } from "../core/owner-verification/outcome";
import type { ReadModule } from "../core/owner-verification/types";
import { classifyTaskMutantRun, refusalAlone, type FileMutants } from "../core/task-mutation-check";
import { describeCause } from "../utils/describe-cause";
import type { RunTaskFile } from "./mutation-run-steps";

/** Which tests may be asked, and what bounds asking them. */
export type DirectTests = Readonly<{
  /** The tests the affected-tests step's run found by itself. */
  found: readonly FoundTest[];
  /** How long one test may take alone, unmutated. */
  trialLimitMs: number;
  /** How long the stage may take over all the changed files together. */
  budgetMs: number;
  /** How many tests one file gets at most: a file that most tests import has hundreds. */
  perFile: number;
  /**
   * When true, time spent in this stage counts against the caller's outer
   * mutation budget rather than pausing it (Task Mutation Check, loom#620,
   * stays inside its 480 s wall-clock deadline; Change Gate leaves this false
   * per ADR-0208).
   */
  countsAgainstBudget?: boolean;
}>;

/** One file's question: its open mutants, its text, how many files may still ask after it, an optional outer deadline cap, and what forms a test's run in its worktree. */
export type DirectQuestion = Readonly<{
  file: FileMutants;
  text: string;
  filesToCome: number;
  deadlineMs?: number;
  launch: (test: string) => DomainResult<RunTaskFile, string>;
}>;

export type DirectTestStage = Readonly<{
  /** The mutants of the file a direct test kills, each with that test. */
  ask: (question: DirectQuestion) => Promise<ReadonlyMap<TaskMutant, string>>;
  spentMs: () => number;
  /** Every reason a test was not asked, or not about every open mutant, or its answer not counted. */
  notAsked: () => readonly string[];
}>;

/** What one stage needs besides the mutants. */
type StageInput = Readonly<{
  direct: DirectTests;
  expectation: AcceptanceExpectation;
  longestRunMs: number;
  now: () => number;
  read: ReadModule;
}>;

const placeOf = ({ path, line, column }: TaskMutant): string => `${path}:${line}:${column}`;

/** One test's turn at a file: how it runs, the mutants still open, and where each one it kills goes, as it comes, so a later throw takes none back. */
type TestTurn = Readonly<{ run: RunTaskFile; open: readonly TaskMutant[]; text: string; turn: FileTurn; settle: (mutant: TaskMutant) => void }>;

/** Try one test alone, then ask it about each open mutant. Returns what it could not say, and why. */
async function askTest({ run, open, text, turn, settle }: TestTurn, { direct: { trialLimitMs }, expectation, longestRunMs, now }: StageInput): Promise<readonly string[]> {
  const started = now();
  if (!mayStart(turn, { nowMs: started, limitMs: trialLimitMs, owed: false })) return ["no time left to try it alone"];
  const refusal = refusalAlone(await run({ kind: "baseline" }, trialLimitMs), trialLimitMs, expectation);
  if (refusal !== null) return [refusal];
  const limitMs = mutantLimitMs({ unmutatedMs: now() - started, longestRunMs });
  const stops = new Map<string, readonly string[]>();
  const stopTexts = (): readonly string[] => [...stops].map(([why, places]) => `${why} over ${places.join(", ")}`);
  for (const [asked, mutant] of open.entries()) {
    if (!mayStart(turn, { nowMs: now(), limitMs, owed: asked === 0 })) return [...stopTexts(), `no time left to ask it about ${open.length - asked} mutant(s)`];
    const answer = await run({ kind: "mutant", text: applyMutant(text, mutant) }, limitMs);
    if (isStoppedRun(answer)) {
      const why = answer.kind === "timed-out" ? `still running after ${limitMs} ms` : describeStoppedRun(answer);
      stops.set(why, [...(stops.get(why) ?? []), placeOf(mutant)]);
    } else if (classifyTaskMutantRun(answer, expectation).kind === "killed") settle(mutant);
  }
  return stopTexts();
}

export function directTestStage(input: StageInput): DirectTestStage {
  const { direct: { found, budgetMs, perFile }, now, read } = input;
  const testsOf = directTestFinder(found, read);
  const notAsked: string[] = [];
  let spentMs = 0;

  const askAll = async ({ file: { path, mutants }, text, filesToCome, launch }: DirectQuestion, stageEndsMs: number): Promise<ReadonlyMap<TaskMutant, string>> => {
    const killers = new Map<TaskMutant, string>();
    const open = (): readonly TaskMutant[] => mutants.filter((mutant) => !killers.has(mutant));
    const { tests, unread } = testsOf(path);
    // The turn starts once the tests are found, so looking for them takes no file's turn away.
    const turn = fileTurn(now(), stageEndsMs, filesToCome);
    for (const test of tests.slice(0, perFile)) {
      if (open().length === 0) return killers;
      const run = launch(test);
      const unsaid = run.ok
        ? await askTest({ run: run.value, open: open(), text, turn, settle: (mutant) => { killers.set(mutant, test); } }, input)
          .catch((cause: unknown) => [`its run failed: ${describeCause(cause)}`])
        : [run.error];
      notAsked.push(...unsaid.map((why) => `${test} (${why})`));
    }
    if (open().length === 0) return killers;
    if (tests.length === 0) notAsked.push(`none of the ${found.length} test file(s) that may be asked imports ${path}`);
    if (tests.length > perFile) notAsked.push(`${tests.length - perFile} more of ${path} (one file gets ${perFile})`);
    notAsked.push(...unread);
    return killers;
  };

  return Object.freeze({
    ask: async (question) => {
      const started = now();
      const stageEnds = started + budgetMs - spentMs;
      const boundedEnds = question.deadlineMs === undefined ? stageEnds : Math.min(stageEnds, question.deadlineMs);
      try {
        return await askAll(question, boundedEnds);
      } finally {
        spentMs += now() - started;
      }
    },
    spentMs: () => spentMs,
    notAsked: () => [...new Set(notAsked)],
  });
}
