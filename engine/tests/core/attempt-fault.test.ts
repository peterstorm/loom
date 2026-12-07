/**
 * ADR-0130 (loom#332 C3): the Attempt Fault classification, its parse, and
 * the receipt failure kinds it records and reads back (`receiptFaultOf`).
 */

import { describe, expect, it } from "vitest";
import fc from "fast-check";
import {
  AGENT_FAULT_KINDS,
  ATTEMPT_FAULT_TABLE,
  ENVIRONMENT_FAULT_KINDS,
  MAX_FAULT_DETAIL_LENGTH,
  UNRECOGNIZED_ENVIRONMENT_FAULT_FIX,
  agentFault,
  agentFaultFailureKind,
  agentFaultGuidance,
  describeEnvironmentFixes,
  environmentFault,
  environmentFaultFailureKind,
  environmentFaultFix,
  parseAttemptFault,
  receiptFaultOf,
  type AttemptFault,
  type AttemptFaultKind,
  type EnvironmentFaultKind,
} from "../../src/core/attempt-fault";
import type { ImplementationSettlementKind } from "../../src/core/settlement-kind";
import { expectBrandMintedOnlyBy } from "../fixtures/brand-minting";

const ALL_KINDS = Object.keys(ATTEMPT_FAULT_TABLE) as AttemptFaultKind[];

const isEnvironmentKind = (kind: AttemptFaultKind): kind is EnvironmentFaultKind =>
  (ENVIRONMENT_FAULT_KINDS as readonly string[]).includes(kind);

/** A fault of any kind, minted by the constructor its party names. */
const faultOf = (kind: AttemptFaultKind, detail: string): AttemptFault =>
  isEnvironmentKind(kind) ? environmentFault(kind, detail) : agentFault(kind, detail);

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

  it("holds only kinds a receipt can record: a superseded delivery is ignored, never a fault", () => {
    expect(ALL_KINDS).not.toContain("delivery-superseded");
  });

  it("gives every agent kind retry guidance and every environment kind an operator fix", () => {
    for (const kind of AGENT_FAULT_KINDS) expect(agentFaultGuidance(kind).trim()).not.toBe("");
    for (const kind of ENVIRONMENT_FAULT_KINDS) expect(environmentFaultFix(kind).trim()).not.toBe("");
  });

  it("is minted only by this module: the fault brand is cast nowhere else", () => {
    expectBrandMintedOnlyBy("AgentFault", "src/core/attempt-fault.ts");
    expectBrandMintedOnlyBy("EnvironmentFault", "src/core/attempt-fault.ts");
  });
});

describe("parseAttemptFault", () => {
  it("property: a constructed fault round-trips through its parse, with the party its kind fixes", () => {
    fc.assert(fc.property(fc.constantFrom(...ALL_KINDS), detailArb, (kind, detail) => {
      const fault = faultOf(kind, detail);
      expect(fault.party).toBe(ATTEMPT_FAULT_TABLE[kind].party);
      expect(parseAttemptFault(JSON.parse(JSON.stringify(fault)), "fault")).toEqual({ ok: true, value: fault });
    }));
  });

  it("refuses a party the table does not give the kind", () => {
    expect(parseAttemptFault({ party: "environment", kind: "unsafe-write-path", detail: "x" }, "fault"))
      .toEqual({ ok: false, errors: ["fault.party must be agent for unsafe-write-path"] });
    expect(parseAttemptFault({ party: "agent", kind: "transcript-unavailable", detail: "x" }, "fault"))
      .toEqual({ ok: false, errors: ["fault.party must be environment for transcript-unavailable"] });
  });

  it("refuses an unknown kind, a surplus field, and a blank, multi-line, padded or over-long detail", () => {
    const refusals = [
      { party: "agent", kind: "not-a-kind", detail: "x" },
      { party: "environment", kind: "delivery-superseded", detail: "x" },
      { party: "agent", kind: "unsafe-write-path", detail: "x", extra: true },
      { party: "agent", kind: "unsafe-write-path", detail: "  " },
      { party: "agent", kind: "unsafe-write-path", detail: " x" },
      { party: "agent", kind: "unsafe-write-path", detail: "a\nb" },
      { party: "agent", kind: "unsafe-write-path", detail: "x".repeat(MAX_FAULT_DETAIL_LENGTH + 1) },
      null,
      [],
    ];
    for (const raw of refusals) expect(parseAttemptFault(raw, "fault").ok).toBe(false);
  });
});

describe("a constructed detail", () => {
  it("is bounded to one non-blank line", () => {
    expect(environmentFault("transcript-unavailable", "a\r\nb").detail).toBe("a b");
    expect(environmentFault("transcript-unavailable", "   ").detail).toBe("no detail was recorded");
    expect(agentFault("unsafe-write-path", "x".repeat(MAX_FAULT_DETAIL_LENGTH * 2)).detail).toHaveLength(MAX_FAULT_DETAIL_LENGTH);
  });

  it("property: bounding is idempotent, so every constructed fault parses back", () => {
    fc.assert(fc.property(fc.constantFrom(...ALL_KINDS), fc.string({ maxLength: MAX_FAULT_DETAIL_LENGTH * 2 }), (kind, raw) => {
      const fault = faultOf(kind, raw);
      expect(faultOf(kind, fault.detail).detail).toBe(fault.detail);
      expect(parseAttemptFault(JSON.parse(JSON.stringify(fault)), "fault")).toEqual({ ok: true, value: fault });
    }));
  });

  it("never ends in whitespace when the bound cuts inside a run of spaces", () => {
    const detail = agentFault("unsafe-write-path", `${"x".repeat(MAX_FAULT_DETAIL_LENGTH - 1)}  tail`).detail;
    expect(detail).toBe("x".repeat(MAX_FAULT_DETAIL_LENGTH - 1));
  });
});

