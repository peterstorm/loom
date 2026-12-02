/**
 * Testcase Comparison (ADR-0118), example by example: the exact wire form
 * the receipt and the ledger carry. The comparison rule itself is
 * property-tested in `testcase-comparison.property.test.ts`; how a report
 * becomes identities, and which files get a baseline arm, are
 * `baseline-arm.test.ts`'s.
 */

import { describe, expect, it } from "vitest";
import {
  MAX_RECORDED_TESTCASES,
  parseTestcaseComparisons,
  parseTestcaseIdentity,
  type TestcaseComparison,
} from "../../src/core/testcase-comparison";

const WINDOW_TS = "src/window.test.ts";

describe("parseTestcaseComparisons: the wire form, all or nothing", () => {
  const identity = (name: string) => {
    const minted = parseTestcaseIdentity(name);
    if (minted === null) throw new Error("fixture names are never blank");
    return minted;
  };
  const valid: TestcaseComparison = {
    file: WINDOW_TS,
    baselineRevision: "3".repeat(40),
    baseline: { kind: "observed", testcases: [{ identity: identity("late"), outcome: "passed" }] },
    current: { kind: "unobserved", reason: "not-collected" },
  };
  const wire = (value: unknown): unknown => JSON.parse(JSON.stringify(value));

  it("round-trips through JSON", () => {
    expect(parseTestcaseComparisons(wire([valid]))).toEqual([valid]);
    expect(parseTestcaseComparisons([])).toEqual([]);
  });

  it.each<[string, unknown]>([
    ["no list", { ...valid }],
    ["an extra key", [{ ...valid, credited: 9 }]],
    ["a revision that is no exact SHA", [{ ...valid, baselineRevision: "HEAD" }]],
    ["an empty file", [{ ...valid, file: "" }]],
    ["an unknown reason", [{ ...valid, current: { kind: "unobserved", reason: "flaky" } }]],
    ["an unknown outcome", [{ ...valid, baseline: { kind: "observed", testcases: [{ identity: "late", outcome: "ran" }] } }]],
    ["a blank identity", [{ ...valid, baseline: { kind: "observed", testcases: [{ identity: " ", outcome: "passed" }] } }]],
    ["an unbounded identity", [{ ...valid, baseline: { kind: "observed", testcases: [{ identity: "x".repeat(201), outcome: "passed" }] } }]],
    ["more testcases than the bound", [{
      ...valid,
      baseline: { kind: "observed", testcases: Array.from({ length: MAX_RECORDED_TESTCASES + 1 }, () => ({ identity: "late", outcome: "passed" })) },
    }]],
    ["one file twice", [valid, { ...valid, file: `./${WINDOW_TS}` }]],
  ])("refuses %s", (_label, raw) => {
    expect(parseTestcaseComparisons(wire(raw))).toBeNull();
  });
});
