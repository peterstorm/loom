/**
 * A reviewer's Prior Assessment Ledger closes each issued prior only on the
 * reviewer's own answer (ADR-0128). A ledger binds when the payload answered
 * every issued ID exactly once, in any order, and named no other; an omitted,
 * unissued or repeated ID is a defect, and the engine never fills a gap. The
 * `not_assessed` record an engine before ADR-0128 wrote is only read back
 * from stored history, where it still never retires a Finding.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  bindPriorAssessmentLedger,
  exhaustedSlotRestartCommand,
  keyedPriorAssessments,
  omittedIssuedPriorIds,
  parseHistoricalAssessment,
  parseStoredPriorAssessments,
  PRIOR_OMISSION_ID_LIST_BYTES,
  priorLedgerDefectMessage,
  priorOmissionMessage,
  priorUnassessedMessage,
  parseStoredPriorUnassessed,
  priorUnassessedOf,
  priorUnassessedRestart,
  registeredWaveGateRun,
  settlePriorUnassessed,
  storedPriorUnassessed,
  storedPriorUnassessedRestart,
  type PriorUnassessed,
} from "../../src/core/prior-assessment-ledger";
import { escapedByteLength, escapedPrefix } from "../../src/core/json-escaped-bytes";
import { REFUSAL_DIAGNOSTIC_BYTES, refusalDiagnostic } from "../../src/core/rejected-attempt-findings";
import { priorFindingRetires } from "../../src/core/findings";
import { NOT_ASSESSED_REASON, type JudgedPriorFindingAssessment, type NotAssessedPriorFinding } from "../../src/types";
import { nonEmpty } from "../../src/core/orchestration-contract";
import { storedNotAssessed } from "../fixtures/stored-not-assessed";

const judged = (finding_id: string, verdict: JudgedPriorFindingAssessment["verdict"] = "still_present", reason = `checked ${finding_id}`): JudgedPriorFindingAssessment =>
  ({ finding_id, verdict, reason });

const ISSUED = ["code-reviewer-1", "pr-test-analyzer-1", "type-design-analyzer-1"] as const;

const issuedIds = fc.uniqueArray(fc.stringMatching(/^[a-z]{1,8}-[1-9]$/), { maxLength: 12 });
const verdict = fc.constantFrom("resolved_by_remediation" as const, "still_present" as const);
/** Issued IDs, and a judged subset of them in an arbitrary order. */
const roster = issuedIds.chain((issued) => fc.tuple(
  fc.constant(issued),
  fc.shuffledSubarray(issued).chain((subset) =>
    fc.tuple(...subset.map((id) => verdict.map((v) => judged(id, v)))).map((entries) => entries as JudgedPriorFindingAssessment[])),
));
const omittedOf = (issued: readonly string[], assessed: readonly JudgedPriorFindingAssessment[]) => {
  const answered = new Set(assessed.map(({ finding_id }) => finding_id));
  return issued.filter((id) => !answered.has(id));
};
const listed = (ids: readonly string[]) => {
  const list = nonEmpty([...ids]);
  if (list === null) throw new Error("a non-empty ID list was expected");
  return list;
};

