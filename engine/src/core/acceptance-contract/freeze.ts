/**
 * The Acceptance Freeze: stamping what an accepted gate observed, the shell's
 * observations of the frozen paths, and drift between them.
 */

import { canonicalStructuralEquals, type ArtifactDigest, type DomainResult, type NonEmpty } from "../orchestration-contract";
import { allOk, err, freeze, mapNonEmpty, nonEmpty, ok } from "./kernel";
import type { AcceptanceContract, AcceptanceFreeze, FrozenPathDigest, RuntimeSeam } from "./model";
import { acceptanceSupportModules } from "./support-modules";
import { frozenPaths } from "./tasks";
import { observedRoster, recordsRoster, type AcceptanceExpectation, type AcceptanceReportFacts } from "./gate";

/**
 * Stamp what an ACCEPTED gate observed: the contract Wave freezes its bytes
 * and red roster; the first gate after a Contract Revision re-records the
 * roster green. Re-stamping an identical freeze is a no-op; a different one
 * is refused — only a Contract Revision changes a frozen contract.
 */
export function stampAcceptanceFreezes(
  contracts: readonly AcceptanceContract[],
  expectation: AcceptanceExpectation,
  facts: readonly AcceptanceReportFacts[],
  observations: FrozenPathObservations,
): DomainResult<readonly AcceptanceContract[], string> {
  const errors: string[] = [];
  const stamped = contracts.map((contract): AcceptanceContract => {
    const expected = expectation.contracts.find(({ contract: id }) => id === contract.id);
    if (expected === undefined || !recordsRoster(expected)) return contract;
    const observed = facts.flatMap((fact) => fact.kind === "projected" ? fact.testcases : []);
    const roster = nonEmpty(observedRoster(expected, observed));
    if (roster === null) {
      errors.push(`${contract.id}: no anchored acceptance testcase was observed to freeze`);
      return contract;
    }
    if (expected.phase === "green") {
      if (contract.freeze.state !== "revised") return contract;
      // A support module may have changed since the revision checked it (ADR-0109).
      const bypassed = runtimeSeamRefusal(contract, observations);
      if (bypassed !== null) {
        errors.push(bypassed);
        return contract;
      }
      return freeze({ ...contract, freeze: freeze({ state: "frozen", wave: expectation.wave, paths: contract.freeze.paths, roster }) });
    }
    const paths = frozenPathDigests(contract, observations);
    if (!paths.ok) {
      errors.push(`${contract.id}: frozen paths could not be read to stamp the freeze: ${renderFrozenPathProblems(paths.error)}`);
      return contract;
    }
    const bypassed = runtimeSeamRefusal(contract, observations);
    if (bypassed !== null) {
      errors.push(bypassed);
      return contract;
    }
    const next: AcceptanceFreeze = freeze({ state: "frozen", wave: expectation.wave, paths: paths.value, roster });
    if (contract.freeze.state === "awaiting-red") return freeze({ ...contract, freeze: next });
    if (canonicalStructuralEquals(contract.freeze, next)) return contract;
    errors.push(`${contract.id} is already frozen with different bytes or roster; only a Contract Revision changes a frozen contract`);
    return contract;
  });
  return errors.length > 0 ? err(errors.join("; ")) : ok(Object.freeze(stamped));
}

/** The stamp's refusal of a contract whose acceptance tests bypass a declared seam, or null. */
function runtimeSeamRefusal(contract: AcceptanceContract, observations: FrozenPathObservations): string | null {
  const gaps = runtimeSeamGaps(contract, observations);
  return gaps.length === 0 ? null : `${contract.id}: ${renderRuntimeSeamGaps(gaps)}`;
}

/** One acceptance file that, with the support modules read with it (ADR-0109),
 *  does not reference one declared runtime seam. */
export type RuntimeSeamGap = Readonly<{ path: string; supportModules: readonly string[]; seam: RuntimeSeam }>;

/**
 * `text` without its comments and string literals, so only code can reference
 * a seam: a `// encodeNodeCheckpoint` comment or a string naming it does not.
 * An approximation over C-family syntax (one-line quoted strings first, then
 * line and block comments), which is what acceptance tests are written in.
 */
const codeOf = (text: string): string => text
  .replace(/'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|`(?:\\.|[^`\\])*`/g, " ")
  .replace(/\/\*[\s\S]*?\*\//g, " ")
  .replace(/\/\/[^\n]*/g, " ");

/** Whether the code of `text` names `symbol` as a whole identifier. */
const mentions = (text: string, symbol: string): boolean =>
  new RegExp(`(^|[^\\w$])${symbol.replace(/\$/g, "\\$")}(?![\\w$])`).test(codeOf(text));

/**
 * Every (acceptance file, runtime seam) pair where neither the file's observed
 * code nor its observed Acceptance Support Modules' (ADR-0109) reference the
 * seam (ADR-0088), in declaration order. Comments and string literals do not
 * count. An acceptance test that never names the production seam cannot be
 * running through it, as the fugue-dags DAG test that skipped the host's
 * checkpoint encoding showed. A file the shell could not read is the
 * frozen-path check's to refuse.
 */
export function runtimeSeamGaps(
  contract: Pick<AcceptanceContract, "acceptance" | "runtimeSeams">,
  observations: FrozenPathObservations,
): readonly RuntimeSeamGap[] {
  const seams = contract.runtimeSeams ?? [];
  const textOf = (path: string): string | null => {
    const observation = observations.get(path);
    return observation?.kind === "digest" ? observation.text : null;
  };
  return Object.freeze(contract.acceptance.flatMap(({ path }) => {
    const text = textOf(path);
    if (text === null) return [];
    const supportModules = acceptanceSupportModules(path, textOf);
    const texts = [text, ...supportModules.flatMap((module) => textOf(module) ?? [])];
    return seams
      .filter(({ symbol }) => !texts.some((read) => mentions(read, symbol)))
      .map((seam) => freeze({ path, supportModules, seam }));
  }));
}

/** The operator sentence for runtime-seam gaps. */
export const renderRuntimeSeamGaps = (gaps: readonly RuntimeSeamGap[]): string =>
  "acceptance tests must run through the production path; " +
  gaps.map(({ path, supportModules, seam }) => {
    const reader = supportModules.length === 0
      ? `'${path}' does not`
      : `'${path}' and its support modules (${supportModules.map((module) => `'${module}'`).join(", ")}) do not`;
    return `${reader} reference runtime seam ${seam.symbol}${seam.source === null ? "" : ` (${seam.source})`}`;
  }).join("; ");

/** What the shell saw at one frozen path: its digest, or why it could not be
 *  read without following a link. */
export type FrozenPathObservation =
  /** `text` is the bytes decoded as UTF-8, for the runtime-seam check (ADR-0088). */
  | Readonly<{ kind: "digest"; sha256: ArtifactDigest; text: string }>
  | Readonly<{ kind: "unreadable"; reason: string }>;

/** The shell's observations, by path: every frozen path, and after them any
 *  Acceptance Support Module the shell found (ADR-0109). A frozen path with
 *  no entry was never observed — the contracts changed after the shell chose
 *  what to read. */
export type FrozenPathObservations = ReadonlyMap<string, FrozenPathObservation>;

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
