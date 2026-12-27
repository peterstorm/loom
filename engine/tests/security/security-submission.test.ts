/**
 * Admitting a hunter's submit: fingerprints and units are checked against each
 * other, in both directions, before anything is settled (ADR-0203).
 *
 *   INV-B1  a citation names a record the run holds once the submit is filed;
 *   INV-B2  a filed record belongs to a unit;
 *   INV-B3  every mismatch is reported at once, and nothing is recorded;
 *   INV-B4  an admitted submission leaves both holding.
 */

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { assignUnits, mergeCritic, parseCoverageSeeds, parseHunterResult, unitsOfFingerprint, type CoverageLedger, type HunterResult } from "../../src/core/security-coverage";
import type { SecurityFinding } from "../../src/core/security-findings";
import { admitSubmission } from "../../src/core/security-submission";
import { HUNTER_AGENT, HUNTER_ENVELOPE, aConfirmedFinding, aNeedsValidationFinding, aRejectedFinding, aUnitResult, nSeeds, ok } from "./fixtures";

const SQLI = aConfirmedFinding().fingerprint;
const LEAD = aNeedsValidationFinding().fingerprint;

/** A run with `count` units in flight and no record. */
function hunting(count: number): Readonly<{ ledger: CoverageLedger; findings: readonly SecurityFinding[] }> {
  const seeded = ok(parseCoverageSeeds(nSeeds(count)));
  const { ledger } = ok(assignUnits(seeded, seeded.map((unit) => ({ coverageId: unit.coverage_id, agentId: HUNTER_AGENT }))));
  return { ledger, findings: [] };
}
const candidate = (run: { ledger: CoverageLedger }, index: number, fingerprints: readonly string[]) =>
  aUnitResult({ coverageId: run.ledger[index]!.coverage_id, status: "candidate", fingerprints });
const covered = (run: { ledger: CoverageLedger }, index: number) => aUnitResult({ coverageId: run.ledger[index]!.coverage_id });
const result = (units: readonly unknown[], findings: readonly SecurityFinding[] = []): HunterResult =>
  ok(parseHunterResult(JSON.parse(JSON.stringify({ ...HUNTER_ENVELOPE, units, findings }))));

/** The mismatches a submission is refused for, as `path: message`. */
function mismatches(run: Parameters<typeof admitSubmission>[0], submitted: HunterResult): readonly string[] {
  const refused = admitSubmission(run, submitted);
  if (refused.ok) return [];
  if (refused.error.stage !== "references") throw new Error(`refused at ${refused.error.stage}`);
  return refused.error.error.violations.map(({ path, message }) => `${path}: ${message}`);
}
const unknownRecord = (path: string, fingerprint: string) =>
  `${path}: ${JSON.stringify(fingerprint)} is no record this run holds; file it in this submit's \`findings\`, or leave it out of the unit`;
const uncited = (fingerprint: string) =>
  `findings[${JSON.stringify(fingerprint)}]: no unit cites this record; list it in the \`fingerprints\` of the unit that found it, settled as candidate`;

describe("INV-B1: a citation names a record", () => {
  it("refuses a fingerprint nobody filed, at its own place", () => {
    const run = hunting(1);
    expect(mismatches(run, result([candidate(run, 0, [SQLI, "api/none:typo"])], [aConfirmedFinding()])))
      .toEqual([unknownRecord("units[0].fingerprints[1]", "api/none:typo")]);
  });

  it("takes a record an earlier submit filed", () => {
    const run = hunting(2);
    const first = ok(admitSubmission(run, result([candidate(run, 0, [SQLI])], [aConfirmedFinding()])));
    const second = ok(admitSubmission(first, result([candidate(run, 1, [SQLI])])));
    expect(unitsOfFingerprint(second.ledger, SQLI).map((unit) => unit.coverage_id)).toEqual(run.ledger.map((unit) => unit.coverage_id));
  });
});

describe("INV-B2: a filed record belongs to a unit", () => {
  it("refuses a claim and a lead no unit cites, whether or not a unit result came with them", () => {
    const run = hunting(1);
    const filed = [aNeedsValidationFinding(), aConfirmedFinding()];
    expect(mismatches(run, result([], filed))).toEqual([uncited(LEAD), uncited(SQLI)]);
    expect(mismatches(run, result([covered(run, 0)], filed))).toEqual([uncited(LEAD), uncited(SQLI)]);
  });

  it("takes a verbatim re-file of a record a unit already filed, live or archived", () => {
    const run = hunting(1);
    const filed = ok(admitSubmission(run, result([candidate(run, 0, [SQLI])], [aConfirmedFinding()])));
    expect(ok(admitSubmission(filed, result([], [aConfirmedFinding()]))).findings).toEqual(filed.findings);
    const id = run.ledger[0]!.coverage_id;
    const reassigned = ok(mergeCritic(filed.ledger,
      { missingUnits: [], reassignIds: [id], confirmedExclusions: [], resolvedPriorLeads: [], stop: false },
      { wave: 1, reassignmentReasons: { [id]: "walk it again" } }));
    expect(admitSubmission({ ...filed, ledger: reassigned.ledger }, result([], [aConfirmedFinding()])).ok).toBe(true);
  });

  it("takes a rejected record beside a covered unit, which can cite nothing, but not on its own", () => {
    const run = hunting(1);
    const rejected = aRejectedFinding();
    expect(ok(admitSubmission(run, result([covered(run, 0)], [rejected]))).findings).toEqual([rejected]);
    expect(mismatches(run, result([], [rejected]))).toEqual([
      `findings[${JSON.stringify(rejected.fingerprint)}]: a rejected record comes with the result of the unit that rejected it; send that unit too`,
    ]);
  });
});