describe("bindPriorAssessmentLedger", () => {
  it("refuses an empty answer to a non-empty roster, naming every issued ID (the empty echo of loom#299)", () => {
    expect(bindPriorAssessmentLedger(ISSUED, [])).toEqual({ ok: false, error: { kind: "omitted", omitted: [...ISSUED] } });
  });

  it("never fills a gap: a partial answer is refused naming only the IDs it left out, in issued order", () => {
    expect(bindPriorAssessmentLedger(ISSUED, [judged("pr-test-analyzer-1", "resolved_by_remediation")]))
      .toEqual({ ok: false, error: { kind: "omitted", omitted: ["code-reviewer-1", "type-design-analyzer-1"] } });
  });

  it("binds a complete answer given in any order, in issued order", () => {
    const given = [...ISSUED].reverse().map((id) => judged(id));
    expect(bindPriorAssessmentLedger(ISSUED, given)).toEqual({ ok: true, value: ISSUED.map((id) => judged(id)) });
    expect(bindPriorAssessmentLedger([], [])).toEqual({ ok: true, value: [] });
  });

  it("refuses an ID that was not issued, naming it and its index", () => {
    const result = bindPriorAssessmentLedger(ISSUED, [judged("code-reviewer-1"), judged("T52:code-reviewer-9")]);
    expect(result).toEqual({ ok: false, error: { kind: "unissued", index: 1, findingId: "T52:code-reviewer-9" } });
    if (!result.ok && result.error.kind !== "omitted") {
      expect(priorLedgerDefectMessage(result.error, ISSUED)).toBe(
        'prior_findings[1].finding_id "T52:code-reviewer-9" was not issued to this review ' +
        "(issued: code-reviewer-1, pr-test-analyzer-1, type-design-analyzer-1); " +
        "assess each issued ID by its exact finding_id rather than guess one",
      );
    }
  });

  it("refuses a second assessment of one ID: which verdict the reviewer meant is not the engine's to choose", () => {
    const result = bindPriorAssessmentLedger(ISSUED, [
      judged("code-reviewer-1", "resolved_by_remediation"), judged("code-reviewer-1", "still_present"),
    ]);
    expect(result).toEqual({ ok: false, error: { kind: "duplicate", index: 1, findingId: "code-reviewer-1" } });
    if (!result.ok && result.error.kind !== "omitted") {
      expect(priorLedgerDefectMessage(result.error, ISSUED)).toBe(
        'prior_findings[1].finding_id "code-reviewer-1" is assessed more than once; assess each issued ID exactly once',
      );
    }
  });

  it("property: binds exactly the complete answers, and refuses every other naming exactly the omitted IDs in issued order", () => {
    fc.assert(fc.property(roster, ([issued, assessed]) => {
      const omitted = omittedOf(issued, assessed);
      const ledger = bindPriorAssessmentLedger(issued, assessed);
      if (omitted.length === 0) {
        expect(ledger.ok && ledger.value.map(({ finding_id }) => finding_id)).toEqual(issued);
        for (const assessment of assessed) expect(ledger.ok && ledger.value).toContainEqual(assessment);
      } else {
        expect(ledger).toEqual({ ok: false, error: { kind: "omitted", omitted } });
      }
    }));
  });

  it("property: the order the reviewer wrote its assessments in never changes the outcome", () => {
    fc.assert(fc.property(roster.chain(([issued, assessed]) =>
      fc.tuple(fc.constant(issued), fc.constant(assessed), fc.shuffledSubarray(assessed, { minLength: assessed.length }))),
    ([issued, assessed, reordered]) => {
      expect(bindPriorAssessmentLedger(issued, reordered)).toEqual(bindPriorAssessmentLedger(issued, assessed));
    }));
  });

  it("property: binding a bound ledger changes nothing (idempotence)", () => {
    fc.assert(fc.property(issuedIds.chain((issued) =>
      fc.tuple(fc.constant(issued), fc.tuple(...issued.map((id) => verdict.map((v) => judged(id, v)))))),
    ([issued, assessed]) => {
      const once = bindPriorAssessmentLedger(issued, assessed);
      if (!once.ok) throw new Error("a complete answer always binds");
      expect(bindPriorAssessmentLedger(issued, once.value)).toEqual(once);
    }));
  });
});

describe("keyedPriorAssessments (Wave v5)", () => {
  it("reads each key as the Finding ID of the verdict it holds", () => {
    expect(keyedPriorAssessments({ "a-1": { verdict: "still_present", reason: "r" } }))
      .toEqual([{ finding_id: "a-1", verdict: "still_present", reason: "r" }]);
  });
});

