/**
 * The engine owns a reviewer's Prior Assessment Ledger (ADR-0110). A payload's
 * `prior_findings` may be partial, empty or in any order: the engine knows the
 * issued IDs, so it completes the ledger in issued order and records each
 * omitted ID as `not_assessed`, which never retires a Finding. Only an
 * assessment the engine cannot bind (an unissued ID, or a second assessment of
 * one ID) refuses.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  completePriorAssessmentLedger,
  notAssessed,
  notAssessedFindingIds,
  parseHistoricalAssessment,
  parseStoredPriorAssessments,
  priorLedgerDefectMessage,
} from "../../src/core/prior-assessment-ledger";
import type { NotAssessedPriorFinding } from "../../src/types";
import { priorFindingRetires } from "../../src/core/findings";
import { NOT_ASSESSED_REASON, type JudgedPriorFindingAssessment } from "../../src/types";

const judged = (finding_id: string, verdict: JudgedPriorFindingAssessment["verdict"] = "still_present", reason = `checked ${finding_id}`): JudgedPriorFindingAssessment =>
  ({ finding_id, verdict, reason });

const ISSUED = ["code-reviewer-1", "pr-test-analyzer-1", "type-design-analyzer-1"] as const;

describe("completePriorAssessmentLedger", () => {
  it("records every issued ID as not assessed when the payload assessed none (the empty echo that cost seven retries)", () => {
    expect(completePriorAssessmentLedger(ISSUED, [])).toEqual({ ok: true, value: ISSUED.map(notAssessed) });
  });

  it("keeps each judged assessment exactly and fills only the omitted IDs", () => {
    const resolved = judged("pr-test-analyzer-1", "resolved_by_remediation", "the test now exists");
    expect(completePriorAssessmentLedger(ISSUED, [resolved])).toEqual({ ok: true, value: [
      notAssessed("code-reviewer-1"), resolved, notAssessed("type-design-analyzer-1"),
    ] });
  });

  it("puts assessments given in any order into issued order", () => {
    const given = [...ISSUED].reverse().map((id) => judged(id));
    expect(completePriorAssessmentLedger(ISSUED, given)).toEqual({ ok: true, value: ISSUED.map((id) => judged(id)) });
  });

  it("refuses an ID that was not issued, naming it and its index", () => {
    const result = completePriorAssessmentLedger(ISSUED, [judged("code-reviewer-1"), judged("T52:code-reviewer-9")]);
    expect(result).toEqual({ ok: false, error: { kind: "unissued", index: 1, findingId: "T52:code-reviewer-9" } });
    if (!result.ok) {
      expect(priorLedgerDefectMessage(result.error, ISSUED)).toBe(
        'prior_findings[1].finding_id "T52:code-reviewer-9" was not issued to this review ' +
        "(issued: code-reviewer-1, pr-test-analyzer-1, type-design-analyzer-1); " +
        "omit an ID you did not assess rather than guess one — the engine records it as not_assessed",
      );
    }
  });

  it("refuses a second assessment of one ID: which verdict the reviewer meant is not the engine's to choose", () => {
    const result = completePriorAssessmentLedger(ISSUED, [
      judged("code-reviewer-1", "resolved_by_remediation"), judged("code-reviewer-1", "still_present"),
    ]);
    expect(result).toEqual({ ok: false, error: { kind: "duplicate", index: 1, findingId: "code-reviewer-1" } });
    if (!result.ok) {
      expect(priorLedgerDefectMessage(result.error, ISSUED)).toBe(
        'prior_findings[1].finding_id "code-reviewer-1" is assessed more than once; assess each issued ID at most once',
      );
    }
  });

  const issuedIds = fc.uniqueArray(fc.stringMatching(/^[a-z]{1,8}-[1-9]$/), { maxLength: 12 });
  const verdict = fc.constantFrom("resolved_by_remediation" as const, "still_present" as const);
  /** Issued IDs, and a judged subset of them in an arbitrary order. */
  const roster = issuedIds.chain((issued) => fc.tuple(
    fc.constant(issued),
    fc.shuffledSubarray(issued).chain((subset) =>
      fc.tuple(...subset.map((id) => verdict.map((v) => judged(id, v)))).map((entries) => entries as JudgedPriorFindingAssessment[])),
  ));

  it("property: the ledger covers exactly the issued IDs, in issued order", () => {
    fc.assert(fc.property(roster, ([issued, assessed]) => {
      const ledger = completePriorAssessmentLedger(issued, assessed);
      expect(ledger.ok && ledger.value.map(({ finding_id }) => finding_id)).toEqual(issued);
    }));
  });

  it("property: every judged assessment survives unchanged, and only omitted IDs become not_assessed", () => {
    fc.assert(fc.property(roster, ([issued, assessed]) => {
      const ledger = completePriorAssessmentLedger(issued, assessed);
      if (!ledger.ok) throw new Error("a subset of issued IDs always completes");
      for (const assessment of assessed) expect(ledger.value).toContainEqual(assessment);
      const judgedIds = new Set(assessed.map(({ finding_id }) => finding_id));
      expect(ledger.value.filter(({ verdict }) => verdict === "not_assessed"))
        .toEqual(issued.filter((id) => !judgedIds.has(id)).map(notAssessed));
    }));
  });

  it("property: the order the reviewer wrote its assessments in never changes the ledger", () => {
    fc.assert(fc.property(roster.chain(([issued, assessed]) =>
      fc.tuple(fc.constant(issued), fc.constant(assessed), fc.shuffledSubarray(assessed, { minLength: assessed.length }))),
    ([issued, assessed, reordered]) => {
      expect(completePriorAssessmentLedger(issued, reordered)).toEqual(completePriorAssessmentLedger(issued, assessed));
    }));
  });

  it("property: completing a complete ledger changes nothing (idempotence)", () => {
    fc.assert(fc.property(roster, ([issued, assessed]) => {
      const once = completePriorAssessmentLedger(issued, assessed);
      if (!once.ok) throw new Error("ledger expected");
      const judgedOnly = once.value.filter((entry): entry is JudgedPriorFindingAssessment => entry.verdict !== "not_assessed");
      expect(completePriorAssessmentLedger(issued, judgedOnly)).toEqual(once);
    }));
  });
});