const receipt = (transition: ImplementationSettlementKind, failureKinds: readonly string[]) => ({ transition, failureKinds });

describe("receiptFaultOf", () => {
  it("property: an agent fault's failure kind reads back as the same fault on a receipt that consumed the attempt", () => {
    fc.assert(fc.property(
      fc.constantFrom(...AGENT_FAULT_KINDS),
      detailArb,
      fc.constantFrom<ImplementationSettlementKind>("retry-required", "escalation-required"),
      (kind, detail, transition) => {
        const fault = agentFault(kind, detail);
        expect(receiptFaultOf(receipt(transition, ["proof:task-not-completed", agentFaultFailureKind(fault)])))
          .toEqual({ party: "agent", faults: [{ kind: "recognized", fault }] });
      },
    ));
  });

  it("property: an environment fault's failure kind reads back as its kind on an infrastructure-blocked receipt", () => {
    fc.assert(fc.property(fc.constantFrom(...ENVIRONMENT_FAULT_KINDS), detailArb, (kind, detail) => {
      const entry = environmentFaultFailureKind(environmentFault(kind, detail));
      expect(receiptFaultOf(receipt("infrastructure-blocked", ["implementation-observation-unavailable", entry])))
        .toEqual({ party: "environment", faults: [{ kind: "recognized", fault: kind }] });
    }));
  });

  it("reads no fault from a receipt the Proof judged, an implemented one, or one minted before ADR-0130", () => {
    expect(receiptFaultOf(receipt("retry-required", ["proof:regression-tests-failed"]))).toEqual({ party: "none" });
    expect(receiptFaultOf(receipt("implemented", []))).toEqual({ party: "none" });
    const legacy = ["implementation-observation-unavailable", "task-byte-scope-unavailable", "reservation-reclaimed"];
    expect(receiptFaultOf(receipt("infrastructure-blocked", legacy))).toEqual({ party: "none" });
  });

  it("reads no fault from a remediation, which restates its escalation's failure kinds but causes none", () => {
    const agent = agentFaultFailureKind(agentFault("unsafe-write-path", "files[0]: ../outside.ts"));
    const environment = environmentFaultFailureKind(environmentFault("transcript-unavailable", "gone"));
    expect(receiptFaultOf(receipt("escalation-remediated", [agent]))).toEqual({ party: "none" });
    expect(receiptFaultOf(receipt("escalation-remediated", [environment]))).toEqual({ party: "none" });
  });

  it("keeps an unknown, malformed or other-party fault entry verbatim as unrecognized, never dropping it", () => {
    expect(receiptFaultOf(receipt("infrastructure-blocked", ["environment-fault:not-a-kind"])))
      .toEqual({ party: "environment", faults: [{ kind: "unrecognized", entry: "environment-fault:not-a-kind" }] });
    expect(receiptFaultOf(receipt("infrastructure-blocked", ["agent-fault:unsafe-write-path: x"])))
      .toEqual({ party: "environment", faults: [{ kind: "unrecognized", entry: "agent-fault:unsafe-write-path: x" }] });
    const malformedAgentEntries = [
      "agent-fault:not-a-kind: detail",
      "agent-fault:unsafe-write-path",
      "agent-fault:unsafe-write-path:  padded",
      "environment-fault:transcript-unavailable",
    ];
    for (const entry of malformedAgentEntries) {
      expect(receiptFaultOf(receipt("retry-required", [entry])))
        .toEqual({ party: "agent", faults: [{ kind: "unrecognized", entry }] });
    }
  });
});

describe("describeEnvironmentFixes", () => {
  it("names each distinct environment fault's fix once, and nothing when none is recorded", () => {
    const kinds = [
      environmentFaultFailureKind(environmentFault("transcript-unavailable", "a")),
      environmentFaultFailureKind(environmentFault("transcript-unavailable", "b")),
      environmentFaultFailureKind(environmentFault("byte-observation-unavailable", "c")),
    ];
    expect(describeEnvironmentFixes(receiptFaultOf(receipt("infrastructure-blocked", kinds)))).toBe(
      `transcript-unavailable: ${environmentFaultFix("transcript-unavailable")}; ` +
      `byte-observation-unavailable: ${environmentFaultFix("byte-observation-unavailable")}`,
    );
    expect(describeEnvironmentFixes(receiptFaultOf(receipt("escalation-required", ["proof:task-not-completed"])))).toBe("");
  });

  it("names an unrecognized environment entry verbatim with the generic fix", () => {
    expect(describeEnvironmentFixes(receiptFaultOf(receipt("infrastructure-blocked", ["environment-fault:from-the-future"]))))
      .toBe(`environment-fault:from-the-future: ${UNRECOGNIZED_ENVIRONMENT_FAULT_FIX}`);
  });
});
