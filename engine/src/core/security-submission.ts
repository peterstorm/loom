/**
 * A hunter's submit, admitted as a whole: its records filed, its fingerprints
 * and units checked against each other, its units settled (ADR-0203).
 *
 * Its own volume because it JOINS two others: `security-findings` decides which
 * records the run holds and `security-coverage` which units it has, and neither
 * can tell alone whether a citation names a record or a record has a unit. It is
 * the one production caller of `recordUnitResult`, so no unit settles on a
 * fingerprint nobody filed.
 *
 * Pure module: no I/O, no clock, no randomness.
 */

import { failure, success, type DomainResult } from "./orchestration-contract/identity";
import { wireViolation, type WireViolation } from "./security-audit-contract";
import {
  recordUnitResult,
  unitsOfFingerprint,
  type CoverageLedger,
  type HunterResult,
  type SettlementError,
  type UnitResult,
} from "./security-coverage";
import { fileCandidates, type FilingOutcome, type FilingRefusal, type SecurityFinding } from "./security-findings";

/** What a submit changes, and so what it is judged against. */
export type SubmittedTo = Readonly<{ ledger: CoverageLedger; findings: readonly SecurityFinding[] }>;

/** The run once the submit is in it, the units it settled, and the filings
 *  consolidation absorbed. */
export type Submission = FilingOutcome & Readonly<{ ledger: CoverageLedger; settled: readonly string[] }>;

/** Why a submit was refused, by the step that refused it. */
export type SubmissionRefusal =
  | Readonly<{ stage: "filing"; error: FilingRefusal }>
  | Readonly<{ stage: "references"; error: Readonly<{ kind: "unmatched-references"; violations: readonly WireViolation[] }> }>
  | Readonly<{ stage: "settlement"; error: SettlementError }>;

/**
 * Admit a parsed hunter result into a run, or refuse it whole. The references
 * are judged against the records as filed, so a citation of a record that was
 * absorbed is stored as the one the run keeps in its place.
 */
export function admitSubmission(run: SubmittedTo, submitted: HunterResult): DomainResult<Submission, SubmissionRefusal> {
  const filing = fileCandidates(run.findings, submitted.findings);
  if (!filing.ok) return failure({ stage: "filing", error: filing.error });
  const keptAs = new Map(filing.value.absorbed.map(({ fingerprint, keptAs: kept }) => [fingerprint, kept]));
  const kept = (fingerprint: string): string => keptAs.get(fingerprint) ?? fingerprint;

  const violations = [
    ...unknownCitations(submitted.units, new Set(filing.value.findings.map((finding) => finding.fingerprint)), kept),
    ...uncitedRecords(run.ledger, submitted, kept),
  ];
  if (violations.length > 0) return failure({ stage: "references", error: { kind: "unmatched-references", violations } });

  const settlement = settleUnits(run.ledger, submitted.units.map((unit) =>
    ({ ...unit, fingerprints: [...new Set((unit.fingerprints ?? []).map(kept))] })));
  return settlement.ok
    ? success({ ...filing.value, ledger: settlement.value, settled: submitted.units.map((unit) => unit.coverageId) })
    : failure({ stage: "settlement", error: settlement.error });
}

/** Each citation that names no record the run holds. */
const unknownCitations = (
  units: readonly UnitResult[],
  held: ReadonlySet<string>,
  kept: (fingerprint: string) => string,
): readonly WireViolation[] =>
  units.flatMap((unit, unitIndex) => (unit.fingerprints ?? []).flatMap((fingerprint, index) =>
    held.has(kept(fingerprint)) ? [] : [wireViolation(
      `units[${unitIndex}].fingerprints[${index}]`,
      `${JSON.stringify(fingerprint)} is no record this run holds; file it in this submit's \`findings\`, or leave it out of the unit`,
    )]));

/** Each filed record no unit answers for: neither one of this submit nor one
 *  that filed it earlier. A `rejected` record needs only a unit result beside
 *  it, because the `covered` unit it usually comes from may cite nothing. */
function uncitedRecords(ledger: CoverageLedger, submitted: HunterResult, kept: (fingerprint: string) => string): readonly WireViolation[] {
  const cited = new Set(submitted.units.flatMap((unit) => unit.fingerprints ?? []).map(kept));
  const hasUnit = ({ fingerprint, verdict }: SecurityFinding): boolean =>
    cited.has(kept(fingerprint)) ||
    unitsOfFingerprint(ledger, kept(fingerprint)).length > 0 ||
    (verdict === "rejected" && submitted.units.length > 0);
  return submitted.findings.filter((finding) => !hasUnit(finding)).map(({ fingerprint, verdict }) => wireViolation(
    `findings[${JSON.stringify(fingerprint)}]`,
    verdict === "rejected"
      ? "a rejected record comes with the result of the unit that rejected it; send that unit too"
      : "no unit cites this record; list it in the `fingerprints` of the unit that found it, settled as candidate",
  ));
}

/** Settle every result in turn. A refusal names the unit, so a hunter is not
 *  left guessing which one broke. */
function settleUnits(ledger: CoverageLedger, results: readonly UnitResult[]): DomainResult<CoverageLedger, SettlementError> {
  let next = ledger;
  for (const result of results) {
    const recorded = recordUnitResult(next, result);
    if (!recorded.ok) return recorded;
    next = recorded.value;
  }
  return success(next);
}
