/**
 * What advisory dispositions mean (ADR-0090, ADR-0131): the one advisory
 * derivation (own, routed and spec-check HIGH), the closure rule approval
 * reads, and the prior selector with claim inheritance.
 */
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import {
  advisoryDecisionTasks,
  effectiveDisposition,
  inboundDeferrals,
  issuedPriorFindings,
  openAdvisories,
  standingDispositions,
  waveAdvisories,
} from "../../src/core/advisory-disposition";
import { anchorDigest, dispositionAnchor } from "../../src/core/advisory-anchor";
import { specCheckHighIdentity } from "../../src/core/advisory-disposition-wire";
import type { AdvisoryDisposition } from "../../src/core/advisory-disposition-shape";
import { parseDispositionInput, recordAdvisoryDispositions } from "../../src/core/advisory-disposition-record";
import { REVIEWER_PROTOCOL_V2 } from "../../src/core/reviewer-contract";
import { capturedSpecCheck } from "../../src/core/spec-check";
import { parseTaskId } from "../../src/core/task-id";
import { reopenedTaskIds } from "../../src/core/task-revalidation";
import { waveReviewPriorFindings } from "../../src/core/wave-review-authority";
import { waveAdvisoryApprovalRefusal } from "../../src/core/wave-gate-membership";
import type { RegisteredWaveGateProgram } from "../../src/core/wave-gate-program";
import type { Finding, TaskGraph } from "../../src/types";
import { findingFixture as finding } from "../fixtures/finding";
import { graphFixture } from "../fixtures/task-lifecycle";
import { value } from "../fixtures/parse-result";
import { storedDisposition } from "../fixtures/stored-disposition";
import {
  ADVISORY, CRITICAL, DIGEST, ELSEWHERE, FINDING_REF, LEGACY, LEGACY_RECORD, SPEC_HIGH,
  artifacts, atWave, deferredTo, disposition, fixed, observe, task, twoWaves,
} from "../fixtures/advisory-disposition";

const taskId = (raw: string) => {
  const parsed = parseTaskId(raw);
  if (!parsed.ok) throw new Error(raw);
  return parsed.value;
};

describe("waveAdvisories: the one advisory derivation", () => {
  it("names a Task's advisory Findings, or its legacy claims when it stores none, in Task order", () => {
    expect(waveAdvisories(twoWaves(), 1).map(({ identity, file, subject }) => [identity, file, subject.kind])).toEqual([
      ["T1:code-reviewer-1", "src/t1.ts", "finding"],
      ["T1:code-reviewer-2", "README.md", "finding"],
      ["T2:legacy-advisory-1", null, "legacy-claim"],
      ["T2:legacy-advisory-2", null, "legacy-claim"],
    ]);
  });

  it("adds each deferral routed to the Wave's Tasks, then each HIGH line of its own captured spec-check, once", () => {
    const graph = twoWaves({
      advisory_dispositions: [deferredTo("T5", { ...FINDING_REF, findingId: "code-reviewer-2" }), deferredTo("T4")],
      spec_check: capturedSpecCheck({ wave: 2, runAt: "2026-12-07T00:00:00Z", criticalFindings: [], highFindings: [SPEC_HIGH, SPEC_HIGH] }),
    });
    expect(waveAdvisories(graph, 2).map(({ identity, subject }) => [identity, subject.kind])).toEqual([
      ["T1:code-reviewer-1", "inbound"],
      ["T1:code-reviewer-2", "inbound"],
      [specCheckHighIdentity(SPEC_HIGH), "spec-check-high"],
    ]);
    expect(specCheckHighIdentity(SPEC_HIGH)).toMatch(/^spec-check:high-[0-9a-f]{16}$/);
    expect(waveAdvisories(graph, 1).some(({ subject }) => subject.kind === "spec-check-high")).toBe(false);
    const failed = { ...graph, spec_check: { wave: 2, run_at: "x", verdict: "EVIDENCE_CAPTURE_FAILED" as const, error: "e", cause: "transcript" as const } };
    expect(waveAdvisories(failed, 2).some(({ subject }) => subject.kind === "spec-check-high")).toBe(false);
  });

  it("decides over every Task of the Wave, in graph order (advisoryDecisionTasks)", () => {
    const tasks = [task("T1", []), task("T2", [], { wave: 2 }), task("T3", [])];
    expect(advisoryDecisionTasks({ tasks }, 1).map(({ id }) => id)).toEqual(["T1", "T3"]);
  });
});