describe("notAssessedFindingIds", () => {
  it("names exactly the IDs the engine defaulted, in ledger order", () => {
    const ledger = completePriorAssessmentLedger(ISSUED, [judged("pr-test-analyzer-1")]);
    if (!ledger.ok) throw new Error("ledger expected");
    expect(notAssessedFindingIds(ledger.value)).toEqual(["code-reviewer-1", "type-design-analyzer-1"]);
    expect(notAssessedFindingIds(ISSUED.map((id) => judged(id)))).toEqual([]);
  });
});

describe("the not_assessed record", () => {
  it("can only be minted by notAssessed: a hand-built record is not one", () => {
    // @ts-expect-error -- the record is branded: only `notAssessed` mints one.
    const forged: NotAssessedPriorFinding = { finding_id: "a-1", verdict: "not_assessed", reason: NOT_ASSESSED_REASON };
    expect(forged).toEqual(notAssessed("a-1"));
  });
});

describe("a not_assessed vote never retires a prior Finding", () => {
  const vote = (agent: string, entry: ReturnType<typeof notAssessed> | JudgedPriorFindingAssessment) => ({ agent, ...entry });
  const id = "code-reviewer-1";

  it("keeps the Finding active when its owner did not assess it", () => {
    expect(priorFindingRetires("code-reviewer", [
      vote("code-reviewer", notAssessed(id)),
      vote("comment-analyzer", judged(id, "resolved_by_remediation")),
    ], "whole")).toBe(false);
  });

  it("does not block the owner's resolution when another reviewer did not assess it", () => {
    expect(priorFindingRetires("code-reviewer", [
      vote("code-reviewer", judged(id, "resolved_by_remediation")),
      vote("comment-analyzer", notAssessed(id)),
    ], "whole")).toBe(true);
  });

  it("blocks an owner-less Finding, which needs every reviewer's resolution", () => {
    expect(priorFindingRetires("recovered-view", [
      vote("code-reviewer", judged(id, "resolved_by_remediation")),
      vote("comment-analyzer", notAssessed(id)),
    ], "whole")).toBe(false);
  });
});

describe("parseStoredPriorAssessments", () => {
  it("round-trips a completed ledger", () => {
    const ledger = [judged("a-1", "resolved_by_remediation"), notAssessed("b-1")];
    expect(parseStoredPriorAssessments(JSON.parse(JSON.stringify(ledger)), "current")).toEqual(ledger);
  });

  it("refuses a not_assessed record whose reason is not the engine's own sentence", () => {
    expect(parseStoredPriorAssessments([{ finding_id: "b-1", verdict: "not_assessed", reason: "skipped" }], "current")).toBeNull();
    expect(NOT_ASSESSED_REASON).toContain("never retires");
  });

  it("refuses a not_assessed record in historical evidence, whose ingress never completed a ledger", () => {
    expect(parseStoredPriorAssessments([notAssessed("b-1")], "historical")).toBeNull();
    expect(parseStoredPriorAssessments([judged("b-1")], "historical")).toEqual([judged("b-1")]);
  });

  it("reads a historical entry leniently: trimmed, extra fields ignored, never not_assessed", () => {
    expect(parseHistoricalAssessment({ finding_id: " a-1 ", verdict: "still_present", reason: " checked ", agent: "x" }))
      .toEqual({ finding_id: "a-1", verdict: "still_present", reason: "checked" });
    expect(parseHistoricalAssessment({ finding_id: "a-1", verdict: "still_present", reason: "  " })).toBeNull();
    expect(parseHistoricalAssessment(notAssessed("a-1"))).toBeNull();
  });

  it("refuses an unknown verdict or an extra field", () => {
    expect(parseStoredPriorAssessments([{ ...judged("a-1"), verdict: "maybe" }], "current")).toBeNull();
    expect(parseStoredPriorAssessments([{ ...notAssessed("a-1"), agent: "x" }], "current")).toBeNull();
  });
});
