/**
 * How a contract's acceptance tests move from Wave to Wave (loom#278).
 *
 * A gate refuses a red acceptance test only once its Requirements are due, so
 * until then a test may stay red, or turn red again, without anyone being
 * told. Every completed gate archives what it observed, due or not: the trend
 * is read from there and nothing new is recorded. It never blocks. Pure.
 */

import type { NonEmpty } from "../orchestration-contract";
import type { AcceptanceReportFacts } from "./gate";
import { freeze, nonEmpty } from "./kernel";
import type { AcceptanceContract, ContractTaskView } from "./model";
import { coveredAnchors, dueWaves } from "./tasks";

/** What one completed Wave Gate observed of the acceptance files. */
export type GateAcceptanceFacts = Readonly<{ wave: number; facts: readonly AcceptanceReportFacts[] }>;

/** Acceptance tests that passed at the last gate that ran them and no longer do. */
export type AcceptanceRegression = Readonly<{ passedAt: number; testcases: NonEmpty<Readonly<{ file: string; name: string }>> }>;

/** One contract's acceptance tests at one completed gate. */
export type AcceptanceStanding = Readonly<{
  wave: number;
  passing: number;
  total: number;
  regression: AcceptanceRegression | null;
}>;

type ObservedTest = Readonly<{ file: string; name: string; passed: boolean }>;

const testKey = ({ file, name }: Readonly<{ file: string; name: string }>): string => JSON.stringify([file, name]);

/** Each collected test of the contract's files, once: passed when any check's report shows it passing, as the gate judges it. */
function observedTests({ acceptance }: Pick<AcceptanceContract, "acceptance">, facts: readonly AcceptanceReportFacts[]): ReadonlyMap<string, ObservedTest> {
  const paths = new Set(acceptance.map(({ path }) => path));
  const tests = facts
    .flatMap((fact) => fact.kind === "projected" ? fact.testcases : [])
    .filter(({ file, collectionError }) => paths.has(file) && !collectionError);
  const passed = new Set(tests.filter(({ outcome }) => outcome === "passed").map(testKey));
  return new Map(tests.map((test) => [testKey(test), { file: test.file, name: test.name, passed: passed.has(testKey(test)) }]));
}

function regressionSince(previous: Readonly<{ wave: number; tests: ReadonlyMap<string, ObservedTest> }> | undefined, now: ReadonlyMap<string, ObservedTest>): AcceptanceRegression | null {
  if (previous === undefined) return null;
  const testcases = nonEmpty([...now]
    .filter(([key, { passed }]) => !passed && previous.tests.get(key)?.passed === true)
    .map(([, { file, name }]) => freeze({ file, name })));
  return testcases === null ? null : freeze({ passedAt: previous.wave, testcases });
}

/**
 * The contract's standing at every gate that ran any of its tests, in the
 * order of `gates`. Each is compared with the one before it; a test only one
 * of the two ran (a Contract Revision renamed it) is no regression.
 */
export function acceptanceTrend(
  contract: Pick<AcceptanceContract, "acceptance">,
  gates: readonly GateAcceptanceFacts[],
): readonly AcceptanceStanding[] {
  const observed = gates
    .map(({ wave, facts }) => ({ wave, tests: observedTests(contract, facts) }))
    .filter(({ tests }) => tests.size > 0);
  return Object.freeze(observed.map(({ wave, tests }, index) => freeze({
    wave,
    passing: [...tests.values()].filter(({ passed }) => passed).length,
    total: tests.size,
    regression: regressionSince(observed[index - 1], tests),
  })));
}

/** The operator line of one standing. */
export function renderAcceptanceStanding({ wave, passing, total, regression }: AcceptanceStanding): string {
  const standing = `${passing} of ${total} acceptance tests pass at Wave ${wave}`;
  return regression === null
    ? standing
    : `${standing}; passed at Wave ${regression.passedAt} and no longer do: ` +
      regression.testcases.map(({ file, name }) => `${file} › ${name}`).join("; ");
}

/** A Task as the window reads it: its claims, and the Requirements it only contributes to. */
export type AcceptanceWindowTask = ContractTaskView & Readonly<{ spec_contributions?: readonly string[] }>;

/** The Wave whose Tasks first build toward a contract, and the first Wave whose gate requires any of its tests to pass. */
export type AcceptanceWindow = Readonly<{ builtFrom: number; judgedFrom: number }>;

/** The contract's window, or null while nobody claims a Requirement it covers. */
export function acceptanceWindow(contract: AcceptanceContract, tasks: readonly AcceptanceWindowTask[]): AcceptanceWindow | null {
  const due = Object.values(dueWaves(contract, tasks));
  if (due.length === 0) return null;
  const covered = new Set(coveredAnchors(contract));
  const building = tasks.filter(({ id, spec_anchors, spec_contributions }) =>
    id !== contract.contractTask && [...spec_anchors ?? [], ...spec_contributions ?? []].some((anchor) => covered.has(anchor)));
  return freeze({ builtFrom: Math.min(...building.map(({ wave }) => wave)), judgedFrom: Math.min(...due) });
}

/** The operator line of a window that leaves Waves unjudged, or null when the first building Wave is judged. */
export function renderAcceptanceWindow({ builtFrom, judgedFrom }: AcceptanceWindow): string | null {
  return judgedFrom === builtFrom
    ? null
    : `built from Wave ${builtFrom}, but no gate requires an acceptance test to pass before Wave ${judgedFrom}`;
}