describe("an absorbed record is cited as the one the run keeps", () => {
  const twin = aConfirmedFinding({ fingerprint: "api/zz:same-defect" });

  it("stores the kept fingerprint once, and says what was absorbed", () => {
    const run = hunting(1);
    const admitted = ok(admitSubmission(run, result([candidate(run, 0, [twin.fingerprint, SQLI])], [aConfirmedFinding(), twin])));
    expect(admitted.findings.map((finding) => finding.fingerprint)).toEqual([SQLI]);
    expect(admitted.absorbed).toEqual([{ fingerprint: twin.fingerprint, keptAs: SQLI }]);
    expect(admitted.ledger[0]!.result_fingerprints).toEqual([SQLI]);
  });

  it("counts a citation of the absorbed one alone for both records filed", () => {
    const run = hunting(1);
    const admitted = ok(admitSubmission(run, result([candidate(run, 0, [twin.fingerprint])], [aConfirmedFinding(), twin])));
    expect(admitted.ledger[0]!.result_fingerprints).toEqual([SQLI]);
  });

  it("holds for a record absorbed into one another unit filed", () => {
    const run = hunting(2);
    const first = ok(admitSubmission(run, result([candidate(run, 0, [SQLI])], [aConfirmedFinding()])));
    const second = ok(admitSubmission(first, result([candidate(run, 1, [twin.fingerprint])], [twin])));
    expect(second.ledger[1]!.result_fingerprints).toEqual([SQLI]);
    // Cited only by its own fingerprint's keeper: still no orphan.
    expect(mismatches(first, result([covered(run, 1)], [twin]))).toEqual([]);
  });
});

describe("INV-B3: every mismatch at once, before anything is settled", () => {
  it("lists both directions together", () => {
    const run = hunting(2);
    expect(mismatches(run, result([candidate(run, 0, ["x:1"]), candidate(run, 1, ["x:2"])], [aConfirmedFinding()])))
      .toEqual([unknownRecord("units[0].fingerprints[0]", "x:1"), unknownRecord("units[1].fingerprints[0]", "x:2"), uncited(SQLI)]);
  });

  it("names the stage that refused: filing first, settlement last", () => {
    const run = hunting(1);
    const filed = ok(admitSubmission(run, result([candidate(run, 0, [SQLI])], [aConfirmedFinding()])));
    const stageOf = (from: typeof filed, submitted: HunterResult) => {
      const refused = admitSubmission(from, submitted);
      return refused.ok ? null : refused.error.stage;
    };
    expect(stageOf(filed, result([], [aConfirmedFinding({ title: "another text" })]))).toBe("filing");
    expect(stageOf(filed, result([candidate(run, 0, [SQLI])]))).toBe("settlement");
  });

  it("reports the units it settled, in the order they came", () => {
    const run = hunting(2);
    const units = [covered(run, 1), covered(run, 0)];
    expect(ok(admitSubmission(run, result(units))).settled).toEqual([run.ledger[1]!.coverage_id, run.ledger[0]!.coverage_id]);
  });
});

describe("INV-B4", () => {
  it("leaves every citation a record and every claim a unit, for whatever is admitted", () => {
    let admittedRuns = 0;
    const names = ["f:0", "f:1", "f:2"];
    const cites = fc.array(fc.uniqueArray(fc.constantFrom(...names)), { minLength: 1, maxLength: 3 });
    fc.assert(fc.property(cites, fc.uniqueArray(fc.constantFrom(...names)), (cited, filed) => {
      const run = hunting(cited.length);
      const units = cited.map((fingerprints, index) => (fingerprints.length === 0 ? covered(run, index) : candidate(run, index, fingerprints)));
      const findings = filed.map((fingerprint) => aConfirmedFinding({ fingerprint, root_cause: `The cause of ${fingerprint} is its own.` }));
      const admitted = admitSubmission(run, result(units, findings));
      const allCited = new Set(cited.flat());
      expect(admitted.ok).toBe(allCited.size === filed.length && filed.every((fingerprint) => allCited.has(fingerprint)));
      if (!admitted.ok) return;
      admittedRuns += 1;
      const held = admitted.value.findings.map((finding) => finding.fingerprint);
      expect(admitted.value.ledger.flatMap((unit): readonly string[] => unit.result_fingerprints).every((fingerprint) => held.includes(fingerprint))).toBe(true);
      expect(held.every((fingerprint) => unitsOfFingerprint(admitted.value.ledger, fingerprint).length > 0)).toBe(true);
    }), { numRuns: 300 });
    expect(admittedRuns).toBeGreaterThan(0);
  });
});
