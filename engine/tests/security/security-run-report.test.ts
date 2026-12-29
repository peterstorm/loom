/**
 * What an open and a published run report of themselves (ADR-0203, ADR-0218).
 *
 *   INV-R1  an open run is judged by its ledger and its critic's standing,
 *           whatever `run.json` says;
 *   INV-R2  a published run reports what `publish` committed, whatever its ledger
 *           would be told today;
 *   INV-R3  a published run is told facts, never what to do about them.
 */

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { SECURITY_INCOMPLETE_REASONS, parseSecurityRunMetadata } from "../../src/core/security-audit-contract";
import { deferPlannedUnits, mergeCritic, parseLedger, seedCoverageUnit, sortLedger, type CoverageLedger } from "../../src/core/security-coverage";
import type { CriticStanding } from "../../src/core/security-critic-standing";
import { reportRun } from "../../src/core/security-run-report";
import { STOPPED, aCriticResult, aRefs, aRunMetadata, aSeed, aUnitInEveryState, ok } from "./fixtures";

const planned = ok(seedCoverageUnit(aSeed()));
const excluded = ok(seedCoverageUnit(aSeed({ refs: aRefs({ subsystem: "worker" }), status: "not_applicable", unresolved: ["no browser surface"] })));
const confirmed = ok(mergeCritic([excluded], aCriticResult({ confirmedExclusions: [excluded.coverage_id] }), { wave: 1, reassignmentReasons: {} })).ledger;
const deferred = ok(deferPlannedUnits([planned], { cause: "critic_budget_exhausted", reason: "out of budget" }));
/** A deferral as a ledger written before causes were typed holds it. */
const uncaused: CoverageLedger = ok(parseLedger(deferred.map((unit) => ({ ...unit, deferral_cause: undefined }))));

const NEVER: CriticStanding = { kind: "never-merged" };
const WAIVED: CriticStanding = { kind: "waived", cause: "validation_budget_exhausted", reason: "no critic could be paid for", namedUnits: [] };
const WORK_DEFERRED: CriticStanding = { kind: "work-deferred", namedUnits: [planned.coverage_id], cause: "critic_budget_exhausted" };

const CLAIM = "confirmed claim a:1 has no verification verdict";
const OPEN_WORK = "coverage ledger still has planned, in-progress or blocked units";
const UNCONFIRMED = `coverage ledger still has not_applicable units no critic confirmed: ${excluded.coverage_id}`;
const REMEDY = "merge a critic result that lists each in confirmedExclusions (agreed) or reassignIds (hunt it), or record it as a gap with `defer --unit`";
const NO_ANSWER = "no coverage critic's answer was merged";

