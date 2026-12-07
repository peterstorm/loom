/**
 * The Wave's advisory set as its gate reads it (ADR-0131): the count the
 * lifecycle pauses on, the decision request the user approves, and the
 * approval refusal all read `waveAdvisories`, so a deferral routed into the
 * Wave and a HIGH line of its spec-check are counted, issued and decided like
 * a Task's own advisory.
 */
import { describe, expect, it } from "vitest";
import { advisoryDisposition, specCheckHighIdentity } from "../../src/core/advisory-disposition-wire";
import type { AdvisoryDisposition } from "../../src/core/advisory-disposition-shape";
import { REVIEWER_PROTOCOL_V2 } from "../../src/core/reviewer-contract";
import { capturedSpecCheck } from "../../src/core/spec-check";
import { waveAdvisoryApprovalRefusal } from "../../src/core/wave-gate-membership";
import { deriveWaveAdvisoryDecisionRequest } from "../../src/core/wave-gate-preparation";
import type { RegisteredWaveGateProgram } from "../../src/core/wave-gate-program";
import { deriveWaveFindingCounts } from "../../src/core/wave-status-facts";
import type { Finding, Task, TaskGraph } from "../../src/types";
import { findingFixture } from "../fixtures/finding";
import { value } from "../fixtures/parse-result";
import { graphFixture, taskFixture } from "../fixtures/task-lifecycle";

const RUN_ID = "run.advisory-set";
const SPEC_HIGH = "FR-004 accepts an empty name";
const ADVISORY = findingFixture("code-reviewer-1", "advisory", "src/t1.ts");

const task = (id: string, wave: number, findings: readonly Finding[]): Task => taskFixture({
  id, description: `${id} work`, agent: "code-implementer-agent", wave, depends_on: [],
  status: wave === 1 ? "implemented" : "pending", findings,
  critical_findings: [], advisory_findings: findings.map(({ claim }) => claim),
});

/** T1:code-reviewer-1 deferred in Wave 1 to T2, a Task of Wave 2. */
const ROUTED: AdvisoryDisposition = value(advisoryDisposition({
  wave: 1, advisory: { kind: "finding", taskId: "T1", findingId: ADVISORY.id }, decision: "deferred", reason: "T2 owns the codec",
  target: { kind: "task", taskId: "T2" }, anchor: { kind: "task", digest: "e".repeat(64) },
}));

const highIn = (wave: number) => capturedSpecCheck({ wave, runAt: "2026-12-07T00:00:00Z", criticalFindings: [], highFindings: [SPEC_HIGH] });

const graph = (extra: Partial<TaskGraph> = {}): TaskGraph => ({
  ...graphFixture([task("T1", 1, [ADVISORY]), task("T2", 2, [])]),
  current_wave: 2,
  ...extra,
});

describe("deriveWaveFindingCounts: the count the Wave Gate pauses on", () => {
  it("counts the deferrals routed into the Wave and its own spec-check HIGH lines as advisories", () => {
    expect(deriveWaveFindingCounts(graph(), 2).advisory).toBe(0);
    expect(deriveWaveFindingCounts(graph({ advisory_dispositions: [ROUTED] }), 2).advisory).toBe(1);
    expect(deriveWaveFindingCounts(graph({ advisory_dispositions: [ROUTED], spec_check: highIn(2) }), 2).advisory).toBe(2);
  });

  it("ignores a spec-check captured for another Wave", () => {
    expect(deriveWaveFindingCounts(graph({ spec_check: highIn(1) }), 2).advisory).toBe(0);
  });
});

describe("deriveWaveAdvisoryDecisionRequest: what the user is asked to decide", () => {
  const bodies = (g: TaskGraph): readonly unknown[] =>
    value(deriveWaveAdvisoryDecisionRequest(RUN_ID, g, 2)).advisories.map(({ bytes }) => JSON.parse(new TextDecoder().decode(Uint8Array.from(bytes))));

  it("issues a routed deferral with its source and reason, then the HIGH line, each as its own artifact", () => {
    expect(bodies(graph({ advisory_dispositions: [ROUTED], spec_check: highIn(2) }))).toEqual([
      { deferredTo: "T2", deferredInWave: 1, reason: "T2 owns the codec", taskId: "T1", finding: ADVISORY },
      { specCheckHigh: SPEC_HIGH },
    ]);
  });

  it("is a different request once the Wave's advisory set grows", () => {
    const routedOnly = value(deriveWaveAdvisoryDecisionRequest(RUN_ID, graph({ advisory_dispositions: [ROUTED] }), 2));
    const withHigh = value(deriveWaveAdvisoryDecisionRequest(RUN_ID, graph({ advisory_dispositions: [ROUTED], spec_check: highIn(2) }), 2));
    expect(withHigh.requestId).not.toBe(routedOnly.requestId);
  });

  it("issues nothing for a Wave with no advisory", () => {
    expect(deriveWaveAdvisoryDecisionRequest(RUN_ID, graph(), 2).ok).toBe(false);
  });
});

describe("waveAdvisoryApprovalRefusal over a spec-check HIGH", () => {
  const registration: RegisteredWaveGateProgram = {
    schemaVersion: 2, reviewerProtocol: REVIEWER_PROTOCOL_V2, kind: "wave-gate", input: { wave: 2 }, taskIds: ["T2"], authorityDigest: "a".repeat(64),
  };
  const dismissedHigh = value(advisoryDisposition({
    wave: 2, advisory: { kind: "spec-check-high", claim: SPEC_HIGH }, decision: "dismissed", reason: "FR-004 allows it", target: null, anchor: null,
  }));

  it("refuses while the HIGH line is undecided, naming it, and admits once it is dismissed", () => {
    expect(waveAdvisoryApprovalRefusal(graph({ spec_check: highIn(2) }), registration))
      .toContain(`${specCheckHighIdentity(SPEC_HIGH)}: no disposition`);
    expect(waveAdvisoryApprovalRefusal(graph({ spec_check: highIn(2), advisory_dispositions: [dismissedHigh] }), registration)).toBeNull();
  });
});
