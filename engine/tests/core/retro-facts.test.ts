/**
 * Retro facts, triggers and the status report (ADR-0083): the friction a
 * TaskGraph recorded, per Wave, and when a Wave is worth a retro.
 */
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { gateRunCount, retroFacts, waveFriction, type WaveFriction } from "../../src/core/retro-facts";
import { describeRetroTrigger, freshRetroSuggestions, retroSuggestions, waveRetroTriggers } from "../../src/core/retro-triggers";
import { parseOrchestrationRunId } from "../../src/core/orchestration-contract";
import { parseTaskId } from "../../src/core/task-id";
import { reopenedTaskIds } from "../../src/core/task-revalidation";
import { DISTILL_VERIFICATION_POLICY, serializeVerificationPolicy } from "../../src/core/verification-policy";
import { value } from "../fixtures/parse-result";
import {
  createReclaimedImplementationAttemptReceipt,
  observedByteScope,
  parseImplementationAttemptSettlementReceipt,
  parseIsoInstant,
  settleImplementationAttempt,
  type ImplementationAttemptSettlementReceipt,
} from "../../src/core/implementation-completion";
import { agentFault, environmentFault } from "../../src/core/attempt-fault";
import { attemptAuthority, faultObservation, pendingProof } from "../fixtures/settlement-attempt";
import { heldAuthority } from "../fixtures/graph-agents";
import { canonicalJson } from "../../src/core/review-packet";
import { sha256Hex } from "../../src/core/digest";
import { renderRetroStatus, renderWaveDigest, retroStatusReport } from "../../src/core/retro-status";
import { newWaveGate } from "../../src/core/wave-gate-model";
import { retroRecordEntry } from "../../src/core/retro-record";
import type { RetroRecord, RetroScope, Task, TaskGraph, TaskReopeningAudit } from "../../src/types";
import { implementationEscalatedTaskFields } from "../fixtures/implementation-escalation";
import { i6PlanTask } from "../fixtures/i6-plan-task";
import { i6RunnerManifest, operatorManifest } from "../fixtures/i6-runner-manifest";
import { retireReopenedWaveReview, supersedeAbandonedWaveGateReview } from "../../src/core/wave-gate-registration";
import { activeWaveGateFixture, completedWaveGateFixture, protectedGraphFixture } from "../fixtures/task-lifecycle";

/** Wave 1 completed, Wave 2 active: T1 (Wave 2) escalated, T2 and T3 clean. */
function graph(overrides: Readonly<Record<string, unknown>> = {}, tasks?: readonly Task[]): TaskGraph {
  return protectedGraphFixture({
    spec_trace_version: 2,
    current_phase: "execute",
    phase_artifacts: {},
    skipped_phases: [],
    spec_file: null,
    plan_file: null,
    current_wave: 2,
    executing_tasks: [],
    verification_manifest: i6RunnerManifest(),
    wave_gate_history: [completedWaveGateFixture({ runId: "run.wave-1", wave: 1 })],
    tasks: tasks ?? [
      i6PlanTask("T3", 1, ["src/t3.ts", "src/t3.test.ts"], { status: "completed", review_status: "passed" }),
      { ...i6PlanTask("T1", 2, ["src/t1.ts", "src/t1.test.ts"]), ...implementationEscalatedTaskFields() } as Task,
      i6PlanTask("T2", 2, ["src/t2.ts", "src/t2.test.ts"]),
    ],
    wave_gates: { "1": newWaveGate(), "2": newWaveGate() },
    ...overrides,
  });
}

const writtenRetro = (scope: RetroScope): RetroRecord =>
  value(retroRecordEntry({ kind: "retro-recorded", scope, path: ".claude/retros/retro.md", digest: "a".repeat(64) }));

/** The audit of T1's reopening in Wave 2 that retired the abandoned run `runId`. */
const reopeningOfT1 = (runId: string): TaskReopeningAudit => ({
  schemaVersion: 1, kind: "implemented-tasks-reopened", wave: 2, reason: "finding",
  abandonedRunId: value(parseOrchestrationRunId(runId)), ...value(reopenedTaskIds([value(parseTaskId("T1"))], [])),
});

const waveRetro = (wave: number): RetroRecord => writtenRetro({ kind: "wave", wave });

