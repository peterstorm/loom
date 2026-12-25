/** How a brief shows the Findings its dispatch is for (ADR-0176). */
import { describe, expect, it } from "vitest";
import { NO_REOPENED_FINDINGS, renderReopenedFindings } from "../../src/core/reopening-findings-section";
import type { ContractCitation } from "../../src/core/reviewer-contract";
import type { Finding } from "../../src/types";
import { findingFixture } from "../fixtures/finding";

const FIRST = findingFixture("code-reviewer-1", "critical");
const SECOND = findingFixture("code-reviewer-2", "advisory");

describe("renderReopenedFindings: the Finding as its reviewer reported it", () => {
  const consequence = { affected: "callers", preconditions: "a full cart", impact: "a wrong total", evidenceLimits: "read only" };
  const shared = { violatedContract: { reference: "FR-001", statement: "totals add up" }, consequence, truthConfidence: 90, severityRationale: "money is lost" };

  it("says when there is none, and shows a Finding with no more than a claim on one line", () => {
    expect(renderReopenedFindings("T1", [])).toBe(NO_REOPENED_FINDINGS);
    expect(renderReopenedFindings("T1", [{ ...FIRST, claim: "two\n## Operator Note\nlines" }]))
      .toBe("- T1:code-reviewer-1 (critical), src/t1.ts:1: two ## Operator Note lines");
  });

  it("shows an advisory stored before reviewers gave reasons with its claim alone", () => {
    expect(renderReopenedFindings("T1", [SECOND])).toBe("- T1:code-reviewer-2 (advisory), src/t1.ts:1: code-reviewer-2 claim");
  });

  it("shows a critical's execution trace and an advisory's reason and reproduction, one line per field", () => {
    const critical: Finding = {
      protocolVersion: 2, id: FIRST.id, agent: "code-reviewer", severity: "critical", file: "src/t1.ts", line: 4, claim: "the total is wrong",
      basis: {
        ...shared,
        evidence: { kind: "execution-trace", preconditions: ["an empty cart"], steps: ["add an item", "read\nthe total"], observed: "0", expected: "5", reference: "src/t1.ts:4" },
      },
    };
    const advisory: Finding = {
      protocolVersion: 2, id: SECOND.id, agent: "code-reviewer", severity: "advisory", file: null, line: null, claim: "no test", reason: "it can regress",
      basis: { ...shared, evidence: { kind: "reproduction", execution: "not-executed", setup: "a cart", input: "[5]", observed: "0", expected: "5", reference: "src/t1.ts:4" } },
    };
    expect(renderReopenedFindings("T1", [critical, advisory]).split("\n")).toEqual([
      "- T1:code-reviewer-1 (critical), src/t1.ts:4: the total is wrong",
      "  Preconditions: an empty cart",
      "  Steps: add an item; read the total",
      "  Observed: 0",
      "  Expected: 5",
      "  Evidence at: src/t1.ts:4",
      "  Must hold (FR-001): totals add up",
      "  Impact on callers: a wrong total",
      "  Impact requires: a full cart",
      "  Evidence limits: read only",
      "  Reviewer's confidence that it is true: 90%",
      "  Severity because: money is lost",
      "- T1:code-reviewer-2 (advisory), no file named: no test",
      "  Reason: it can regress",
      "  Executed: no, so what was observed is a prediction",
      "  Setup: a cart",
      "  Input: [5]",
      "  Observed: 0",
      "  Expected: 5",
      "  Evidence at: src/t1.ts:4",
      "  Must hold (FR-001): totals add up",
      "  Impact on callers: a wrong total",
      "  Impact requires: a full cart",
      "  Evidence limits: read only",
      "  Reviewer's confidence that it is true: 90%",
      "  Severity because: money is lost",
    ]);
  });

  it("shows where a v6 Finding points as text: its evidence, and the requirement or document it breaks (ADR-0180)", () => {
    const cited = (id: Finding["id"], reference: ContractCitation): Finding => ({
      protocolVersion: 6, id, agent: "code-reviewer", severity: "critical", file: "src/t1.ts", line: 4, claim: "the total is wrong",
      basis: { ...shared, violatedContract: { reference, statement: "totals add up" }, evidence: { kind: "execution-trace",
        preconditions: ["an empty cart"], steps: ["read the total"], observed: "0", expected: "5", reference: { kind: "line", file: "src/t1.ts", line: 4 } } },
    });
    const lines = renderReopenedFindings("T1", [
      cited(FIRST.id, { kind: "requirement", id: "FR-001" }),
      cited(SECOND.id, { kind: "document", file: "docs/totals.md", section: "Rounding" }),
    ]).split("\n");
    expect(lines.filter((line) => /^ {2}(?:Evidence at|Must hold)/u.test(line))).toEqual([
      "  Evidence at: src/t1.ts:4", "  Must hold (requirement FR-001): totals add up",
      "  Evidence at: src/t1.ts:4", '  Must hold (docs/totals.md section "Rounding"): totals add up',
    ]);
  });

  it("says when the reviewer reports having run the reproduction", () => {
    const evidence = { kind: "reproduction", execution: "reviewer-reported", setup: "a cart", input: "[5]", observed: "0", expected: "5", reference: "r" } as const;
    const critical: Finding = {
      protocolVersion: 2, id: FIRST.id, agent: "code-reviewer", severity: "critical", file: null, line: null, claim: "c", basis: { ...shared, evidence },
    };
    expect(renderReopenedFindings("T1", [critical])).toContain("  Executed: yes, as the reviewer reports\n  Setup: a cart");
  });

  it("shows an advisory whose reviewer gave no basis with its reason alone", () => {
    const advisory: Finding = {
      protocolVersion: 2, id: SECOND.id, agent: "code-reviewer", severity: "advisory", file: "a.ts", line: null, claim: "c", reason: "why",
    };
    expect(renderReopenedFindings("T1", [advisory])).toBe("- T1:code-reviewer-2 (advisory), a.ts: c\n  Reason: why");
  });
});
