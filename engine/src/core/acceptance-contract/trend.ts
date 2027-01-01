/**
 * How a contract's acceptance tests move from Wave to Wave (loom#278).
 *
 * A gate refuses a red acceptance test only once its Requirements are due, so
 * until then a test may stay red, or turn red again, without anyone being
 * told. Every completed gate archives what it observed, due or not: the trend
 * is read from there and nothing new is recorded. It never blocks. Pure.
 */

import { match } from "ts-pattern";
import type { NonEmpty } from "../orchestration-contract";
import { collectedIn, isObservedPassing, sameTestcase, type AcceptanceReportFacts, type TestcaseRef } from "./gate";
import { freeze, nonEmpty } from "./kernel";
import type { AcceptanceContract, ContractTaskView } from "./model";
import { claims, coveredAnchors, dueWaves } from "./tasks";

/** What one completed Wave Gate observed of the acceptance files. */
export type GateAcceptanceFacts = Readonly<{ wave: number; facts: readonly AcceptanceReportFacts[] }>;

/** One acceptance test at one gate. `regressed`: it does not pass, and did at the last gate before this one that ran the contract's tests. */
export type AcceptanceTestStanding = TestcaseRef & Readonly<{
  state: Readonly<{ kind: "passing" }> | Readonly<{ kind: "failing" }> | Readonly<{ kind: "regressed"; passedAt: number }>;
}>;

/** One contract's acceptance tests at one completed gate that ran any of them. */
export type AcceptanceStanding = Readonly<{ wave: number; tests: NonEmpty<AcceptanceTestStanding> }>;

/** Each collected test of the contract's files, once, with its state against the standing before it. */
function standingAt(
  { acceptance }: Pick<AcceptanceContract, "acceptance">,
  { wave, facts }: GateAcceptanceFacts,
  previous: AcceptanceStanding | undefined,
): AcceptanceStanding | null {
  const observed = facts.flatMap((fact) => fact.kind === "projected" ? fact.testcases : []);
  const collected = acceptance.flatMap((file) => collectedIn(file, observed));
  const stateOf = (test: TestcaseRef): AcceptanceTestStanding["state"] => {
    if (isObservedPassing(observed, test)) return { kind: "passing" };
    const passed = previous?.tests.find((earlier) => sameTestcase(earlier, test) && earlier.state.kind === "passing");
    return previous === undefined || passed === undefined ? { kind: "failing" } : { kind: "regressed", passedAt: previous.wave };
  };
  const tests = nonEmpty(collected
    .filter((test, index) => collected.findIndex((other) => sameTestcase(other, test)) === index)
    .map(({ file, name }) => freeze({ file, name, state: freeze(stateOf({ file, name })) })));
  return tests === null ? null : freeze({ wave, tests });
}

/**
 * The contract's standing at every gate that ran any of its tests, in the
 * order of `gates`, each compared with the one before it. Tests are matched by
 * file and name: one a Contract Revision renamed is new, and one it made
 * stricter under the same name reads as regressed.
 */
export function acceptanceTrend(
  contract: Pick<AcceptanceContract, "acceptance">,
  gates: readonly GateAcceptanceFacts[],
): readonly AcceptanceStanding[] {
  return Object.freeze(gates.reduce<readonly AcceptanceStanding[]>((standings, gate) => {
    const standing = standingAt(contract, gate, standings.at(-1));
    return standing === null ? standings : [...standings, standing];
  }, []));
}

/** The operator line of one standing. */
export function renderAcceptanceStanding({ wave, tests }: AcceptanceStanding): string {
  const passing = tests.filter(({ state }) => state.kind === "passing").length;
  const regressed = tests.flatMap(({ file, name, state }) => match(state)
    .with({ kind: "regressed" }, ({ passedAt }) => [`${file} › ${name} (passed at Wave ${passedAt})`])
    .with({ kind: "passing" }, { kind: "failing" }, () => [])
    .exhaustive());
  const standing = `${passing} of ${tests.length} acceptance tests pass at Wave ${wave}`;
  return regressed.length === 0 ? standing : `${standing}; no longer passing: ${regressed.join("; ")}`;
}

/** A Task as the window reads it: its claims, and the Requirements it only contributes to. */
export type AcceptanceWindowTask = ContractTaskView & Readonly<{ spec_contributions?: readonly string[] }>;

/** The Waves that build toward a contract, ascending, before `judgedFrom`: the first Wave whose gate can require a test of it. */
export type UnjudgedWaves = Readonly<{ waves: NonEmpty<number>; judgedFrom: number }>;

/**
 * The first Wave whose gate can require a test of the contract, or Infinity
 * when none can. A gate requires a test once every Requirement it names is due, so
 * a frozen roster decides it exactly. Before the freeze no test is known, and
 * the earliest due Requirement is the earliest Wave it can be.
 */
function firstJudgedWave(contract: AcceptanceContract, tasks: readonly ContractTaskView[]): number {
  const due = dueWaves(contract, tasks);
  const required = contract.freeze.state === "frozen"
    ? contract.freeze.roster.map(({ anchors }) => Math.max(...anchors.map((anchor) => due[anchor] ?? Number.POSITIVE_INFINITY)))
    : Object.values(due);
  return Math.min(...required);
}

/**
 * The Waves that build toward the contract before any gate judges it, or null
 * when there are none or no gate ever does. A Task builds toward it by
 * claiming a Requirement it covers or contributing to one. The contribution of
 * a contract Task, this contract's or another's, is the tests it writes, so it
 * builds nothing.
 */
export function unjudgedWaves(
  contract: AcceptanceContract,
  { acceptance_contracts, tasks }: Readonly<{
    acceptance_contracts?: readonly Pick<AcceptanceContract, "contractTask">[];
    tasks: readonly AcceptanceWindowTask[];
  }>,
): UnjudgedWaves | null {
  const judgedFrom = firstJudgedWave(contract, tasks);
  if (!Number.isFinite(judgedFrom)) return null;
  const covered = coveredAnchors(contract);
  const writers = new Set([contract, ...acceptance_contracts ?? []].map(({ contractTask }) => contractTask));
  const builds = (task: AcceptanceWindowTask): boolean => claims(contract, task, covered) ||
    (!writers.has(task.id) && (task.spec_contributions ?? []).some((anchor) => covered.includes(anchor)));
  const waves = nonEmpty([...new Set(tasks.filter((task) => task.wave < judgedFrom && builds(task)).map(({ wave }) => wave))]
    .sort((left, right) => left - right));
  return waves === null ? null : freeze({ waves, judgedFrom });
}

/** The operator line of a contract's unjudged Waves. */
export const renderUnjudgedWaves = ({ waves, judgedFrom }: UnjudgedWaves): string =>
  `built in ${waves.length === 1 ? "Wave" : "Waves"} ${waves.join(", ")}, but no gate requires an acceptance test to pass before Wave ${judgedFrom}`;