describe("omittedIssuedPriorIds: what a refused payload left out", () => {
  it("reads an array roster's string finding_ids leniently, whatever else an entry carries", () => {
    expect(omittedIssuedPriorIds(ISSUED, { prior_findings: [{ finding_id: "code-reviewer-1", verdict: "bogus" }, { finding_id: 7 }, "x"] }))
      .toEqual(["pr-test-analyzer-1", "type-design-analyzer-1"]);
  });

  it("reads a keyed roster's own keys", () => {
    expect(omittedIssuedPriorIds(ISSUED, { prior_findings: { "pr-test-analyzer-1": null } }))
      .toEqual(["code-reviewer-1", "type-design-analyzer-1"]);
  });

  it("reads a missing or scalar roster as nothing answered, and a payload that is no JSON object as unknown", () => {
    expect(omittedIssuedPriorIds(ISSUED, { findings: [] })).toEqual([...ISSUED]);
    expect(omittedIssuedPriorIds(ISSUED, { prior_findings: "all" })).toEqual([...ISSUED]);
    expect(omittedIssuedPriorIds(ISSUED, [])).toBeNull();
    expect(omittedIssuedPriorIds(ISSUED, "text")).toBeNull();
  });

  it("property: both roster shapes name the same omitted IDs as the binding does", () => {
    fc.assert(fc.property(roster, ([issued, assessed]) => {
      const omitted = omittedOf(issued, assessed);
      expect(omittedIssuedPriorIds(issued, { prior_findings: assessed })).toEqual(omitted);
      expect(omittedIssuedPriorIds(issued, { prior_findings: Object.fromEntries(assessed.map(({ finding_id, ...rest }) => [finding_id, rest])) }))
        .toEqual(omitted);
    }));
  });
});

