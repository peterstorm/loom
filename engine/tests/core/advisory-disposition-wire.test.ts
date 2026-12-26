/**
 * The advisory disposition record on the wire (ADR-0090, ADR-0131): the one
 * constructor of a current record, and the State File parser that keeps a
 * version 1 record's exact bytes and builds a version 2 record through it.
 */
import { describe, expect, it } from "vitest";
import { MAX_ANCHOR_LINES, dispositionAnchor } from "../../src/core/advisory-anchor";
import { advisoryDisposition, parseAdvisoryDispositions, type AdvisoryDispositionInput } from "../../src/core/advisory-disposition-wire";
import { parseTaskGraph } from "../../src/state-file-wire";
import { graphFixture } from "../fixtures/task-lifecycle";
import { value } from "../fixtures/parse-result";
import { ADVISORY, DIGEST, FINDING_REF, LEGACY, LINES_ANCHOR, artifacts, disposition, fixed, input, task } from "../fixtures/advisory-disposition";

describe("advisoryDisposition: the one constructor of a current record", () => {
  it("builds each arm in the State File field order", () => {
    expect(JSON.stringify(disposition())).toBe(JSON.stringify({
      schemaVersion: 2, wave: 1, advisory: FINDING_REF, decision: "deferred", reason: "out of scope",
      target: { kind: "task", taskId: "T4" }, anchor: LINES_ANCHOR,
    }));
    expect(fixed()).toMatchObject({ decision: "fixed", target: null, anchor: null });
    expect(fixed()).not.toHaveProperty("instruction");
    expect(disposition({ decision: "fixed", target: null, anchor: null, instruction: "yes, fix it" })).toMatchObject({ decision: "fixed", instruction: "yes, fix it" });
    expect(disposition({ decision: "dismissed", target: null })).toMatchObject({ decision: "dismissed", target: null, anchor: LINES_ANCHOR });
    expect(disposition({ target: { kind: "after-run" } })).toMatchObject({ target: { kind: "after-run" } });
    const spec = { kind: "spec-check-high", claim: "FR-002 is only partly met" } as const;
    expect(disposition({ advisory: spec, anchor: null })).toMatchObject({ advisory: spec, decision: "deferred", anchor: null });
    expect(disposition({ advisory: spec, decision: "dismissed", target: null, anchor: null })).toMatchObject({ decision: "dismissed" });
  });

  it.each<[string, Partial<AdvisoryDispositionInput>]>([
    ["a Wave below 1", { wave: 0 }],
    ["an advisory that is not an object", { advisory: "T1:code-reviewer-1" }],
    ["a Task id that is not T<n>", { advisory: { ...FINDING_REF, taskId: "task-1" } }],
    ["a Finding id with a colon", { advisory: { ...FINDING_REF, findingId: "T1:x" } }],
    ["an advisory with an extra field", { advisory: { ...FINDING_REF, file: "src/t1.ts" } }],
    ["a blank spec-check claim", { advisory: { kind: "spec-check-high", claim: " " }, anchor: null }],
    ["an unknown decision", { decision: "ignored" }],
    ["a blank reason", { reason: "  " }],
    ["a reason that is too long", { reason: "x".repeat(501) }],
    ["a deferral without a target", { target: null }],
    ["a free-text target", { target: "Wave 3" }],
    ["a target naming no Task id", { target: { kind: "task", taskId: "EventId catalogue Task" } }],
    ["a target on a dismissal", { decision: "dismissed" }],
    ["a target on a fix", { decision: "fixed", anchor: null }],
    ["a deferred Finding without an anchor", { anchor: null }],
    ["a spec-check HIGH with an anchor", { advisory: { kind: "spec-check-high", claim: "c" } }],
    ["a fixed decision with an anchor", { decision: "fixed", target: null }],
    ["a blank instruction", { decision: "fixed", target: null, anchor: null, instruction: " " }],
    ["an instruction on a deferral", { instruction: "fix it" }],
    ["an instruction on a dismissal", { decision: "dismissed", target: null, instruction: "drop it" }],
    ["a malformed anchor digest", { anchor: { ...LINES_ANCHOR, digest: "A".repeat(64) } }],
    ["a lines anchor wider than five lines", { anchor: { ...LINES_ANCHOR, lineCount: 6 } }],
    ["a lines anchor of no lines", { anchor: { ...LINES_ANCHOR, lineCount: 0 } }],
    ["an unknown anchor kind", { anchor: { kind: "region", digest: DIGEST } }],
  ])("refuses %s", (_label, overrides) => {
    expect(advisoryDisposition(input(overrides)).ok).toBe(false);
  });

  it("admits every lines anchor dispositionAnchor can produce, through the constructor and back from a State File", () => {
    for (let lineCount = 1; lineCount <= MAX_ANCHOR_LINES; lineCount += 1) {
      const record = value(advisoryDisposition(input({ anchor: { ...LINES_ANCHOR, lineCount } })));
      expect(value(parseAdvisoryDispositions(JSON.parse(JSON.stringify([record]))))).toEqual([record]);
    }
    const widest = dispositionAnchor({ file: "src/t1.ts", line: 4 }, artifacts({ "src/t1.ts": "l1\nl2\nl3\nl4\nl5\nl6\nl7" }));
    expect(widest).toMatchObject({ kind: "lines", lineCount: MAX_ANCHOR_LINES });
    expect(advisoryDisposition(input({ anchor: widest })).ok).toBe(true);
  });
});

describe("parseAdvisoryDispositions: the State File field", () => {
  it("is absent when absent, keeps a version 1 record's exact bytes, and round-trips a version 2 record", () => {
    expect(parseAdvisoryDispositions(undefined)).toEqual({ ok: true, value: undefined });
    const records = [LEGACY, disposition(), fixed(), disposition({ decision: "fixed", target: null, anchor: null, instruction: "yes, fix it" })];
    const parsed = value(parseAdvisoryDispositions(JSON.parse(JSON.stringify(records))));
    expect(JSON.stringify(parsed)).toBe(JSON.stringify(records));
  });

  it.each<[string, unknown]>([
    ["a non-array", { 0: {} }],
    ["a non-object entry", ["x"]],
    ["an unknown field on a current record", [{ ...disposition(), note: "x" }]],
    ["a current record missing its anchor", [{ ...disposition(), anchor: undefined }]],
    ["a version 1 record with a current field", [{ ...LEGACY, advisory: FINDING_REF }]],
    ["a null instruction", [{ ...fixed(), instruction: null }]],
    ["an unsupported schemaVersion", [{ ...disposition(), schemaVersion: 3 }]],
    ["a current record the constructor refuses", [{ ...disposition(), target: "T4" }]],
    ["a version 1 deferral without its anchor", [{ ...LEGACY, anchor: null }]],
  ])("refuses %s", (_label, raw) => {
    expect(parseAdvisoryDispositions(JSON.parse(JSON.stringify(raw))).ok).toBe(false);
  });

  it("loads on the TaskGraph, and refuses a graph whose record the constructor refuses", () => {
    const base = graphFixture([task("T1", [ADVISORY])]);
    const records = [LEGACY, disposition()];
    const loaded = parseTaskGraph(JSON.parse(JSON.stringify({ ...base, advisory_dispositions: records })));
    expect(loaded.ok && JSON.stringify(loaded.value.advisory_dispositions)).toBe(JSON.stringify(records));
    const refused = parseTaskGraph(JSON.parse(JSON.stringify({ ...base, advisory_dispositions: [{ ...disposition(), anchor: null }] })));
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.error).toContain("advisory_dispositions[0]");
  });
});
