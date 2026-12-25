import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { priorFindingRetires } from "../../src/core/findings";
import { keyedCitedAssessments, parseCitedAssessment, parseStoredPriorAssessments } from "../../src/core/prior-assessment-ledger";
import { REVIEWER_PAYLOAD_LIMITS } from "../../src/core/reviewer-contract";
import { storedNotAssessed } from "../fixtures/stored-not-assessed";

const vote = (agent: string, verdict: "resolved_by_remediation" | "still_present", reason = "checked") =>
  ({ agent, verdict, reason });

describe("priorFindingRetires", () => {
  it("lets the owning reviewer retire its finding over evidence-free dissent", () => {
    expect(priorFindingRetires("pr-test-analyzer", [
      vote("pr-test-analyzer", "resolved_by_remediation"),
      vote("code-reviewer", "still_present", "runner.test.ts still lacks a fake-route test"),
      vote("comment-analyzer", "still_present", "Outside my scope; not re-verified"),
    ], "whole")).toBe(true);
  });

  it("keeps a finding its owner still sees, or that a dissent pins to a file and line", () => {
    expect(priorFindingRetires("type-design-analyzer", [
      vote("type-design-analyzer", "still_present"),
      vote("code-reviewer", "resolved_by_remediation"),
    ], "whole")).toBe(false);
    expect(priorFindingRetires("type-design-analyzer", [
      vote("type-design-analyzer", "resolved_by_remediation"),
      vote("code-reviewer", "still_present", "pilot-core.ts:813 still widens the measured variant"),
    ], "whole")).toBe(false);
  });

  it("requires unanimity when the owner is not on the roster, and never retires on no votes", () => {
    expect(priorFindingRetires("recovered-view", [vote("code-reviewer", "resolved_by_remediation")], "whole")).toBe(true);
    expect(priorFindingRetires("recovered-view", [
      vote("code-reviewer", "resolved_by_remediation"),
      vote("comment-analyzer", "still_present"),
    ], "whole")).toBe(false);
    expect(priorFindingRetires("code-reviewer", [], "whole")).toBe(false);
  });

  it("in a narrowed run (ADR-0094), never retires a Finding whose owner did not vote, however unanimous the rest", () => {
    expect(priorFindingRetires("silent-failure-hunter", [vote("comment-analyzer", "resolved_by_remediation")], "narrowed")).toBe(false);
    expect(priorFindingRetires("recovered-view", [vote("code-reviewer", "resolved_by_remediation")], "narrowed")).toBe(false);
    expect(priorFindingRetires("code-reviewer", [
      vote("code-reviewer", "resolved_by_remediation"),
      vote("comment-analyzer", "still_present", "not re-verified"),
    ], "narrowed")).toBe(true);
  });

  it("property: unanimous resolution always retires, and an owner's still_present never does", () => {
    const agents = ["code-reviewer", "silent-failure-hunter", "pr-test-analyzer", "type-design-analyzer"];
    fc.assert(fc.property(fc.subarray(agents, { minLength: 1 }), fc.string(), (roster, reason) => {
      const owner = roster[0]!;
      expect(priorFindingRetires(owner, roster.map((agent) => vote(agent, "resolved_by_remediation", reason)), "whole")).toBe(true);
      expect(priorFindingRetires(owner, roster.map((agent) =>
        vote(agent, agent === owner ? "still_present" : "resolved_by_remediation", reason)), "whole")).toBe(false);
    }));
  });

  describe("on cited votes (ADR-0180)", () => {
    const [OWNER, OTHER, THIRD] = ["code-reviewer", "comment-analyzer", "pr-test-analyzer"] as const;
    const place = { kind: "line", file: "src/a.ts", line: 2 } as const;
    // Prose the older versions read either way: the typed field alone may decide.
    const fixed = (agent: string, reason = "Fixed.") => ({ agent, verdict: "resolved_by_remediation", reason, fixedAt: [place] }) as const;
    const present = (agent: string, reason = "Not re-verified.") => ({ agent, verdict: "still_present", reason, counterEvidence: [place] }) as const;
    const unassessed = (agent: string) => ({ ...storedNotAssessed("code-reviewer-1"), agent });

    it.each([
      ["retires on its owner's fix alone", OWNER, [fixed(OWNER)], true, true],
      ["retires when every reviewer resolves it", OWNER, [fixed(OWNER), fixed(OTHER)], true, true],
      ["stays open on its owner's dissent", OWNER, [present(OWNER), fixed(OTHER)], false, false],
      ["stays open on another reviewer's dissent, whatever its prose", OWNER, [fixed(OWNER), present(OTHER)], false, false],
      ["retires over a prior the engine recorded as not assessed", OWNER, [fixed(OWNER), unassessed(OTHER)], true, true],
      ["stays open when its owner's vote was not assessed", OWNER, [unassessed(OWNER), fixed(OTHER)], false, false],
      ["without its owner, retires only on a whole roster's unanimity", OWNER, [fixed(OTHER), fixed(THIRD)], true, false],
      ["without its owner, stays open on one dissent", OWNER, [fixed(OTHER), present(THIRD)], false, false],
      ["without its owner, stays open on one vote not assessed", OWNER, [fixed(OTHER), unassessed(THIRD)], false, false],
    ] as const)("%s", (_name, owner, votes, whole, narrowed) => {
      expect(priorFindingRetires(owner, votes, "whole")).toBe(whole);
      expect(priorFindingRetires(owner, votes, "narrowed")).toBe(narrowed);
    });

    it("property: no reason changes what a cited vote weighs", () => {
      const prose = fc.oneof(fc.string(), fc.constantFrom("src/a.ts:2 still shows it", "not re-verified"));
      fc.assert(fc.property(prose, prose, (owned, dissent) => {
        expect(priorFindingRetires(OWNER, [fixed(OWNER, owned), present(OTHER, dissent)], "whole")).toBe(false);
        expect(priorFindingRetires(OWNER, [fixed(OWNER, owned), fixed(OTHER, dissent)], "whole")).toBe(true);
      }));
    });
  });

  it("property: a narrowed run retires a Finding only on its owner's vote", () => {
    const agents = ["code-reviewer", "silent-failure-hunter", "pr-test-analyzer", "type-design-analyzer", "comment-analyzer"];
    fc.assert(fc.property(fc.subarray(agents, { minLength: 1 }), fc.constantFrom(...agents), (voters, owner) => {
      const votes = voters.map((agent) => vote(agent, "resolved_by_remediation"));
      expect(priorFindingRetires(owner, votes, "narrowed")).toBe(voters.includes(owner));
    }));
  });
});

