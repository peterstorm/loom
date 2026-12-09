/**
 * The Acceptance Freeze: stamping what an accepted gate observed, the shell's
 * observations of the frozen paths, and drift between them.
 */

import { canonicalStructuralEquals, type ArtifactDigest, type DomainResult, type NonEmpty } from "../orchestration-contract";
import { allOk, err, freeze, mapNonEmpty, nonEmpty, ok } from "./kernel";
import type { AcceptanceContract, AcceptanceFreeze, FrozenPathDigest, FrozenPathObservation, FrozenPathObservations } from "./model";
import { judgeGateRuntimeSeams, settleRuntimeSeams, type SeamOwnerTaskView } from "./runtime-seams";
import { frozenPaths } from "./tasks";
import {
  observedRoster,
  recordsRoster,
  type AcceptanceExpectation,
  type AcceptanceReportFacts,
  type ContractGateExpectation,
} from "./gate";

/**
 * Stamp what an ACCEPTED gate observed: the contract Wave freezes its bytes
 * and red roster; the first gate after a Contract Revision re-records the
 * roster green. Re-stamping an identical freeze is a no-op; a different one
 * is refused — only a Contract Revision changes a frozen contract.
 *
 * Every stamp that settles acceptance bytes runs the gate's runtime-seam
 * check (ADR-0088, ADR-0109). At the RED freeze a gap whose file has a
 * support module a pending later-Wave Task in `tasks` writes is deferred and
 * recorded on the contract; the first gate that judges the contract GREEN
 * then checks every seam strictly and drops the deferral (ADR-0140).
 */
export function stampAcceptanceFreezes(
  contracts: readonly AcceptanceContract[],
  expectation: AcceptanceExpectation,
  facts: readonly AcceptanceReportFacts[],
  observations: FrozenPathObservations,
  tasks: readonly SeamOwnerTaskView[],
): DomainResult<readonly AcceptanceContract[], string> {
  const errors: string[] = [];
  const stamped = contracts.map((contract): AcceptanceContract => {
    const expected = expectation.contracts.find(({ contract: id }) => id === contract.id);
    if (expected === undefined) return contract;
    const result = stampContract(contract, expected, expectation.wave, facts, observations, tasks);
    if (result.ok) return result.value;
    errors.push(result.error);
    return contract;
  });
  return errors.length > 0 ? err(errors.join("; ")) : ok(Object.freeze(stamped));
}

/** One contract's stamp at the gate that owes it `expected`. */
function stampContract(
  contract: AcceptanceContract,
  expected: ContractGateExpectation,
  wave: number,
  facts: readonly AcceptanceReportFacts[],
  observations: FrozenPathObservations,
  tasks: readonly SeamOwnerTaskView[],
): DomainResult<AcceptanceContract, string> {
  const seams = judgeGateRuntimeSeams(contract, expected, wave, tasks, observations);
  const settled = seams === null ? ok(contract) : settleRuntimeSeams(seams);
  // Judged against a frozen roster: the only thing left to settle is a deferred seam check falling due.
  if (!recordsRoster(expected)) return settled;
  const observed = facts.flatMap((fact) => fact.kind === "projected" ? fact.testcases : []);
  const roster = nonEmpty(observedRoster(expected, observed));
  if (roster === null) return err(`${contract.id}: no anchored acceptance testcase was observed to freeze`);
  if (expected.phase === "green") {
    // A support module may have changed since the revision checked it (ADR-0109).
    if (!settled.ok || contract.freeze.state !== "revised") return settled;
    return ok(freeze({ ...settled.value, freeze: freeze({ state: "frozen", wave, paths: contract.freeze.paths, roster }) }));
  }
  const paths = frozenPathDigests(contract, observations);
  if (!paths.ok) return err(`${contract.id}: frozen paths could not be read to stamp the freeze: ${renderFrozenPathProblems(paths.error)}`);
  if (!settled.ok) return settled;
  const next: AcceptanceFreeze = freeze({ state: "frozen", wave, paths: paths.value, roster });
  if (contract.freeze.state === "awaiting-red" || canonicalStructuralEquals(contract.freeze, next)) {
    return ok(freeze({ ...settled.value, freeze: next }));
  }
  return err(`${contract.id} is already frozen with different bytes or roster; only a Contract Revision changes a frozen contract`);
}

/** A frozen path the core could not digest. */
export type FrozenPathProblem =
  | Readonly<{ kind: "unreadable"; path: string; reason: string }>
  | Readonly<{ kind: "not-observed"; path: string }>;

export function renderFrozenPathProblems(problems: readonly FrozenPathProblem[]): string {
  return problems.map((problem) => problem.kind === "unreadable"
    ? `'${problem.path}' (${problem.reason})`
    : `'${problem.path}' (not observed)`).join(", ");
}

/** Each frozen path with its observed digest, in freeze order, or every path
 *  that could not be digested and why. */
export function frozenPathDigests(
  contract: Pick<AcceptanceContract, "types" | "acceptance">,
  observations: FrozenPathObservations,
): DomainResult<NonEmpty<FrozenPathDigest>, NonEmpty<FrozenPathProblem>> {
  return allOk(mapNonEmpty(frozenPaths(contract), (path): DomainResult<FrozenPathDigest, FrozenPathProblem> => {
    const observation = observations.get(path);
    if (observation === undefined) return err(freeze({ kind: "not-observed", path }));
    if (observation.kind === "unreadable") return err(freeze({ kind: "unreadable", path, reason: observation.reason }));
    return ok(freeze({ path, sha256: observation.sha256 }));
  }));
}

/** One operator message naming every drifted frozen path. */
export function renderFrozenPathDrift(drift: readonly FrozenPathDrift[]): string {
  const what = ({ actual }: FrozenPathDrift): string => actual === null
    ? "was not observed"
    : actual.kind === "unreadable" ? `is missing or unreadable (${actual.reason})` : "changed";
  return "frozen acceptance drifted: " + drift.map((entry) => `${entry.contract} '${entry.path}' ${what(entry)}`).join("; ") +
    " — restore the frozen bytes, or record an operator Contract Revision (helper revise-contract)";
}

export type FrozenPathDrift = Readonly<{
  contract: string;
  path: string;
  expected: ArtifactDigest;
  /** What the shell saw instead; null when it never observed the path. */
  actual: FrozenPathObservation | null;
}>;

/** Every frozen path whose current bytes differ from the freeze, or could not be read. */
export function frozenPathDrift(
  contracts: readonly AcceptanceContract[],
  observations: FrozenPathObservations,
): readonly FrozenPathDrift[] {
  return Object.freeze(contracts.flatMap((contract) => {
    if (contract.freeze.state === "awaiting-red") return [];
    return contract.freeze.paths.flatMap(({ path, sha256 }) => {
      const actual = observations.get(path) ?? null;
      return actual?.kind === "digest" && actual.sha256 === sha256
        ? []
        : [freeze({ contract: contract.id, path, expected: sha256, actual })];
    });
  }));
}

/** Every frozen path of every contract, for the shell to digest: the gate
 *  stamps an awaiting-red contract's bytes and drift-checks the rest. */
export function frozenPathsToObserve(contracts: readonly Pick<AcceptanceContract, "types" | "acceptance">[]): readonly string[] {
  return Object.freeze([...new Set(contracts.flatMap((contract) => frozenPaths(contract)))]);
}