/** A digest with every count zero, for the trigger tables. */
const quiet = (wave: number, progress: WaveFriction["progress"] = "active"): WaveFriction => ({
  wave, progress, gateRuns: { completed: 0, retired: 0, abandoned: 0 },
  waveReopenings: 0, taskReopenings: 0, testsOnlyReopenings: 0, commentsOnlyReopenings: 0, refactorReopenings: 0, widenedReopenings: 0, forwardFixes: 0, forwardFixWithdrawals: 0, planEdits: 0, specTraceAmendments: 0,
  retries: 0, escalations: 0, remediations: 0, infrastructureBlocks: 0, agentFaults: 0, environmentEscalations: 0,
  reclaimReasons: {}, findings: { critical: 0, advisory: 0, refuted: 0 },
  advisoryDispositions: { fixed: 0, deferred: 0, dismissed: 0 }, tasks: [],
});

describe("retroFacts", () => {
  it("records an escalated Task's receipts and failure kinds in its Wave, and leaves clean Tasks out of the friction list", () => {
    const facts = retroFacts(graph());
    expect(facts.waves.map(({ wave, progress }) => [wave, progress])).toEqual([[1, "completed"], [2, "active"]]);
    const wave2 = facts.waves[1]!;
    expect(wave2).toMatchObject({ retries: 1, escalations: 1, remediations: 0 });
    expect(wave2.tasks.map(({ taskId }) => taskId)).toEqual(["T1"]);
    expect(wave2.tasks[0]!.failureKinds.length).toBeGreaterThan(0);
    expect(facts.waves[0]).toMatchObject({ escalations: 0, gateRuns: { completed: 1, retired: 0, abandoned: 0 }, tasks: [] });
  });

  it("counts the engine revision adoptions a pinned run recorded, at run level", () => {
    expect(retroFacts(graph()).engineRevisionAdoptions).toBe(0);
    const revision = (byte: string) => `sha256:${byte.repeat(64)}`;
    const pinned = graph({
      engine_revision: {
        schemaVersion: 1, kind: "pinned", revision: revision("c"),
        adoptions: [{ from: revision("a"), to: revision("b"), reason: "fix landed" }, { from: revision("b"), to: revision("c"), reason: "second fix" }],
      },
    });
    expect(retroFacts(pinned).engineRevisionAdoptions).toBe(2);
  });

  it("lists the raised time limits of the run's checks, and none for a run without a raise", () => {
    expect(retroFacts(graph()).timeLimitRaises).toEqual([]);
    const raises = [{ checkId: "project:test", from: 1_000, to: 2_000, reason: "a passing suite takes 1.5 s" }];
    const verification_manifest = operatorManifest({ schemaVersion: 2, checks: [
      { id: "project:test", scope: "wave", executable: "npm", args: ["test"], cwd: ".", timeoutMs: 1_000, report: { kind: "not-required" } },
    ] });
    expect(retroFacts(graph({ verification_manifest, completion_time_limits: raises })).timeLimitRaises).toEqual(raises);
  });

  it("counts an abandoned run once across the audits that name it, retired runs, withdrawals, and leaves Distill Tasks out", () => {
    const base = graph();
    const runId = value(parseOrchestrationRunId("w2-gate-1"));
    const t1 = value(parseTaskId("T1"));
    const state: TaskGraph = {
      ...base,
      task_reopening_history: [reopeningOfT1(runId)],
      forward_fix_history: [{ schemaVersion: 1, kind: "forward-fix-added", wave: 2, fixTaskId: t1, heldTaskIds: [value(parseTaskId("T2"))], sealedPaths: ["src/t3.ts"], reason: "breach", abandonedRunId: runId }],
    };
    const digest = waveFriction(state, 2);
    expect(digest.gateRuns).toEqual({ completed: 0, retired: 0, abandoned: 1 });
    expect(digest).toMatchObject({ taskReopenings: 1, forwardFixes: 1 });
    expect(digest.tasks.find(({ taskId }) => taskId === "T2")).toMatchObject({ heldByForwardFixes: ["T1"] });
    expect(digest.tasks.find(({ taskId }) => taskId === "T1")).toMatchObject({ addedMidRun: true, reopenings: 1 });
    const withDistill = graph({}, [...base.tasks, i6PlanTask("T9", 2, ["src/t1.ts"], {
      agent: "distill-agent", description: "Distill pass", verification_policy: serializeVerificationPolicy(DISTILL_VERIFICATION_POLICY),
    })]);
    expect(waveFriction(withDistill, 2).tasks.map(({ taskId }) => taskId)).not.toContain("T9");
  });

  describe("abandoned Wave Gate runs (loom#529)", () => {
    const abandonedGate = (runId: string) => activeWaveGateFixture({
      runId, wave: 2, authorityDigest: "a".repeat(64), revision: 1,
      terminalOutcome: { kind: "terminal-abandoned", reason: "a check timed out", supersededBy: null },
    });
    /** `state` after run `runId` of Wave 2 was abandoned and a fresh start retired it. */
    const restarted = (state: TaskGraph, runId: string): TaskGraph =>
      supersedeAbandonedWaveGateReview({ ...state, active_wave_gate: abandonedGate(runId) }, runId, ["T1", "T2"]);

    it("counts each one a fresh start replaced, in its own Wave, and the one nothing replaced yet", () => {
      const twice = restarted(restarted(graph(), "w2-gate-1"), "w2-gate-2");
      expect(waveFriction(twice, 2).gateRuns).toEqual({ completed: 0, retired: 0, abandoned: 2 });
      expect(waveFriction(twice, 1).gateRuns).toEqual({ completed: 1, retired: 0, abandoned: 0 });
      const waiting: TaskGraph = { ...twice, active_wave_gate: abandonedGate("w2-gate-3") };
      expect(waveFriction(waiting, 2).gateRuns.abandoned).toBe(3);
      expect(waveFriction(waiting, 1).gateRuns.abandoned).toBe(0);
    });

    it("counts one a reopening names too once", () => {
      const state: TaskGraph = { ...restarted(graph(), "w2-gate-1"), task_reopening_history: [reopeningOfT1("w2-gate-1")] };
      expect(waveFriction(state, 2).gateRuns.abandoned).toBe(1);
    });

    it("counts one an older graph names only in an audit, in its own Wave", () => {
      const state: TaskGraph = { ...graph(), task_reopening_history: [reopeningOfT1("w2-gate-1")] };
      expect(waveFriction(state, 2).gateRuns.abandoned).toBe(1);
      expect(waveFriction(state, 1).gateRuns.abandoned).toBe(0);
    });

    it("does not count a gate that still runs", () => {
      const live = activeWaveGateFixture({ runId: "w2-gate-1", wave: 2, authorityDigest: "a".repeat(64) });
      expect(waveFriction({ ...graph(), active_wave_gate: live }, 2).gateRuns.abandoned).toBe(0);
    });

    it("leaves out a completed run whose Wave was reopened, which is no abandonment", () => {
      const reopened = retireReopenedWaveReview(graph(), completedWaveGateFixture({ runId: "w2-gate-1", wave: 2 }));
      expect(waveFriction(reopened, 2).gateRuns).toEqual({ completed: 0, retired: 0, abandoned: 0 });
    });

    it("counts one in a list of retired runs as retired only", () => {
      const { runId, wave, authorityDigest, revision } = abandonedGate("w2-gate-1");
      const twice = restarted(restarted(graph(), "w2-gate-1"), "w2-gate-2");
      const migrated: TaskGraph = {
        ...twice,
        spec_trace_wave_gate_retirements: [{
          schemaVersion: 1, kind: "spec-trace-wave-gate-retirement", runId, wave, authorityDigest, revision,
          runsRoot: "/runs", reason: "migrated", supersededBy: null,
        }],
      };
      expect(waveFriction(migrated, 2).gateRuns).toEqual({ completed: 0, retired: 1, abandoned: 1 });
      const orphaned: TaskGraph = {
        ...twice,
        orphaned_wave_gate_history: [{
          schemaVersion: 1, kind: "orphaned-wave-gate-retirement", runId, wave, authorityDigest, revision,
          runsRoot: "/runs", runDirectory: "/runs/w2-gate-1", reason: "authoritative-run-directory-missing",
          replacementRunId: value(parseOrchestrationRunId("w2-gate-3")), replacementAuthorityDigest: authorityDigest,
        }],
      };
      expect(waveFriction(orphaned, 2).gateRuns).toEqual({ completed: 0, retired: 1, abandoned: 1 });
    });
  });

  it("marks a Task add-task appended as addedMidRun, and counts a run its task-added and task-withdrawn edits name once", () => {
    const base = graph();
    const runId = value(parseOrchestrationRunId("w2-gate-1"));
    const state: TaskGraph = {
      ...base,
      wave_plan_edits: [
        { schemaVersion: 1, kind: "task-added", wave: 2, taskId: "T2", files: ["src/t2.ts"], dependsOn: [], dependents: [], reason: "missed", abandonedRunId: runId },
        { schemaVersion: 1, kind: "task-added", wave: 2, taskId: "T7", files: ["src/t7.ts"], dependsOn: [], dependents: [], reason: "missed", abandonedRunId: null },
        { schemaVersion: 1, kind: "task-withdrawn", wave: 2, taskId: "T7", reason: "wrong files", abandonedRunId: runId },
      ],
    };
    const digest = waveFriction(state, 2);
    expect(digest.gateRuns).toEqual({ completed: 0, retired: 0, abandoned: 1 });
    expect(digest.planEdits).toBe(3);
    expect(digest.tasks.find(({ taskId }) => taskId === "T2")).toMatchObject({ addedMidRun: true, heldByForwardFixes: [], planEdits: 1 });
    expect(waveFriction(base, 2).tasks.find(({ taskId }) => taskId === "T2")).toBeUndefined();
  });

  it("counts each Wave's standing advisory decisions by kind, the latest per advisory once, and renders them (ADR-0090)", () => {
    const record = (wave: number, taskId: string, decision: "fixed" | "deferred" | "dismissed") => ({
      schemaVersion: 1 as const, wave, taskId, findingId: "code-reviewer-1", decision, reason: "why",
      target: null, anchor: decision === "fixed" ? null : "a".repeat(64),
    });
    const facts = retroFacts(graph({ advisory_dispositions: [
      record(2, "T1", "deferred"),
      record(2, "T1", "dismissed"),
      record(2, "T2", "fixed"),
      record(1, "T3", "deferred"),
    ] }));
    expect(facts.waves[1]!.advisoryDispositions).toEqual({ fixed: 1, deferred: 0, dismissed: 1 });
    expect(facts.waves[0]!.advisoryDispositions).toEqual({ fixed: 0, deferred: 1, dismissed: 0 });
    expect(renderWaveDigest(facts.waves[1]!)).toContain("1 advisory fixed, 1 advisory dismissed");
    expect(retroFacts(graph()).waves[1]!.advisoryDispositions).toEqual({ fixed: 0, deferred: 0, dismissed: 0 });
  });

  it("shows each reservation reclaim with its recorded reason, per Task and counted per Wave (ADR-0123)", () => {
    const at = (minute: number) => value(parseIsoInstant(`2026-11-30T08:${String(minute).padStart(2, "0")}:00.000Z`));
    const authority = (reservationId: string) => heldAuthority("T2", at(0), { wave: 2, reservationId });
    const aborted = value(createReclaimedImplementationAttemptReceipt(authority("r-aborted"), at(10), "agent-aborted"));
    const unclaimed = value(createReclaimedImplementationAttemptReceipt(authority("r-unclaimed"), at(20), "unclaimed"));
    // A receipt written before ADR-0123 named no reason.
    const { receiptId: _unusedId, ...legacyBody } = {
      ...value(createReclaimedImplementationAttemptReceipt(authority("r-legacy"), at(30), "unclaimed")),
      failureKinds: ["reservation-reclaimed"],
    };
    const legacy = { ...legacyBody, receiptId: sha256Hex(canonicalJson(legacyBody)) };
    const t2 = { ...i6PlanTask("T2", 2, ["src/t2.ts", "src/t2.test.ts"]), implementation_attempt_history: [aborted, unclaimed, legacy], implementation_retry_protocol: 2, implementation_retry_history_start: 0 } as Task;
    const state = graph({}, [i6PlanTask("T3", 1, ["src/t3.ts", "src/t3.test.ts"], { status: "completed", review_status: "passed" }), t2]);
    const digest = waveFriction(state, 2);
    expect(digest.tasks.map(({ taskId, reclaims }) => [taskId, reclaims])).toEqual([["T2", [
      { observedAt: "2026-11-30T08:10:00.000Z", reason: "agent-aborted" },
      { observedAt: "2026-11-30T08:20:00.000Z", reason: "unclaimed" },
      { observedAt: "2026-11-30T08:30:00.000Z", reason: "unrecorded" },
    ]]]);
    expect(digest.reclaimReasons).toEqual({ "agent-aborted": 1, unclaimed: 1, unrecorded: 1 });
    expect(renderWaveDigest(digest)).toContain("3 reservation reclaims (agent-aborted 1, unclaimed 1, unrecorded 1)");
  });

  it("counts a Task's agent faults and Environment Block Cap escalations, and a legacy block counts neither (ADR-0130)", () => {
    const at = (step: number) => `2026-11-30T09:${String(step).padStart(2, "0")}:00.000Z`;
    const history: ImplementationAttemptSettlementReceipt[] = [];
    const settle = (semanticAttempt: 1 | 2, step: number, observation: unknown): ImplementationAttemptSettlementReceipt => {
      const attempt = attemptAuthority(semanticAttempt, `t2-${step}`, at(step), "T2");
      const result = settleImplementationAttempt({
        id: "T2", status: "pending", proof: pendingProof(),
        active_implementation_attempt: attempt, implementation_attempt_history: history,
      }, attempt, attempt, observation, observedByteScope([]));
      if (!result.ok || result.value.kind === "ignored") throw new Error(`settlement fixture failed: ${JSON.stringify(result)}`);
      history.push(result.value.receipt);
      return result.value.receipt;
    };
    const blocked = environmentFault("transcript-unavailable", "no resolvable transcript path");
    settle(1, 1, faultObservation(agentFault("malformed-tool-call", "messages[1].content[0].arguments must be an object"), at(1)));
    // A block minted before ADR-0130 records free text, never `environment-fault:`.
    const { receiptId: _unusedId, ...legacyBody } = { ...settle(2, 2, faultObservation(blocked, at(2))), failureKinds: ["transcript unavailable"] };
    history[1] = value(parseImplementationAttemptSettlementReceipt({ ...legacyBody, receiptId: sha256Hex(canonicalJson(legacyBody)) }));
    for (const step of [3, 4, 5]) settle(2, step, faultObservation(blocked, at(step)));
    const t2 = { ...i6PlanTask("T2", 2, ["src/t2.ts", "src/t2.test.ts"]), implementation_attempt_history: history, implementation_retry_protocol: 2, implementation_retry_history_start: 0 } as Task;
    const withT2 = (task: Task) => graph({}, [i6PlanTask("T3", 1, ["src/t3.ts", "src/t3.test.ts"], { status: "completed", review_status: "passed" }), task]);
    const digest = waveFriction(withT2(t2), 2);

    expect(digest.tasks.map(({ taskId, agentFaults, environmentEscalations, infrastructureBlocks }) =>
      [taskId, agentFaults, environmentEscalations, infrastructureBlocks])).toEqual([["T2", 1, 1, 4]]);
    expect(digest).toMatchObject({ agentFaults: 1, environmentEscalations: 1, infrastructureBlocks: 4 });
    expect(renderWaveDigest(digest)).toContain("1 agent fault");
    expect(renderWaveDigest(digest)).toContain("1 Environment Block Cap escalation");
    // Without the legacy block the same history still escalates once: it never counted toward the cap.
    expect(waveFriction(withT2({ ...t2, implementation_attempt_history: [history[0]!, ...history.slice(2)] } as Task), 2))
      .toMatchObject({ agentFaults: 1, environmentEscalations: 1, infrastructureBlocks: 3 });
  });

  it("sums every Wave's escalations to the run's escalation receipts (property)", () => {
    // Only T1's fixture lineage escalates; the property varies whether it does and how many clean Tasks sit beside it.
    fc.assert(fc.property(fc.boolean(), fc.integer({ min: 0, max: 5 }), (escalates, clean) => {
      const first = i6PlanTask("T1", 2, ["src/t1.ts", "src/t1.test.ts"]);
      const tasks = [
        (escalates ? { ...first, ...implementationEscalatedTaskFields() } : first) as Task,
        ...Array.from({ length: clean }, (_unused, index) => i6PlanTask(`T${index + 2}`, 2, [`src/t${index + 2}.ts`, `src/t${index + 2}.test.ts`])),
      ];
      const state = graph({}, [i6PlanTask("T99", 1, ["src/t99.ts", "src/t99.test.ts"], { status: "completed", review_status: "passed" }), ...tasks]);
      const total = state.tasks.reduce((sum, task) =>
        sum + (task.implementation_attempt_history ?? []).filter((receipt) => receipt.transition === "escalation-required").length, 0);
      expect(retroFacts(state).waves.reduce((sum, digest) => sum + digest.escalations, 0)).toBe(total);
      expect(waveFriction(state, 2).escalations).toBe(total);
    }));
  });
});