describe("INV-R1: an open run is judged by its ledger and its critic's standing", () => {
  // `run.json` as `start` wrote it: its copy of the status is never read.
  const open = aRunMetadata({ runStatus: "in_progress" });

  it("is ready and complete when every unit settled, the critic found no work left and no claim is held back", () => {
    expect(reportRun(open, confirmed, STOPPED, [])).toEqual({
      status: { runStatus: "complete", incompleteReason: null }, settled: true, complete: true, publication: { state: "open", blockers: [] },
    });
  });

  it("is settled but in progress over the same ledger while no critic answered, and is told both ways out (ADR-0218)", () => {
    expect(reportRun(open, confirmed, NEVER, [])).toEqual({
      status: { runStatus: "in_progress", incompleteReason: null }, settled: true, complete: false,
      publication: { state: "open", blockers: [expect.stringMatching(new RegExp(`^${NO_ANSWER} — .*\`merge-critic\`.*\`waive-critic `))] },
    });
  });

  it("is incomplete over the same ledger when the critic was waived, for the waiver's cause (ADR-0218)", () => {
    expect(reportRun(open, confirmed, WAIVED, [])).toEqual({
      status: { runStatus: "incomplete", incompleteReason: "validation_budget_exhausted" }, settled: true, complete: false,
      publication: { state: "open", blockers: [] },
    });
    // The run-level reason is the waiver's, also over a deferral with another cause.
    expect(reportRun(open, deferred, WAIVED, []).status.incompleteReason).toBe("validation_budget_exhausted");
  });

  it("is settled but not complete over a disclosed gap", () => {
    for (const critic of [STOPPED, WORK_DEFERRED]) {
      expect(reportRun(open, deferred, critic, []), critic.kind).toEqual({
        status: { runStatus: "incomplete", incompleteReason: "critic_budget_exhausted" }, settled: true, complete: false,
        publication: { state: "open", blockers: [] },
      });
    }
  });

  it("is held back by a deferral that names no cause, although its coverage is settled, and says how to name one", () => {
    expect(reportRun(open, uncaused, STOPPED, [])).toEqual({
      status: { runStatus: "incomplete", incompleteReason: null }, settled: true, complete: false,
      publication: {
        state: "open",
        blockers: [
          `coverage ledger holds deferred units that name no cause: ${planned.coverage_id} — record each one's cause with ` +
            `\`defer --unit <id> --cause <token> --reason <text>\`; the tokens are ${SECURITY_INCOMPLETE_REASONS.join(", ")}`,
        ],
      },
    });
    // It reads so while a critic holds the run back too: the missing cause is a fact of the ledger.
    expect(reportRun(open, uncaused, NEVER, [])).toMatchObject({
      status: { runStatus: "incomplete", incompleteReason: null },
      publication: { blockers: [expect.stringContaining("name no cause"), expect.stringContaining(NO_ANSWER)] },
    });
    // While other work is open the run is in progress, not incomplete.
    expect(reportRun(open, sortLedger([...uncaused, excluded]), STOPPED, [])).toMatchObject({
      status: { runStatus: "in_progress", incompleteReason: null },
      publication: { blockers: [expect.stringContaining(UNCONFIRMED), expect.stringContaining("name no cause")] },
    });
  });

  it("is ready exactly when `run.json` can hold its status as published, whatever states its units and its critic are in", () => {
    const states = Object.values(aUnitInEveryState());
    const standings: readonly CriticStanding[] = [
      STOPPED, NEVER, WAIVED, WORK_DEFERRED,
      { kind: "outdated", unjudged: [planned.coverage_id] },
      { kind: "work-open", namedUnits: [planned.coverage_id], open: [planned.coverage_id] },
    ];
    fc.assert(fc.property(fc.subarray(states, { minLength: 1 }), fc.constantFrom(...standings), (units, critic) => {
      const report = reportRun(open, sortLedger(units), critic, []);
      const recorded = parseSecurityRunMetadata({ ...open, ...report.status, published: true });
      expect(report.publication).toEqual({ state: "open", blockers: recorded.ok ? [] : expect.arrayContaining([expect.any(String)]) });
    }), { numRuns: 300 });
  });

  it("lists the claims' blockers first, then the ledger's, then the critic's, each with what to do about it", () => {
    expect(reportRun(open, sortLedger([planned, excluded]), NEVER, [CLAIM])).toEqual({
      status: { runStatus: "in_progress", incompleteReason: null }, settled: false, complete: false,
      publication: { state: "open", blockers: [CLAIM, OPEN_WORK, `${UNCONFIRMED} — ${REMEDY}`, expect.stringContaining(`${NO_ANSWER} — `)] },
    });
  });
});

describe("INV-R2, INV-R3: a published run reports what was committed, and facts", () => {
  const published = aRunMetadata({ runStatus: "complete", published: true });

  it("stays complete and settled over an exclusion no critic confirmed, and says so without a remedy", () => {
    expect(reportRun(published, [excluded], STOPPED, [])).toEqual({
      status: { runStatus: "complete", incompleteReason: null }, settled: true, complete: true,
      publication: { state: "published", disclosures: [UNCONFIRMED] },
    });
  });

  it("stays complete when it was published before the critic's answer was recorded, and says so without a remedy (ADR-0218)", () => {
    expect(reportRun(published, confirmed, NEVER, [])).toEqual({
      status: { runStatus: "complete", incompleteReason: null }, settled: true, complete: true,
      publication: { state: "published", disclosures: [NO_ANSWER] },
    });
  });

  it("keeps the committed reason of an incomplete run", () => {
    const incomplete = aRunMetadata({ runStatus: "incomplete", incompleteReason: "validation_budget_exhausted", published: true });
    expect(reportRun(incomplete, uncaused, STOPPED, [CLAIM])).toEqual({
      status: { runStatus: "incomplete", incompleteReason: "validation_budget_exhausted" }, settled: true, complete: false,
      publication: { state: "published", disclosures: [CLAIM, `coverage ledger holds deferred units that name no cause: ${planned.coverage_id}`] },
    });
  });

  it("discloses nothing when its records support it", () => {
    expect(reportRun(published, confirmed, STOPPED, []).publication).toEqual({ state: "published", disclosures: [] });
  });
});