describe("inboundDeferrals: what an earlier Wave routed here", () => {
  it("routes only an earlier Wave's standing deferral of a still-active Finding to a Task of this Wave", () => {
    expect(inboundDeferrals(twoWaves({ advisory_dispositions: [deferredTo("T4")] }), 2).map(({ targetTaskId }) => targetTaskId)).toEqual(["T4"]);
    expect(inboundDeferrals(twoWaves({ advisory_dispositions: [deferredTo("T4", FINDING_REF, 2)] }), 2)).toEqual([]);
    expect(inboundDeferrals(twoWaves({ advisory_dispositions: [deferredTo("T4"), fixed()] }), 2)).toEqual([]);
    expect(inboundDeferrals(twoWaves({ advisory_dispositions: [LEGACY_RECORD] }), 2)).toEqual([]);
    const resolved = twoWaves({ advisory_dispositions: [deferredTo("T4")] });
    const withoutFinding = { ...resolved, tasks: resolved.tasks.map((t) => (t.id === "T1" ? { ...t, findings: [CRITICAL] } : t)) };
    expect(inboundDeferrals(withoutFinding, 2)).toEqual([]);
  });

  it("carries the routing record, and the source Finding only for a Finding, so each fact is held once", () => {
    const specDeferral = disposition({ advisory: { kind: "spec-check-high", claim: SPEC_HIGH }, target: { kind: "task", taskId: "T5" }, anchor: null });
    expect(inboundDeferrals(twoWaves({ advisory_dispositions: [deferredTo("T4"), specDeferral] }), 2)).toEqual([
      { kind: "finding", identity: "T1:code-reviewer-1", targetTaskId: "T4", deferral: deferredTo("T4"), finding: ADVISORY },
      { kind: "spec-check-high", identity: specCheckHighIdentity(SPEC_HIGH), targetTaskId: "T5", deferral: specDeferral },
    ]);
  });

  it("keeps a deferral routed while the target Wave re-decides it", () => {
    const graph = twoWaves({ advisory_dispositions: [deferredTo("T4"), disposition({ wave: 2, decision: "dismissed", target: null })] });
    expect(inboundDeferrals(graph, 2).map(({ identity }) => identity)).toEqual(["T1:code-reviewer-1"]);
  });
});

describe("openAdvisories: what still holds approval", () => {
  const reasons = (graph: TaskGraph, wave: number) => openAdvisories(graph, wave).map(({ advisory, reason }) => [advisory.identity, reason]);
  const wave1 = (records: readonly AdvisoryDisposition[]) =>
    reasons({ ...twoWaves({ advisory_dispositions: records }), tasks: twoWaves().tasks.filter(({ id }) => id !== "T2") }, 1);

  it("is every undecided advisory, and a fixed one stays open while it is active", () => {
    expect(wave1([])).toEqual([["T1:code-reviewer-1", "undecided"], ["T1:code-reviewer-2", "undecided"]]);
    expect(wave1([fixed()])).toEqual([["T1:code-reviewer-1", "fixed-unresolved"], ["T1:code-reviewer-2", "undecided"]]);
  });

  it("closes on a current deferral or a dismissal, but not on a version 1 deferral", () => {
    const other = { ...FINDING_REF, findingId: "code-reviewer-2" };
    expect(wave1([deferredTo("T4"), disposition({ advisory: other, decision: "dismissed", target: null })])).toEqual([]);
    expect(wave1([LEGACY_RECORD, disposition({ advisory: other, decision: "dismissed", target: null })]))
      .toEqual([["T1:code-reviewer-1", "legacy-deferral"]]);
  });

  it("holds a routed deferral until the target Wave decides it again, and never on fixed", () => {
    const routed = [deferredTo("T4")];
    expect(reasons(twoWaves({ advisory_dispositions: routed }), 2)).toEqual([["T1:code-reviewer-1", "awaiting-redecision"]]);
    expect(reasons(twoWaves({ advisory_dispositions: [...routed, fixed(FINDING_REF, 2)] }), 2))
      .toEqual([["T1:code-reviewer-1", "awaiting-redecision"]]);
    expect(reasons(twoWaves({ advisory_dispositions: [...routed, disposition({ wave: 2, decision: "dismissed", target: null })] }), 2)).toEqual([]);
  });
});