describe("waveRetroTriggers", () => {
  it.each<[string, Partial<WaveFriction>, readonly string[]]>([
    ["a quiet Wave", {}, []],
    ["one Task reopening, the normal way to act on a Finding", { taskReopenings: 1 }, []],
    ["repeated Task reopenings", { taskReopenings: 2 }, ["repeated-reopening"]],
    ["a second Wave Gate run", { gateRuns: { completed: 1, retired: 0, abandoned: 1 } }, ["repeated-wave-gate"]],
    ["a plan edit", { planEdits: 1 }, ["plan-changed"]],
    ["a Forward Fix", { forwardFixes: 1 }, ["plan-changed"]],
  ])("judges %s", (_label, overrides, kinds) => {
    expect(waveRetroTriggers({ ...quiet(2), ...overrides }).map(({ kind }) => kind)).toEqual(kinds);
  });

  it("names every escalated Task", () => {
    const facts = retroFacts(graph());
    expect(waveRetroTriggers(facts.waves[1]!)).toEqual([{ kind: "escalation", taskIds: ["T1"] }]);
  });

  it("joins an engine move to the active Wave's suggestion", () => {
    const suggestions = retroSuggestions({ waves: [quiet(1, "completed"), quiet(2)], engineRevisionAdoptions: 1, timeLimitRaises: [] });
    expect(suggestions).toEqual([{ wave: 2, triggers: [{ kind: "engine-changed", adoptions: 1 }] }]);
    expect(describeRetroTrigger(suggestions[0]!.triggers[0])).toBe("the engine revision moved 1 time under the run");
  });

  it("suggests only for the active Wave and the Wave that completed last", () => {
    const escalated = (wave: number, progress: WaveFriction["progress"]): WaveFriction => ({
      ...quiet(wave, progress), escalations: 1, tasks: [{ ...retroFacts(graph()).waves[1]!.tasks[0]!, wave }],
    });
    const facts = { waves: [escalated(1, "completed"), escalated(2, "completed"), escalated(3, "active")], engineRevisionAdoptions: 0, timeLimitRaises: [] };
    expect(retroSuggestions(facts).map(({ wave }) => wave)).toEqual([1, 2, 3]);
    expect(freshRetroSuggestions(facts, undefined).map(({ wave }) => wave)).toEqual([2, 3]);
    expect(freshRetroSuggestions(facts, [waveRetro(1)]).map(({ wave }) => wave)).toEqual([2, 3]);
    expect(freshRetroSuggestions(facts, [waveRetro(1), waveRetro(2)]).map(({ wave }) => wave)).toEqual([3]);
  });

  it("counts every Wave Gate run a digest saw", () => {
    expect(gateRunCount({ ...quiet(1), gateRuns: { completed: 1, retired: 1, abandoned: 2 } })).toBe(4);
  });
});