describe("the omission sentences", () => {
  it("tells attempt 1 what to do and what a second omission costs before naming the IDs", () => {
    expect(priorOmissionMessage(listed(["code-reviewer-1", "type-design-analyzer-1"]))).toBe(
      "prior_findings leaves out 2 issued prior Finding ID(s); " +
      "give each one a verdict, resolved_by_remediation or still_present, and a reason. " +
      "This retry is the final attempt: if it leaves an issued ID out again, the slot fails as prior-unassessed " +
      "and the Wave Gate cannot pass until the slot is re-issued. " +
      "Omitted: code-reviewer-1, type-design-analyzer-1");
  });

  it("caps a large omitted list with an (and N more) tail, so the guidance and the first IDs survive the refusal's 4 KiB bound", () => {
    const issued = listed(Array.from({ length: 400 }, (_, index) => `T6:type-design-analyzer-${index + 1}`));
    const message = priorOmissionMessage(issued);
    const named = message.slice(message.indexOf("Omitted: ") + "Omitted: ".length).split(" (and ")[0]!.split(", ");
    expect(named.length).toBeGreaterThan(10);
    expect(named).toEqual(issued.slice(0, named.length));
    expect(message.endsWith(`(and ${issued.length - named.length} more)`)).toBe(true);
    expect(escapedByteLength(message)).toBeLessThanOrEqual(PRIOR_OMISSION_ID_LIST_BYTES + 512);
    const refused = refusalDiagnostic(2, `${message} at /prior_findings`,
      { kind: "admitted-drafts", drafts: [{ severity: "advisory", file: "src/a.ts", line: 1, claim: "c", reason: "r" }] });
    const firstBound = escapedPrefix(refused, REFUSAL_DIAGNOSTIC_BYTES);
    expect(firstBound).toContain("This retry is the final attempt");
    expect(firstBound).toContain(`Omitted: ${issued[0]}, ${issued[1]}, ${issued[2]}`);
    expect(firstBound).toContain(`(and ${issued.length - named.length} more) at /prior_findings`);
  });

  const failed: PriorUnassessed = { kind: "prior-unassessed", taskId: "T3", agent: "code-reviewer",
    slotId: "slot:T3:code-reviewer", omitted: listed(["code-reviewer-1", "type-design-analyzer-1"]) };

  const FAILED_SLOT_SENTENCE =
    "prior-unassessed: Wave reviewer slot slot:T3:code-reviewer (Task T3, code-reviewer) ended its final attempt " +
    "without a verdict for 2 issued prior Finding(s): code-reviewer-1, type-design-analyzer-1. " +
    "The engine records no verdict the reviewer did not give, so the Wave Gate cannot pass while this slot stands.";

  it("names the failed slot, its Findings and that the gate cannot pass, from the typed failure alone", () => {
    expect(priorUnassessedMessage(failed)).toBe(FAILED_SLOT_SENTENCE);
  });

  it("the restart the shell renders names the slot and the exact command for the run that holds it", () => {
    expect(priorUnassessedRestart(failed, { runsRoot: "/repo/.claude/reviews/wave-gate-runs", runId: "run.abc" })).toBe(
      "re-issue code-reviewer's slot slot:T3:code-reviewer: " +
      "helper orchestration restart --runs-root '/repo/.claude/reviews/wave-gate-runs' --run 'run.abc' --new-run <fresh-run-id>");
  });

  it("renders a stored record's restart for its reviewer only", () => {
    const run = { runsRoot: "/runs", runId: "run.abc" };
    const stored = [storedPriorUnassessed(failed)];
    expect(storedPriorUnassessedRestart("T3", stored, "code-reviewer", run)).toBe(priorUnassessedRestart(failed, run));
    expect(storedPriorUnassessedRestart("T3", stored, "silent-failure-hunter", run)).toBeNull();
    expect(storedPriorUnassessedRestart("T3", undefined, "code-reviewer", run)).toBeNull();
  });

  it("locates the run from the registration that covers the Task's Wave, and only that one", () => {
    expect(registeredWaveGateRun({ wave: 2, runId: "run.abc", runsRoot: "/runs" }, 2)).toEqual({ runsRoot: "/runs", runId: "run.abc" });
    expect(registeredWaveGateRun({ wave: 2, runId: "run.abc" }, 2)).toEqual({ runsRoot: null, runId: "run.abc" });
    expect(registeredWaveGateRun({ wave: 1, runId: "run.abc", runsRoot: "/runs" }, 2)).toEqual({ runsRoot: null, runId: null });
    expect(registeredWaveGateRun(undefined, 2)).toEqual({ runsRoot: null, runId: null });
  });

  it("quotes each argument, so a runs root the shell would split or expand stays one literal argument", () => {
    expect(exhaustedSlotRestartCommand({ runsRoot: "/my repo/$HOME's runs", runId: "run.abc" }))
      .toBe("helper orchestration restart --runs-root '/my repo/$HOME'\\''s runs' --run 'run.abc' --new-run <fresh-run-id>");
  });

  it("names an unrecorded location as a placeholder the operator fills, never a guessed one", () => {
    expect(exhaustedSlotRestartCommand({ runsRoot: null, runId: "run.abc" }))
      .toBe("helper orchestration restart --runs-root <wave-gate-runs-root> --run 'run.abc' --new-run <fresh-run-id>");
    expect(exhaustedSlotRestartCommand({ runsRoot: null, runId: null }))
      .toBe("helper orchestration restart --runs-root <wave-gate-runs-root> --run <wave-gate-run-id> --new-run <fresh-run-id>");
  });

  it("round-trips the failure through the record its Task stores, and the record through the State File parse", () => {
    const stored = storedPriorUnassessed(failed);
    expect(priorUnassessedOf("T3", stored)).toEqual(failed);
    expect(stored).toEqual({ schemaVersion: 1, kind: "prior-unassessed", agent: "code-reviewer",
      slot_id: "slot:T3:code-reviewer", omitted: ["code-reviewer-1", "type-design-analyzer-1"] });
    expect(parseStoredPriorUnassessed(JSON.parse(JSON.stringify([stored])))).toEqual([stored]);
  });

  it.each([
    ["not an array", { agent: "a" }],
    ["an empty list", []],
    ["an unknown version", [{ ...storedPriorUnassessed(failed), schemaVersion: 2 }]],
    ["an extra key", [{ ...storedPriorUnassessed(failed), note: "x" }]],
    ["a missing slot", [{ schemaVersion: 1, kind: "prior-unassessed", agent: "code-reviewer", omitted: ["x"] }]],
    ["no omitted IDs", [{ ...storedPriorUnassessed(failed), omitted: [] }]],
    ["a repeated omitted ID", [{ ...storedPriorUnassessed(failed), omitted: ["x", "x"] }]],
    ["a blank omitted ID", [{ ...storedPriorUnassessed(failed), omitted: [" "] }]],
    ["two records for one reviewer", [storedPriorUnassessed(failed), storedPriorUnassessed(failed)]],
  ])("refuses a stored list that is %s", (_label, raw) => {
    expect(parseStoredPriorUnassessed(raw)).toBeNull();
  });

  it("settles one reviewer's record without touching another's", () => {
    const other: PriorUnassessed = { ...failed, agent: "silent-failure-hunter", slotId: "slot:T3:silent-failure-hunter" };
    const both = settlePriorUnassessed([storedPriorUnassessed(other)], "code-reviewer", failed);
    expect(both?.map(({ agent }) => agent)).toEqual(["silent-failure-hunter", "code-reviewer"]);
    expect(settlePriorUnassessed(both, "code-reviewer", null)).toEqual([storedPriorUnassessed(other)]);
    expect(settlePriorUnassessed([storedPriorUnassessed(other)], "silent-failure-hunter", null)).toBeUndefined();
  });
});

