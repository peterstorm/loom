/**
 * The mutation step's stage between the changed tests and the whole affected
 * run (ADR-0208): the tests that import a mutated file (`core/direct-tests.ts`),
 * each alone, are asked about the mutants the changed tests left open.
 *
 * - A test is tried unmutated first. One that does not pass alone within the
 *   trial's limit would seem to kill every mutant, so it is never asked.
 * - Only a kill settles a mutant. One that a test lets live, keeps from loading
 *   or gives no answer about stays open, and the whole affected run decides it.
 * - The stage has its own time, shared between the changed files, and launches
 *   a run only while what is left holds its whole limit. `spentMs` lets the
 *   caller stop its own clock meanwhile, so the whole affected run loses none.
 */

import { match } from "ts-pattern";
import type { AcceptanceExpectation } from "../core/acceptance-contract";
import { directTestFinder, type FoundTest } from "../core/direct-tests";
import type { DomainResult } from "../core/orchestration-contract/identity";
import { applyMutant, mutantLimitMs, type TaskMutant } from "../core/owner-verification/mutation-plan";
import type { MatrixTestRun, ReadModule } from "../core/owner-verification/types";
import { classifyTaskBaseline, classifyTaskMutantRun, type FileMutants } from "../core/task-mutation-check";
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
}>;

export type DirectTestStage = Readonly<{
  /** The mutants of `file` a direct test kills, each with that test. `launch` forms a test's run in the file's worktree. */
  ask: (file: FileMutants, text: string, launch: (test: string) => DomainResult<RunTaskFile, string>) => Promise<ReadonlyMap<TaskMutant, string>>;
  spentMs: () => number;
  /** Every test that could not be asked, or not about every open mutant, with why. */
  notAsked: () => readonly string[];
}>;

/** What one stage needs besides the mutants. */
type StageInput = Readonly<{
  /** Null asks no test. */
  direct: DirectTests | null;
  /** The files that hold a mutant, in the order they are asked about. */
  files: readonly string[];
  expectation: AcceptanceExpectation;
  longestRunMs: number;
  now: () => number;
  read: ReadModule;
}>;

const NO_STAGE: DirectTestStage = Object.freeze({ ask: async () => new Map(), spentMs: () => 0, notAsked: () => [] });

/** Why a test may not be asked about a mutant after `run`, its unmutated run alone, or null when it passed. The changed tests are admitted by it too. */
export function refusalAlone(run: MatrixTestRun, limitMs: number, expectation: AcceptanceExpectation): string | null {
  if (run.kind === "timed-out") return `still running alone after ${limitMs} ms`;
  return match(classifyTaskBaseline(run, expectation))
    .with({ kind: "green" }, () => null)
    .with({ kind: "red" }, () => "fails alone")
    .with({ kind: "untested" }, () => "runs no test alone")
    .with({ kind: "unobservable" }, ({ reason }) => reason)
    .exhaustive();
}

/** What one test said: the mutants it killed, and why it was not asked about them all, or null when it was. */
type TestAnswer = Readonly<{ killed: readonly TaskMutant[]; refusal: string | null }>;

const refused = (refusal: string): TestAnswer => ({ killed: [], refusal });

export function directTestStage({ direct, files, expectation, longestRunMs, now, read }: StageInput): DirectTestStage {
  if (direct === null) return NO_STAGE;
  const { found, trialLimitMs, budgetMs, perFile } = direct;
  const testsOf = directTestFinder(found, read);
  const notAsked: string[] = [];
  let spentMs = 0;

  /** Try one test alone, then ask it about each open mutant, all before `untilMs`. */
  const askTest = async (run: RunTaskFile, open: readonly TaskMutant[], text: string, untilMs: number): Promise<TestAnswer> => {
    const started = now();
    if (untilMs - started < trialLimitMs) return refused("no time left to try it alone");
    const refusal = refusalAlone(await run({ kind: "baseline" }, trialLimitMs), trialLimitMs, expectation);
    if (refusal !== null) return refused(refusal);
    const limitMs = mutantLimitMs({ unmutatedMs: now() - started, longestRunMs });
    const killed: TaskMutant[] = [];
    for (const [asked, mutant] of open.entries()) {
      if (untilMs - now() < limitMs) return { killed, refusal: `no time left to ask it about ${open.length - asked} mutant(s)` };
      const outcome = classifyTaskMutantRun(await run({ kind: "mutant", text: applyMutant(text, mutant) }, limitMs), expectation);
      if (outcome.kind === "killed") killed.push(mutant);
    }
    return { killed, refusal: null };
  };

  const askAll: DirectTestStage["ask"] = async ({ path, mutants }, text, launch) => {
    const untilMs = now() + (budgetMs - spentMs) / Math.max(files.length - files.indexOf(path), 1);
    const killers = new Map<TaskMutant, string>();
    const open = (): readonly TaskMutant[] => mutants.filter((mutant) => !killers.has(mutant));
    const tests = testsOf(path);
    for (const test of tests.slice(0, perFile)) {
      if (open().length === 0) return killers;
      const run = launch(test);
      const { killed, refusal } = run.ok ? await askTest(run.value, open(), text, untilMs) : refused(run.error);
      for (const mutant of killed) killers.set(mutant, test);
      if (refusal !== null) notAsked.push(`${test} (${refusal})`);
    }
    if (open().length > 0 && tests.length > perFile) notAsked.push(`${tests.length - perFile} more of ${path} (one file gets ${perFile})`);
    return killers;
  };

  return Object.freeze({
    ask: async (file, text, launch) => {
      const started = now();
      try {
        return await askAll(file, text, launch);
      } finally {
        spentMs += now() - started;
      }
    },
    spentMs: () => spentMs,
    notAsked: () => [...new Set(notAsked)],
  });
}
