/**
 * What an open and a published run report of themselves (ADR-0203).
 *
 *   INV-R1  an open run is judged by its ledger, whatever `run.json` says;
 *   INV-R2  a published run reports what `publish` committed, whatever its ledger
 *           would be told today;
 *   INV-R3  a published run is told facts, never what to do about them.
 */

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { SECURITY_INCOMPLETE_REASONS, parseSecurityRunMetadata } from "../../src/core/security-audit-contract";
import { deferPlannedUnits, mergeCritic, parseLedger, seedCoverageUnit, sortLedger, type CoverageLedger } from "../../src/core/security-coverage";
import { reportRun } from "../../src/core/security-run-report";
import { aCriticResult, aRefs, aRunMetadata, aSeed, aUnitInEveryState, ok } from "./fixtures";

const planned = ok(seedCoverageUnit(aSeed()));
const excluded = ok(seedCoverageUnit(aSeed({ refs: aRefs({ subsystem: "worker" }), status: "not_applicable", unresolved: ["no browser surface"] })));
const confirmed = ok(mergeCritic([excluded], aCriticResult({ confirmedExclusions: [excluded.coverage_id] }), { wave: 1, reassignmentReasons: {} })).ledger;
const deferred = ok(deferPlannedUnits([planned], { cause: "critic_budget_exhausted", reason: "out of budget" }));
/** A deferral as a ledger written before causes were typed holds it. */
const uncaused: CoverageLedger = ok(parseLedger(deferred.map((unit) => ({ ...unit, deferral_cause: undefined }))));

const CLAIM = "confirmed claim a:1 has no verification verdict";
const OPEN_WORK = "coverage ledger still has planned, in-progress or blocked units";
const UNCONFIRMED = `coverage ledger still has not_applicable units no critic confirmed: ${excluded.coverage_id}`;
const REMEDY = "merge a critic result that lists each in confirmedExclusions (agreed) or reassignIds (hunt it), or record it as a gap with `defer --unit`";

describe("INV-R1: an open run is judged by its ledger", () => {
  // `run.json` as `start` wrote it: its copy of the status is never read.
  const open = aRunMetadata({ runStatus: "in_progress" });

  it("is ready and complete when every unit settled and no claim is held back", () => {
    expect(reportRun(open, confirmed, [])).toEqual({
      status: { runStatus: "complete", incompleteReason: null }, settled: true, complete: true, publication: { state: "open", blockers: [] },
    });
  });

  it("is settled but not complete over a disclosed gap", () => {
    expect(reportRun(open, deferred, [])).toEqual({
      status: { runStatus: "incomplete", incompleteReason: "critic_budget_exhausted" }, settled: true, complete: false,
      publication: { state: "open", blockers: [] },
    });
  });

  it("is held back by a deferral that names no cause, although its coverage is settled, and says how to name one", () => {
    expect(reportRun(open, uncaused, [])).toEqual({
      status: { runStatus: "incomplete", incompleteReason: null }, settled: true, complete: false,
      publication: {
        state: "open",
        blockers: [
          `coverage ledger holds deferred units that name no cause: ${planned.coverage_id} — record each one's cause with ` +
            `\`defer --unit <id> --cause <token> --reason <text>\`; the tokens are ${SECURITY_INCOMPLETE_REASONS.join(", ")}`,
        ],
      },
    });
  });

  it("is ready exactly when `run.json` can hold its status as published, whatever states its units are in", () => {
    const states = Object.values(aUnitInEveryState());
    fc.assert(fc.property(fc.subarray(states, { minLength: 1 }), (units) => {
      const report = reportRun(open, sortLedger(units), []);
      const recorded = parseSecurityRunMetadata({ ...open, ...report.status, published: true });
      expect(report.publication).toEqual({ state: "open", blockers: recorded.ok ? [] : expect.arrayContaining([expect.any(String)]) });
    }), { numRuns: 300 });
  });

  it("lists the claims' blockers first, then the ledger's, each with what to do about it", () => {
    expect(reportRun(open, sortLedger([planned, excluded]), [CLAIM])).toEqual({
      status: { runStatus: "in_progress", incompleteReason: null }, settled: false, complete: false,
      publication: { state: "open", blockers: [CLAIM, OPEN_WORK, `${UNCONFIRMED} — ${REMEDY}`] },
    });
  });
});

describe("INV-R2, INV-R3: a published run reports what was committed, and facts", () => {
  const published = aRunMetadata({ runStatus: "complete", published: true });

  it("stays complete and settled over an exclusion no critic confirmed, and says so without a remedy", () => {
    expect(reportRun(published, [excluded], [])).toEqual({
      status: { runStatus: "complete", incompleteReason: null }, settled: true, complete: true,
      publication: { state: "published", disclosures: [UNCONFIRMED] },
    });
  });

  it("keeps the committed reason of an incomplete run", () => {
    const incomplete = aRunMetadata({ runStatus: "incomplete", incompleteReason: "validation_budget_exhausted", published: true });
    expect(reportRun(incomplete, uncaused, [CLAIM])).toEqual({
      status: { runStatus: "incomplete", incompleteReason: "validation_budget_exhausted" }, settled: true, complete: false,
      publication: { state: "published", disclosures: [CLAIM, `coverage ledger holds deferred units that name no cause: ${planned.coverage_id}`] },
    });
  });

  it("discloses nothing when its records support it", () => {
    expect(reportRun(published, confirmed, []).publication).toEqual({ state: "published", disclosures: [] });
  });
});
