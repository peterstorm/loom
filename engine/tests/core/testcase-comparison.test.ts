/**
 * Testcase Comparison (ADR-0118), example by example: the exact wire form
 * the receipt and the ledger carry. The comparison rule itself is
 * property-tested in `testcase-comparison.property.test.ts`; how a report
 * becomes identities, and which files get a baseline arm, are
 * `baseline-arm.test.ts`'s.
 */

import { describe, expect, it } from "vitest";
import { parseGitSha } from "../../src/core/git-sha";
import {
  MAX_RECORDED_TESTCASES,
  parseRecordedComparisons,
  parseTestcaseComparisons,
  parseTestcaseIdentity,
  type TestcaseComparison,
} from "../../src/core/testcase-comparison";
import { gitSha } from "../fixtures/git-sha";

const WINDOW_TS = "src/window.test.ts";

describe("parseTestcaseComparisons: the wire form, all or nothing", () => {
  const identity = (name: string) => {
    const minted = parseTestcaseIdentity(name);
    if (minted === null) throw new Error("fixture names are never blank");
    return minted;
  };
  const valid: TestcaseComparison = {
    file: WINDOW_TS,
    baselineRevision: gitSha("3".repeat(40)),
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

  it("reads a ledger line's field as its comparisons, or as unreadable: never as none", () => {
    expect(parseRecordedComparisons(wire({ kind: "compared", comparisons: [valid] }))).toEqual({ kind: "compared", comparisons: [valid] });
    for (const damaged of [{ kind: "compared", comparisons: [] }, { kind: "compared", comparisons: [{ ...valid, file: "" }] }, [valid], "compared", null]) {
      expect(parseRecordedComparisons(wire(damaged)), JSON.stringify(damaged)).toEqual({ kind: "unreadable" });
    }
  });
});

describe("parseGitSha: the one point that mints a GitSha", () => {
  it("mints an exact SHA-1 or SHA-256 object id and nothing else", () => {
    expect(parseGitSha("a".repeat(40))).toBe("a".repeat(40));
    expect(parseGitSha("b".repeat(64))).toBe("b".repeat(64));
    for (const raw of ["HEAD", "A".repeat(40), "a".repeat(39), "a".repeat(41), ` ${"a".repeat(40)}`, 40, null, undefined]) {
      expect(parseGitSha(raw), String(raw)).toBeNull();
    }
  });
});