describe("issuedPriorFindings and effectiveDisposition: the one prior selector", () => {
  const t1 = task("T1", [ADVISORY, CRITICAL, ELSEWHERE]);
  const bytes = artifacts({ "src/t1.ts": "line one\nline two" });
  const decided = (findingId: string, decision: "deferred" | "dismissed", over = bytes, file: string | null = "src/t1.ts") =>
    disposition({
      advisory: { ...FINDING_REF, findingId }, decision,
      target: decision === "deferred" ? { kind: "after-run" } : null,
      anchor: dispositionAnchor({ file, line: 1 }, over),
    });

  it("issues every active Finding when nothing is decided", () => {
    expect(issuedPriorFindings(t1, undefined, undefined, bytes)).toEqual([ADVISORY, CRITICAL, ELSEWHERE]);
  });

  it("leaves out a deferred or dismissed advisory while its lines hold, across an edit elsewhere in its file", () => {
    for (const decision of ["deferred", "dismissed"] as const) {
      const records = [decided("code-reviewer-1", decision)];
      expect(issuedPriorFindings(t1, records, undefined, bytes)).toEqual([CRITICAL, ELSEWHERE]);
      expect(issuedPriorFindings(t1, records, undefined, artifacts({ "src/t1.ts": "line one\nline two\nline three\nline four" })))
        .toEqual([CRITICAL, ELSEWHERE]);
      expect(issuedPriorFindings(t1, records, undefined, artifacts({ "src/t1.ts": "LINE ONE\nline two" }))).toEqual([ADVISORY, CRITICAL, ELSEWHERE]);
    }
  });

  it("keeps a version 1 record's whole-file meaning", () => {
    const legacy = storedDisposition({ ...LEGACY, decision: "dismissed", target: null, anchor: anchorDigest("src/t1.ts", bytes) });
    expect(issuedPriorFindings(t1, [legacy], undefined, bytes)).toEqual([CRITICAL, ELSEWHERE]);
    expect(issuedPriorFindings(t1, [legacy], undefined, artifacts({ "src/t1.ts": "line one\nline two\nmore" }))).toEqual([ADVISORY, CRITICAL, ELSEWHERE]);
  });

  it("never leaves out a fixed advisory or a critical, and the latest decision stands", () => {
    expect(issuedPriorFindings(t1, [fixed()], undefined, bytes)).toEqual([ADVISORY, CRITICAL, ELSEWHERE]);
    expect(issuedPriorFindings(t1, [decided("code-reviewer-3", "dismissed")], undefined, bytes)).toEqual([ADVISORY, CRITICAL, ELSEWHERE]);
    expect(issuedPriorFindings(t1, [decided("code-reviewer-1", "dismissed"), fixed()], undefined, bytes)).toEqual([ADVISORY, CRITICAL, ELSEWHERE]);
  });

  it("issues a decided advisory the Task's last reopening named, though its lines hold (ADR-0176)", () => {
    const records = [decided("code-reviewer-1", "dismissed")];
    const reopening = (reopened: string, names: boolean) => ({
      schemaVersion: 1 as const, kind: "implemented-tasks-reopened" as const, wave: 1, ...value(reopenedTaskIds([taskId(reopened)], [])), reason: "r", abandonedRunId: null,
      ...(names ? { findings: [{ taskId: taskId(reopened), findingId: ADVISORY.id }] as const } : {}),
    });
    const ALL = [ADVISORY, CRITICAL, ELSEWHERE];
    expect(issuedPriorFindings(t1, records, [reopening("T1", true)], bytes)).toEqual(ALL);
    expect(issuedPriorFindings(t1, records, [reopening("T1", true), reopening("T2", true)], bytes)).toEqual(ALL);
    expect(issuedPriorFindings(t1, records, [reopening("T1", true), reopening("T1", false)], bytes)).toEqual([CRITICAL, ELSEWHERE]);
    expect(issuedPriorFindings(t1, records, [reopening("T2", true)], bytes)).toEqual([CRITICAL, ELSEWHERE]);
    const graph = twoWaves({ advisory_dispositions: records, task_reopening_history: [reopening("T1", true)] });
    expect(waveReviewPriorFindings(graph, t1, bytes, "fresh").findings).toEqual(ALL);
  });

  it("gives a re-raised Finding of the same Task, file and claim the decision of the one it repeats", () => {
    const reraised: Finding = { ...ADVISORY, id: ADVISORY.id.replace("1", "7") as Finding["id"], claim: `  ${ADVISORY.claim}\n` };
    const other: Finding = { ...reraised, id: ADVISORY.id.replace("1", "8") as Finding["id"], claim: "a different point" };
    const withReraise = { ...t1, findings: [...(t1.findings ?? []), reraised, other] };
    const records = [decided("code-reviewer-1", "dismissed")];
    expect(issuedPriorFindings(withReraise, records, undefined, bytes)).toEqual([CRITICAL, ELSEWHERE, other]);
    expect(effectiveDisposition(withReraise, reraised, standingDispositions(records))).toBe(records[0]);
    expect(effectiveDisposition({ ...withReraise, id: "T2" }, reraised, standingDispositions(records))).toBeUndefined();
    expect(effectiveDisposition(withReraise, reraised, standingDispositions([fixed()]))).toBeUndefined();
  });

  it("is always the active Findings in order with every critical kept (property)", () => {
    const findingArb = fc.record({
      severity: fc.constantFrom<Finding["severity"]>("critical", "advisory"),
      file: fc.constantFrom<string | null>("src/t1.ts", "README.md", null),
    });
    const edited = artifacts({ "src/t1.ts": "changed" });
    fc.assert(fc.property(fc.array(findingArb, { maxLength: 8 }), fc.array(fc.boolean(), { maxLength: 8 }), fc.boolean(),
      (shapes, chosen, edit) => {
        const findings = shapes.map(({ severity, file }, index) => ({ ...finding(`code-reviewer-${index + 1}`, severity, file), claim: `claim ${index}` }));
        const records = findings.flatMap(({ id, file }, index) => chosen[index] === true ? [decided(id, "dismissed", bytes, file)] : []);
        const issued = issuedPriorFindings({ id: "T1", findings }, records, undefined, edit ? edited : bytes);
        const ids = findings.map(({ id }) => id);
        expect(issued.map(({ id }) => ids.indexOf(id))).toEqual([...issued.map(({ id }) => ids.indexOf(id))].sort((a, b) => a - b));
        expect(issued.filter(({ severity }) => severity === "critical")).toEqual(findings.filter(({ severity }) => severity === "critical"));
        if (edit) expect(issued).toEqual(findings);
      }));
  });
});