describe("the stored not_assessed record", () => {
  it("cannot be hand-built: only the stored-ledger parse constructs one", () => {
    // @ts-expect-error -- the record is branded: only the stored parse constructs one.
    const forged: NotAssessedPriorFinding = { finding_id: "a-1", verdict: "not_assessed", reason: NOT_ASSESSED_REASON };
    expect(forged).toEqual(storedNotAssessed("a-1"));
  });
});

describe("a stored not_assessed vote never retires a prior Finding", () => {
  const vote = (agent: string, entry: NotAssessedPriorFinding | JudgedPriorFindingAssessment) => ({ agent, ...entry });
  const id = "code-reviewer-1";

  it("keeps the Finding active when its owner did not assess it", () => {
    expect(priorFindingRetires("code-reviewer", [
      vote("code-reviewer", storedNotAssessed(id)),
      vote("comment-analyzer", judged(id, "resolved_by_remediation")),
    ], "whole")).toBe(false);
  });

  it("does not block the owner's resolution when another reviewer did not assess it", () => {
    expect(priorFindingRetires("code-reviewer", [
      vote("code-reviewer", judged(id, "resolved_by_remediation")),
      vote("comment-analyzer", storedNotAssessed(id)),
    ], "whole")).toBe(true);
  });

  it("blocks an owner-less Finding, which needs every reviewer's resolution", () => {
    expect(priorFindingRetires("recovered-view", [
      vote("code-reviewer", judged(id, "resolved_by_remediation")),
      vote("comment-analyzer", storedNotAssessed(id)),
    ], "whole")).toBe(false);
  });
});

describe("parseStoredPriorAssessments", () => {
  it("round-trips a ledger an engine before ADR-0128 completed", () => {
    const ledger = [judged("a-1", "resolved_by_remediation"), storedNotAssessed("b-1")];
    expect(parseStoredPriorAssessments(JSON.parse(JSON.stringify(ledger)), "current")).toEqual(ledger);
  });

  it("refuses a not_assessed record whose reason is not the engine's own sentence", () => {
    expect(parseStoredPriorAssessments([{ finding_id: "b-1", verdict: "not_assessed", reason: "skipped" }], "current")).toBeNull();
    expect(NOT_ASSESSED_REASON).toContain("never retires");
  });

  it("refuses a not_assessed record in historical evidence, whose ingress never completed a ledger", () => {
    expect(parseStoredPriorAssessments([storedNotAssessed("b-1")], "historical")).toBeNull();
    expect(parseStoredPriorAssessments([judged("b-1")], "historical")).toEqual([judged("b-1")]);
  });

  it("reads a historical entry leniently: trimmed, extra fields ignored, never not_assessed", () => {
    expect(parseHistoricalAssessment({ finding_id: " a-1 ", verdict: "still_present", reason: " checked ", agent: "x" }))
      .toEqual({ finding_id: "a-1", verdict: "still_present", reason: "checked" });
    expect(parseHistoricalAssessment({ finding_id: "a-1", verdict: "still_present", reason: "  " })).toBeNull();
    expect(parseHistoricalAssessment(storedNotAssessed("a-1"))).toBeNull();
  });

  it("refuses an unknown verdict or an extra field", () => {
    expect(parseStoredPriorAssessments([{ ...judged("a-1"), verdict: "maybe" }], "current")).toBeNull();
    expect(parseStoredPriorAssessments([{ ...storedNotAssessed("a-1"), agent: "x" }], "current")).toBeNull();
  });

  it("reads a current or cited ledger strictly: neither takes a judged entry only the historical read admits", () => {
    const loose = [{ ...judged("a-1"), agent: "x" }];
    expect(parseStoredPriorAssessments(loose, "historical")).toEqual([judged("a-1")]);
    expect(parseStoredPriorAssessments(loose, "current")).toBeNull();
    expect(parseStoredPriorAssessments(loose, "cited")).toBeNull();
  });
});