describe("the status retro report", () => {
  it("suggests a retro only for the active Wave and the Wave that completed last", () => {
    const report = retroStatusReport({ ok: true, value: graph() });
    expect(report.kind).toBe("observed");
    if (report.kind !== "observed") return;
    expect(report.suggestions.map(({ wave }) => wave)).toEqual([2]);
    expect(renderRetroStatus(report)).toEqual([
      "- retro:",
      "  - Wave 1 (completed): 1 Wave Gate run",
      expect.stringMatching(/^ {2}- Wave 2 \(active\): 1 retry, 1 escalation/),
      "  - suggested: /retro --wave 2 (escalation of T1)",
    ]);
  });

  it.each([
    ["the Wave's own retro", waveRetro(2)],
    ["a written retro of the whole run", writtenRetro({ kind: "run" })],
    ["a skipped retro of the whole run", value(retroRecordEntry({ kind: "retro-skipped", reason: "The run was a trial" }))],
  ])("stops suggesting a retro once %s is recorded, and keeps the digest (loom#369)", (_label, record) => {
    const lines = renderRetroStatus(retroStatusReport({ ok: true, value: graph({ retro_records: [record] }) }));
    expect(lines).toHaveLength(3);
    expect(lines.join("\n")).not.toContain("suggested");
  });

  it("says it observed nothing when the TaskGraph does not parse", () => {
    const report = retroStatusReport({ ok: false, error: "bad" });
    expect(renderRetroStatus(report)).toEqual(["- retro: not observed (the TaskGraph did not parse: bad)"]);
  });

  it("renders a quiet Wave as having no friction", () => {
    expect(renderWaveDigest(quiet(3, "pending"))).toBe("Wave 3 (pending): no friction recorded");
  });
});