describe("waveAdvisoryApprovalRefusal: approval needs a closing decision on every issued advisory", () => {
  const registration = (wave: number, taskIds: readonly string[]): RegisteredWaveGateProgram => ({
    schemaVersion: 2, reviewerProtocol: REVIEWER_PROTOCOL_V2, kind: "wave-gate", input: { wave }, taskIds, authorityDigest: DIGEST,
  });

  it("names each open advisory with what it still needs", () => {
    const refusal = waveAdvisoryApprovalRefusal(twoWaves({ advisory_dispositions: [fixed()] }), registration(1, ["T1", "T2"]));
    expect(refusal).toContain("approval refused: 4 advisories are still open");
    expect(refusal).toContain("T1:code-reviewer-1: recorded fixed but still active");
    expect(refusal).toContain("T2:legacy-advisory-1: no disposition");
    const routed = waveAdvisoryApprovalRefusal(atWave(twoWaves({ advisory_dispositions: [deferredTo("T4")] }), 2), registration(2, ["T4", "T5"]));
    expect(routed).toContain("T1:code-reviewer-1: deferred to a Task of this Wave");
  });

  it("refuses approval naming exactly the advisories the operation can close, and admits it once they are closed (property)", () => {
    const taskArb = fc.record({
      wave: fc.constantFrom(1, 2),
      shape: fc.constantFrom("findings", "legacy"),
      severities: fc.array(fc.constantFrom<Finding["severity"]>("critical", "advisory"), { maxLength: 3 }),
    });
    fc.assert(fc.property(fc.array(taskArb, { minLength: 1, maxLength: 4 }), (shapes) => {
      const tasks = shapes.map(({ wave, shape, severities }, index) => {
        const id = `T${index + 1}`;
        const findings = severities.map((severity, at) => finding(`code-reviewer-${at + 1}`, severity, `src/t${index + 1}.ts`));
        return shape === "findings"
          ? task(id, findings, { wave })
          : task(id, undefined, { wave, advisory_findings: findings.filter(({ severity }) => severity === "advisory").map(({ claim }) => claim) });
      });
      const graph = graphFixture(tasks);
      const workspaces = tasks.map(({ id }) => observe(id, { [`src/${id.toLowerCase()}.ts`]: "bytes" }));
      const every = waveAdvisories(graph, 1).map(({ identity }) => identity);
      const refusal = waveAdvisoryApprovalRefusal(graph, registration(1, tasks.filter(({ wave }) => wave === 1).map(({ id }) => id)));
      if (every.length === 0) {
        expect(refusal).toBeNull();
        return;
      }
      for (const identity of every) expect(refusal).toContain(`${identity}: no disposition`);
      const dismissed = value(recordAdvisoryDispositions(graph, value(parseDispositionInput(JSON.stringify({
        dispositions: every.map((advisory) => ({ finding: advisory, decision: "dismissed", reason: "not worth it" })),
      }))), workspaces));
      expect(waveAdvisoryApprovalRefusal(dismissed.graph, registration(1, []))).toBeNull();
    }));
  });
});