it("weighs no vote whose verdict it does not know, rather than counting it as an abstention", () => {
  const unknownVerdict = { ...vote("code-reviewer", "still_present"), verdict: "waived" } as never;
  expect(() => priorFindingRetires("code-reviewer", [unknownVerdict], "whole")).toThrow(/unreachable prior-assessment verdict/);
});

describe("a v6 run's stored ledger (ADR-0180)", () => {
  const place = { kind: "line", file: "src/a.ts", line: 2 } as const;
  const fix = { verdict: "resolved_by_remediation", reason: "  Fixed.\n", fixedAt: [place] } as const;
  const dissent = { verdict: "still_present", reason: "Still there.", counterEvidence: [place] } as const;
  const entry = { finding_id: "code-reviewer-1", ...fix };

  it("keeps each verdict of a keyed roster, with its citations, under its key's Finding ID", () => {
    const stored = keyedCitedAssessments({ "code-reviewer-2": dissent, "code-reviewer-1": fix });
    expect(stored).toEqual([{ finding_id: "code-reviewer-2", ...dissent }, entry]);
    expect(parseStoredPriorAssessments(JSON.parse(JSON.stringify(stored)), "cited")).toEqual(stored);
  });

  it.each<[string, unknown]>([
    ["nothing", null],
    ["text", "code-reviewer-1 is fixed"],
    ["a list", [entry]],
    ["a verdict without a Finding ID", fix],
    ["a verdict under an empty Finding ID", { ...entry, finding_id: "" }],
    ["a Finding ID without a verdict", { finding_id: "code-reviewer-1" }],
    ["a verdict that lost its citations", { ...entry, fixedAt: undefined }],
  ])("reads an entry that is %s as no assessment", (_name, raw) => {
    expect(parseCitedAssessment(entry)).toEqual(entry);
    expect(parseCitedAssessment(raw)).toBeNull();
    expect(parseStoredPriorAssessments([entry, raw], "cited")).toBeNull();
  });

  it("holds at most the prior Findings a request may issue; only a historical ledger, written before the bound, may hold more", () => {
    const bound = REVIEWER_PAYLOAD_LIMITS.priorFindings;
    const judged = { finding_id: "code-reviewer-1", verdict: "still_present", reason: "Still there." };
    const ledgerOf = (length: number, entry: unknown): readonly unknown[] => Array.from({ length }, () => entry);
    for (const [protocol, one] of [["cited", entry], ["current", judged]] as const) {
      expect(parseStoredPriorAssessments(ledgerOf(bound, one), protocol), protocol).toHaveLength(bound);
      expect(parseStoredPriorAssessments(ledgerOf(bound + 1, one), protocol), protocol).toBeNull();
    }
    expect(parseStoredPriorAssessments(ledgerOf(bound + 1, judged), "historical")).toHaveLength(bound + 1);
  });
});
