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
  const passedBefore = (test: TestcaseRef): boolean =>
    previous?.tests.some((earlier) => sameTestcase(earlier, test) && earlier.state.kind === "passing") ?? false;
  const stateOf = (test: TestcaseRef): AcceptanceTestStanding["state"] => {
    if (isObservedPassing(observed, test)) return { kind: "passing" };
    return previous !== undefined && passedBefore(test) ? { kind: "regressed", passedAt: previous.wave } : { kind: "failing" };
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

/** Waves that build toward a contract without any gate requiring a test of it: from `builtFrom`, up to but not including `judgedFrom`. */
export type UnjudgedWaves = Readonly<{ builtFrom: number; judgedFrom: number }>;

/**
 * The first Wave whose gate can require a test of the contract, or null when
 * none can. A gate requires a test once every Requirement it names is due, so
 * a frozen roster decides it exactly. Before the freeze no test is known, and
 * the earliest due Requirement is the earliest Wave it can be.
 */
function firstJudgedWave(contract: AcceptanceContract, tasks: readonly ContractTaskView[]): number | null {
  const due = dueWaves(contract, tasks);
  const required = contract.freeze.state === "frozen"
    ? contract.freeze.roster.map(({ anchors }) => Math.max(...anchors.map((anchor) => due[anchor] ?? Number.POSITIVE_INFINITY)))
    : Object.values(due);
  const first = Math.min(...required);
  return Number.isFinite(first) ? first : null;
}

/** The Waves that build toward the contract before any gate judges it, or null when there are none. */
export function unjudgedWaves(contract: AcceptanceContract, tasks: readonly AcceptanceWindowTask[]): UnjudgedWaves | null {
  const judgedFrom = firstJudgedWave(contract, tasks);
  if (judgedFrom === null) return null;
  const covered = coveredAnchors(contract);
  const builtFrom = Math.min(...tasks
    .filter(({ id, spec_anchors, spec_contributions }) =>
      claims(contract, { id, spec_anchors: [...spec_anchors ?? [], ...spec_contributions ?? []] }, covered))
    .map(({ wave }) => wave));
  return builtFrom < judgedFrom ? freeze({ builtFrom, judgedFrom }) : null;
}

/** The operator line of a contract's unjudged Waves. */
export const renderUnjudgedWaves = ({ builtFrom, judgedFrom }: UnjudgedWaves): string =>
  `built from Wave ${builtFrom}, but no gate requires an acceptance test to pass before Wave ${judgedFrom}`;
