/**
 * ADR-0130 (loom#332 C3): the Attempt Fault classification, its parse, and
 * the receipt failure kinds it records.
 */

import { describe, expect, it } from "vitest";
import fc from "fast-check";
import {
  AGENT_FAULT_KINDS,
  ATTEMPT_FAULT_TABLE,
  ENVIRONMENT_FAULT_KINDS,
  MAX_FAULT_DETAIL_LENGTH,
  agentFault,
  agentFaultFailureKind,
  agentFaultGuidance,
  attemptFault,
  describeEnvironmentFixes,
  environmentFault,
  environmentFaultFailureKind,
  environmentFaultFix,
  parseAttemptFault,
  recordedAgentFaults,
  recordedEnvironmentFaults,
  type AttemptFaultKind,
} from "../../src/core/attempt-fault";

const ALL_KINDS = Object.keys(ATTEMPT_FAULT_TABLE) as AttemptFaultKind[];

/** One line of detail: what a shell may legitimately record. */
const detailArb = fc.string({ minLength: 1, maxLength: 80 })
  .map((text) => text.replace(/[\r\n]/gu, " "))
  .filter((text) => text.trim() !== "" && text === text.trim());

describe("the Attempt Fault table", () => {
  it("classifies every kind as exactly one party, the two partitions covering the table", () => {
    expect([...AGENT_FAULT_KINDS, ...ENVIRONMENT_FAULT_KINDS].sort()).toEqual([...ALL_KINDS].sort());
    expect(AGENT_FAULT_KINDS.filter((kind) => (ENVIRONMENT_FAULT_KINDS as readonly string[]).includes(kind))).toEqual([]);
  });

  it("attributes the agent's own defects to the agent and everything the harness or engine failed at to the environment", () => {
    expect([...AGENT_FAULT_KINDS].sort()).toEqual(["malformed-tool-call", "unsafe-write-path"]);
    expect(ENVIRONMENT_FAULT_KINDS).toContain("transcript-unavailable");
    expect(ENVIRONMENT_FAULT_KINDS).toContain("agent-process-failed");
    expect(ENVIRONMENT_FAULT_KINDS).toContain("reservation-reclaimed");
  });

  it("gives every agent kind retry guidance and every environment kind an operator fix", () => {
    for (const kind of AGENT_FAULT_KINDS) expect(agentFaultGuidance(kind).trim()).not.toBe("");
    for (const kind of ENVIRONMENT_FAULT_KINDS) expect(environmentFaultFix(kind).trim()).not.toBe("");
  });

  it("constructs each kind with the party the table gives it", () => {
    for (const kind of ALL_KINDS) {
      expect(attemptFault(kind, "detail").party).toBe(ATTEMPT_FAULT_TABLE[kind].party);
    }
  });
});

describe("parseAttemptFault", () => {
  it("property: a constructed fault round-trips through its parse", () => {
    fc.assert(fc.property(fc.constantFrom(...ALL_KINDS), detailArb, (kind, detail) => {
      const fault = attemptFault(kind, detail);
      expect(parseAttemptFault(JSON.parse(JSON.stringify(fault)), "fault")).toEqual({ ok: true, value: fault });
    }));
  });

  it("refuses a party the table does not give the kind", () => {
    expect(parseAttemptFault({ party: "environment", kind: "unsafe-write-path", detail: "x" }, "fault"))
      .toEqual({ ok: false, errors: ["fault.party must be agent for unsafe-write-path"] });
    expect(parseAttemptFault({ party: "agent", kind: "transcript-unavailable", detail: "x" }, "fault"))
      .toEqual({ ok: false, errors: ["fault.party must be environment for transcript-unavailable"] });
  });

  it("refuses an unknown kind, a surplus field, and a blank, multi-line or over-long detail", () => {
    const refusals = [
      { party: "agent", kind: "not-a-kind", detail: "x" },
      { party: "agent", kind: "unsafe-write-path", detail: "x", extra: true },
      { party: "agent", kind: "unsafe-write-path", detail: "  " },
      { party: "agent", kind: "unsafe-write-path", detail: "a\nb" },
      { party: "agent", kind: "unsafe-write-path", detail: "x".repeat(MAX_FAULT_DETAIL_LENGTH + 1) },
      null,
      [],
    ];
    for (const raw of refusals) expect(parseAttemptFault(raw, "fault").ok).toBe(false);
  });
});

describe("recorded faults in receipt failure kinds", () => {
  it("property: an agent fault's failure kind reads back as the same fault", () => {
    fc.assert(fc.property(fc.constantFrom(...AGENT_FAULT_KINDS), detailArb, (kind, detail) => {
      const fault = agentFault(kind, detail);
      expect(recordedAgentFaults(["proof:task-not-completed", agentFaultFailureKind(fault)])).toEqual([fault]);
    }));
  });

  it("property: an environment fault's failure kind reads back as its kind", () => {
    fc.assert(fc.property(fc.constantFrom(...ENVIRONMENT_FAULT_KINDS), (kind) => {
      expect(recordedEnvironmentFaults(["implementation-observation-unavailable", environmentFaultFailureKind(kind)]))
        .toEqual([kind]);
    }));
  });

  it("reads nothing from a receipt minted before ADR-0130, or from an unknown prefixed kind", () => {
    const legacy = ["implementation-observation-unavailable", "task-byte-scope-unavailable", "reservation-reclaimed"];
    expect(recordedEnvironmentFaults(legacy)).toEqual([]);
    expect(recordedAgentFaults(legacy)).toEqual([]);
    expect(recordedEnvironmentFaults(["environment-fault:not-a-kind"])).toEqual([]);
    expect(recordedAgentFaults(["agent-fault:not-a-kind: detail"])).toEqual([]);
  });

  it("names each distinct environment fault's fix once, and nothing when none is recorded", () => {
    const kinds = [
      environmentFaultFailureKind("transcript-unavailable"),
      environmentFaultFailureKind("transcript-unavailable"),
      environmentFaultFailureKind("byte-observation-unavailable"),
    ];
    expect(describeEnvironmentFixes(kinds)).toBe(
      `transcript-unavailable: ${environmentFaultFix("transcript-unavailable")}; ` +
      `byte-observation-unavailable: ${environmentFaultFix("byte-observation-unavailable")}`,
    );
    expect(describeEnvironmentFixes(["proof:task-not-completed"])).toBe("");
  });

  it("bounds a constructed detail to one non-blank line", () => {
    expect(environmentFault("transcript-unavailable", "a\r\nb").detail).toBe("a b");
    expect(environmentFault("transcript-unavailable", "   ").detail).toBe("no detail was recorded");
    expect(agentFault("unsafe-write-path", "x".repeat(MAX_FAULT_DETAIL_LENGTH * 2)).detail).toHaveLength(MAX_FAULT_DETAIL_LENGTH);
  });
});
