/**
 * The pure settlement core, exercised without a store: every reducer here is
 * the exact callback the shell runs under `TaskGraphStore.updateAndReturn`.
 */

import { describe, expect, it } from "vitest";
import { NEW_TEST_EVIDENCE_NOT_WRITTEN, type TaskGraph, type WaveSpecCheckDocumentsAuthority } from "../../src/types";
import { buildTaskLocalByteObservation, NO_ENGINE_SKELETONS, settleObservedImplementation } from "../../src/core/implementation-application";
import { NO_CONTRACT_TASK_OBSERVATION, PI_STRUCTURED_EVIDENCE_POLICY, TRUSTED_LEDGER_ONLY_POLICY } from "../../src/core/proof-obligations";
import { parseReportSummary } from "../../src/core/structured-test-report";
import { testEvidenceOf } from "../../src/core/test-evidence";
import { WHOLE_RUN_SCOPE } from "../../src/core/regression-attribution";
import { AGENT_COMMAND_EVIDENCE } from "../../src/core/test-evidence-policy";
import { AGENT_COMMAND_ORIGIN, type Evidence, type TestRunOrigin } from "../../src/machine/types";
import { engineRunOrigin, engineRunPolicy } from "../fixtures/engine-run-policy";
import { graphFixture, taskFixture } from "../fixtures/task-lifecycle";
import { NO_REPORTS } from "../fixtures/problem-report";
import { specCheckFooter } from "../fixtures/spec-check-footer";
import { parseTaskGraph } from "../../src/state-manager";
import { resolveReviewFindings, reviewResolutionLog, type ReviewResolution } from "../../src/core/review-output";
import { parseSpecCheckOutput } from "../../src/core/spec-check";
import { parseSettledFloor } from "../../src/core/requirement-coverage";
import { parseArtifactDigest, parseOrchestrationRunId } from "../../src/core/orchestration-contract";
import {
  createImplementationAttemptAuthority,
  parseIsoInstant,
  parseReservationId,
  type ImplementationAttemptAuthority,
} from "../../src/core/implementation-completion";
import { currentPiSpecCheckAuthority, type PiReviewAttemptAuthority } from "../../../pi/reserved-slot";
import {
  clearCurrentReservedAuthority,
  observeImplementationTranscript,
  piTestEvidence,
  outcome,
  processingFailure,
  reduceLockedPiPhaseResult,
  reduceLockedReviewEvidence,
  reducePiSpecCheckResult,
  renderExactPiSettlement,
  renderFailedReviewEvidence,
  renderReviewEvidence,
  reservedAuthorityIsCurrent,
  retireCompletedImplementation,
  transcriptTextOf,
  type LockedReviewEvidenceApplication,
} from "../../../pi/subagent-settlement";
import {
  DECOMPOSE_AWAITS_POPULATION,
  observePhaseTransition,
} from "../../src/handlers/helpers/phase-end-judgement";
import { SPEC_ARTIFACT_ROOT } from "../../src/core/orchestration-records";
import { parseSpecArtifactDirectory } from "../../src/core/phase-artifact-paths";

const AGENT = "code-reviewer";

/** A Task with no review generation, run or packet: the explicitly legacy review authority. */
const legacyReviewGraph = (): TaskGraph => graphFixture([taskFixture({
  id: "T1", description: "implementation", agent: "code-implementer-agent",
  wave: 1, depends_on: [], file_list: [],
})]);

const REVIEW_TRANSCRIPT = [
  "### Machine Summary",
  "CRITICAL_COUNT: 1",
  "ADVISORY_COUNT: 0",
  "CRITICAL: unchecked cast in the reducer",
].join("\n");

function attemptAuthority(taskId: string, reservation: string): ImplementationAttemptAuthority {
  const instant = parseIsoInstant("2026-08-24T00:00:00.000Z");
  const reservationId = parseReservationId(reservation);
  if (!instant.ok || !reservationId.ok) throw new Error("fixture identity failed");
  const created = createImplementationAttemptAuthority({
    taskId, wave: 1, semanticAttempt: 1, reservationId: reservationId.value,
    headSha: "1".repeat(40), reservedAt: instant.value,
    taskScopeBaseline: [], dirtySetBaseline: [],
  });
  if (!created.ok) throw new Error(created.error.errors.join("; "));
  return created.value;
}

/** One executing Task holding `authority` as its active attempt, beside an untouched T2. */
const attemptGraph = (
  authority: ImplementationAttemptAuthority,
  status: "pending" | "implemented" | "completed" = "pending",
): TaskGraph => ({
  ...graphFixture([
    {
      ...taskFixture({
        id: "T1", description: "implementation", agent: "code-implementer-agent",
        wave: 1, status, depends_on: [], file_list: [],
      }),
      active_implementation_attempt: authority,
      attempt_artifact_baseline: [],
      attempt_repository_baseline: [],
      reserved_at: authority.reservedAt,
    },
    taskFixture({ id: "T2", description: "other", agent: "code-implementer-agent", wave: 1, depends_on: [], file_list: [] }),
  ]),
  executing_tasks: ["T1", "T2"],
});

const ATTEMPT_FIELDS = [
  "active_implementation_attempt", "active_implementation_context",
  "attempt_artifact_baseline", "attempt_repository_baseline", "reserved_at",
] as const;

describe("retireCompletedImplementation", () => {
  const authority = attemptAuthority("T1", "pi-t1");
  const completedGraph = (): TaskGraph => {
    const state = attemptGraph(authority, "completed");
    return { ...state, tasks: state.tasks.map((task) => task.id === "T1" ? { ...task, repository_baseline: [] } : task) };
  };

  it("retires a completed Task's reservation under its current authority without touching its input", () => {
    const completed = completedGraph();
    const retired = retireCompletedImplementation(completed, authority);
    expect(retired.retired).toBe(true);
    expect(retired.state.executing_tasks).toEqual(["T2"]);
    for (const field of ATTEMPT_FIELDS) expect(retired.state.tasks[0]?.[field]).toBeUndefined();
    expect(retired.state.tasks[0]?.repository_baseline).toBeUndefined();
    expect(retired.state.tasks[1]).toBe(completed.tasks[1]);
    expect(completed.executing_tasks).toEqual(["T1", "T2"]);
    expect(completed.tasks[0]?.active_implementation_attempt).toBe(authority);
  });

  it.each<readonly [string, () => TaskGraph, ImplementationAttemptAuthority]>([
    ["a still-pending Task", () => attemptGraph(authority), authority],
    ["a completed Task whose current attempt is another authority", completedGraph, attemptAuthority("T1", "pi-other")],
    ["a missing Task", completedGraph, attemptAuthority("T9", "pi-t9")],
  ])("keeps the reservation of %s", (_name, build, expected) => {
    const state = build();
    expect(retireCompletedImplementation(state, expected)).toEqual({ state, retired: false });
  });
});

describe("reservedAuthorityIsCurrent", () => {
  const authority = attemptAuthority("T1", "pi-t1");

  it.each<readonly [string, ImplementationAttemptAuthority, boolean]>([
    ["the Task's current attempt", authority, true],
    ["another attempt of the same Task", attemptAuthority("T1", "pi-other"), false],
    ["a Task that holds no attempt", attemptAuthority("T2", "pi-t1"), false],
    ["a Task the graph does not hold", attemptAuthority("T9", "pi-t1"), false],
  ])("judges %s by the authority's own Task and digest", (_name, candidate, current) => {
    expect(reservedAuthorityIsCurrent(attemptGraph(authority), candidate)).toBe(current);
  });
});

describe("clearCurrentReservedAuthority", () => {
  const authority = attemptAuthority("T1", "pi-t1");

  it("leaves every attempt field in place for an authority whose digest is not the Task's current attempt", () => {
    const state = attemptGraph(authority);
    const cleared = clearCurrentReservedAuthority(state, attemptAuthority("T1", "pi-other"));
    expect(cleared.tasks[0]).toEqual(state.tasks[0]);
  });

  it("releases exactly the matching Task's attempt state without touching its input or other Tasks", () => {
    const state = attemptGraph(authority);
    const cleared = clearCurrentReservedAuthority(state, authority);
    for (const field of ATTEMPT_FIELDS) expect(cleared.tasks[0]?.[field]).toBeUndefined();
    expect(cleared.tasks[1]).toBe(state.tasks[1]);
    expect(state.tasks[0]?.active_implementation_attempt).toBe(authority);
    expect(cleared.executing_tasks).toEqual(["T1", "T2"]);
  });
});

describe("renderExactPiSettlement", () => {
  const authority = attemptAuthority("T1", "pi-scope-violation");
  const observedAt = parseIsoInstant("2026-08-24T00:01:00.000Z");
  if (!observedAt.ok) throw new Error("fixture instant failed");
  const settled = (parserModifiedPaths: readonly string[]) => settleObservedImplementation(
    attemptGraph(authority),
    authority,
    observedAt.value,
    { contractTask: NO_CONTRACT_TASK_OBSERVATION, changedFileLint: { kind: "clean" }, taskCompleted: true, newTests: NEW_TEST_EVIDENCE_NOT_WRITTEN },
    TRUSTED_LEDGER_ONLY_POLICY,
    buildTaskLocalByteObservation({
      attemptBaseline: [],
      currentAttemptScope: [],
      proofBaseline: [],
      currentProofScope: [],
      parserModifiedPaths,
      priorAttributedPaths: [],
      repositoryChangedPaths: [],
      siblingOwnedPaths: [],
      engineSkeletons: NO_ENGINE_SKELETONS,
    }),
  );

  it("names the paths a byte-scope violation wrote outside the declared files, beside the proof failures", () => {
    const application = settled(["foreign.ts", ".tmp-pi-leak.ts"]);
    expect(application.kind).toBe("applied");
    if (application.kind !== "applied") return;
    const settlement = "retry-required: test-result-missing, new-tests-not-observed, " +
      "task-byte-scope-violation (outside the declared files: .tmp-pi-leak.ts, foreign.ts)";
    expect(renderExactPiSettlement("T1", ["prior"], { application: { ...application, reports: NO_REPORTS } }))
      .toEqual(outcome(["prior", `loom(pi): T1 settlement: ${settlement}`]));
    expect(application.state.tasks[0]?.failure_reason).toBe(settlement);
  });

  it("renders an ignored result and an Oracle error without a settlement line", () => {
    const state = attemptGraph(authority);
    expect(renderExactPiSettlement("T1", [], { application: { kind: "ignored", state, reason: "stale" } }))
      .toEqual(outcome(["loom(pi): T1 result ignored (stale)"]));
    const error = { kind: "invalid-task" as const, errors: ["bad"] as const };
    const diagnostic = `loom(pi): exact Oracle settlement failed for T1: ${JSON.stringify(error)} — current attempt preserved`;
    expect(renderExactPiSettlement("T1", [], { application: { kind: "error", state, error } }))
      .toEqual(outcome([diagnostic], [diagnostic]));
  });
});

describe("observeImplementationTranscript", () => {
  const bashCall = (command: string, output: string) => [
    { role: "assistant", content: [{ type: "toolCall", id: "call-tests", name: "bash", arguments: { command } }] },
    {
      role: "toolResult", toolCallId: "call-tests", toolName: "bash", isError: false,
      content: [{ type: "text", text: output }],
    },
  ];
  const BUN_PASS = "bun test v1.3.0\n 1 pass\n 0 fail\n 1 expect() calls\nRan 1 test across 1 file.\n";

  it("names a transcript that is not a Pi message array as the harness's malformed transcript, and carries nothing else", () => {
    const observed = observeImplementationTranscript("not messages", "T1", "/repo");
    expect(observed).toEqual({
      kind: "malformed",
      fault: {
        party: "environment",
        kind: "transcript-malformed",
        detail: expect.stringMatching(/^Pi transcript evidence capture failed: \S/),
      },
    });
  });

  it("names a message array whose only defects are tool-call fields as the agent's malformed tool call (ADR-0130)", () => {
    const messages = [{ role: "assistant", content: [{ type: "toolCall", id: "call-1", name: "write", arguments: "not an object" }] }];
    expect(observeImplementationTranscript(messages, "T1", "/repo")).toEqual({
      kind: "malformed",
      fault: {
        party: "agent",
        kind: "malformed-tool-call",
        detail: expect.stringMatching(/^Pi transcript evidence capture failed: .*arguments/),
      },
    });
  });

  it("names a mixed defect, a tool call and the envelope, as the harness's malformed transcript", () => {
    const messages = [
      { role: "assistant", content: [{ type: "toolCall", id: "call-1", name: "write", arguments: "not an object" }] },
      42,
    ];
    expect(observeImplementationTranscript(messages, "T1", "/repo")).toMatchObject({
      kind: "malformed",
      fault: { party: "environment", kind: "transcript-malformed" },
    });
  });

  it("accepts structured test evidence from a classified test run, with no missing-evidence log", () => {
    const messages = bashCall("bun test engine/tests/pi/subagent-settlement.test.ts", BUN_PASS);
    const observed = observeImplementationTranscript(messages, "T1", "/repo");
    expect(observed).toEqual({
      kind: "accepted",
      log: [],
      writeTargets: [],
      test: { kind: "structured", evidence: { passed: true, evidence: expect.stringContaining("1 pass") } },
    });
  });

  it("records no test result, and logs why, when no Bash call was a test run", () => {
    const observed = observeImplementationTranscript(bashCall("ls", "file.ts\n"), "T1", "/repo");
    expect(observed).toMatchObject({
      kind: "accepted",
      test: {
        kind: "missing",
        why: "loom(pi): T1 produced no structured test evidence (no Bash call was classified as a test run) — " +
          "no test result recorded (test-result-missing); the wave gate will reject it",
      },
      log: [],
    });
  });

  it("names the classified commands and verdict when a test run minted no structured evidence", () => {
    const observed = observeImplementationTranscript(bashCall("bun test &", BUN_PASS), "T1", "/repo");
    expect(observed).toMatchObject({ kind: "accepted", test: { kind: "missing", why: expect.stringContaining("classified=[bun test &]") } });
  });

  it("folds write targets from the same projection: every write, edit and multi-edit call, whatever its result", () => {
    const observed = observeImplementationTranscript([
      { role: "assistant", content: [
        { type: "toolCall", id: "w", name: "write", arguments: { path: "src/a.ts" } },
        { type: "toolCall", id: "e", name: "edit", arguments: { file_path: "src/b.ts" } },
        { type: "toolCall", id: "m", name: "multi_edit", arguments: { edits: [{ path: "src/c.ts" }] } },
      ] },
      { role: "toolResult", toolCallId: "e", toolName: "edit", isError: true, content: [{ type: "text", text: "no match" }] },
    ], "T1", "/repo");
    expect(observed).toMatchObject({ kind: "accepted", writeTargets: ["src/a.ts", "src/b.ts", "src/c.ts"] });
  });

  it("logs each write call that names no provable target, which attributes no path", () => {
    const observed = observeImplementationTranscript([
      ...bashCall("bun test engine/tests/pi/subagent-settlement.test.ts", BUN_PASS),
      { role: "assistant", content: [
        { type: "toolCall", id: "e", name: "edit", arguments: { path: "src/a.ts" } },
        { type: "toolCall", id: "m", name: "multi_edit", arguments: { edits: [{ path: "src/b.ts" }, {}] } },
      ] },
    ], "T1", "/repo");
    expect(observed).toEqual({
      kind: "accepted",
      writeTargets: ["src/a.ts"],
      test: { kind: "structured", evidence: { passed: true, evidence: expect.stringContaining("1 pass") } },
      log: [
        "loom(pi): T1 transcript write call names no provable target (MultiEdit call #3: write input.edits[1] " +
          "must name one non-empty path, file_path, or filePath target) — not attributed to files_modified",
      ],
    });
  });
});

describe("piTestEvidence", () => {
  const DIGEST = "d".repeat(64);
  const testRun = (exit: number, origin: TestRunOrigin): Evidence =>
    ({ kind: "TestRun", origin, command: "run", exit, report: parseReportSummary(1, exit, "junit-xml", undefined) });
  const engineRun = (exit: number, root = "/work"): Evidence => testRun(exit, engineRunOrigin(root, DIGEST));
  const ownRun = testRun(0, AGENT_COMMAND_ORIGIN);
  const engineRuns = engineRunPolicy("/work", DIGEST);
  const transcriptPass = { kind: "structured", evidence: testEvidenceOf(true, "1 pass") } as const;
  const judged = (events: readonly Evidence[], transcript: Parameters<typeof piTestEvidence>[0] = { kind: "missing", why: "no run" }) =>
    piTestEvidence(transcript, { kind: "read", events }, engineRuns, WHOLE_RUN_SCOPE);

  it("judges a graph that counts engine runs from the child's ledger, whatever its transcript shows", () => {
    for (const transcript of [transcriptPass, { kind: "missing", why: "no run" }] as const) {
      expect(judged([engineRun(0)], transcript)).toMatchObject({ test: { result: { verdict: "trusted-pass" } }, proofEvaluationPolicy: TRUSTED_LEDGER_ONLY_POLICY, log: [] });
      expect(judged([engineRun(1)], transcript).test?.result.verdict).toBe("trusted-fail");
    }
  });

  it("admits neither the agent's own command nor a run made in another tree there", () => {
    for (const run of [ownRun, engineRun(0, "/main")]) {
      expect(judged([run], transcriptPass).test?.result).toMatchObject({ verdict: "untrusted", passed: false, provenance: "unverified" });
    }
  });

  it("trusts nothing when that ledger could not be read, and says so", () => {
    expect(piTestEvidence(transcriptPass, { kind: "unreadable", reason: "gone" }, engineRuns, WHOLE_RUN_SCOPE).test?.result)
      .toMatchObject({ verdict: "untrusted", passed: false, label: expect.stringContaining("snapshot-read-failed") });
  });

  it("judges any other graph from the transcript, and logs why it proves nothing", () => {
    const ledger = { kind: "read", events: [engineRun(1)] } as const;
    expect(piTestEvidence(transcriptPass, ledger, AGENT_COMMAND_EVIDENCE, WHOLE_RUN_SCOPE)).toMatchObject({
      test: { result: { verdict: "untrusted", passed: true, provenance: "pi-structured" } }, proofEvaluationPolicy: PI_STRUCTURED_EVIDENCE_POLICY, log: [],
    });
    expect(piTestEvidence({ kind: "missing", why: "no run" }, ledger, AGENT_COMMAND_EVIDENCE, WHOLE_RUN_SCOPE)).toMatchObject({ test: null, log: ["no run"] });
  });
});

describe("reduceLockedReviewEvidence and its renderers", () => {
  const slotBound: PiReviewAttemptAuthority = {
    kind: "slot-bound", taskId: "T1", agentType: AGENT, generation: 1,
    packetId: "a".repeat(64), slotId: "wave-slot:code-reviewer", attempted: 1,
  };
  const reduce = (
    state: TaskGraph,
    taskId: string,
    resolution: ReviewResolution,
    reviewAuthority: PiReviewAttemptAuthority | null = null,
  ) => reduceLockedReviewEvidence(state, { agentType: AGENT, taskId, reviewAuthority, resolutionFor: () => resolution });
  const FAILURE = "code-reviewer exited 1";

  it("reports a vanished review Task as missing and leaves state untouched", () => {
    const state = legacyReviewGraph();
    const reduced = reduce(state, "T9", resolveReviewFindings(REVIEW_TRANSCRIPT, AGENT));
    expect(reduced).toEqual({ state, value: { kind: "missing" } });
    expect(reduced.state).toBe(state);
  });

  it("rejects a reservation that does not match the Task's current review authority", () => {
    const state = legacyReviewGraph();
    const reduced = reduce(state, "T1", resolveReviewFindings(REVIEW_TRANSCRIPT, AGENT), slotBound);
    expect(reduced.state).toBe(state);
    expect(reduced.value).toEqual({
      kind: "authority-rejected",
      problem: "failed reviewer reservation does not match exact current Task/Review Run slot authority",
    });
  });

  it("applies parsed findings under the lock and reports the change", () => {
    const state = legacyReviewGraph();
    const resolution = resolveReviewFindings(REVIEW_TRANSCRIPT, AGENT);
    const reduced = reduce(state, "T1", resolution);
    expect(reduced.value).toMatchObject({ kind: "applied", resolution, changed: true });
    if (reduced.value.kind !== "applied") return;
    expect(reduced.state.tasks[0]).toBe(reduced.value.task);
    expect(reduced.value.task.critical_findings).toEqual(["unchecked cast in the reducer"]);
    expect(state.tasks[0]?.critical_findings).toBeUndefined();
  });

  it("folds an unchanged application into applied with changed: false and the input state", () => {
    const state = legacyReviewGraph();
    const reduced = reduce(state, "T1", { kind: "ignored-stale", agent: AGENT, message: "stale packet" });
    expect(reduced.state).toBe(state);
    expect(reduced.value).toMatchObject({ kind: "applied", changed: false, task: state.tasks[0] });
  });

  const applied = reduce(legacyReviewGraph(), "T1", resolveReviewFindings(REVIEW_TRANSCRIPT, AGENT)).value;
  const failed = reduce(legacyReviewGraph(), "T1", resolveReviewFindings("no summary", AGENT)).value;
  const unchanged = reduce(legacyReviewGraph(), "T1", { kind: "ignored-stale", agent: AGENT, message: "stale packet" }).value;
  const logOf = (application: LockedReviewEvidenceApplication): string => {
    if (application.kind !== "applied") throw new Error("fixture must be applied");
    return reviewResolutionLog("T1", application.resolution, application.task, application.changed);
  };

  it.each<readonly [string, LockedReviewEvidenceApplication, ReturnType<typeof outcome>]>([
    ["missing", { kind: "missing" },
      processingFailure(`WARNING: ${AGENT} review task T1 is not in the task graph — findings NOT stored`)],
    ["authority-rejected", { kind: "authority-rejected", problem: "has no authority" },
      processingFailure(`WARNING: ${AGENT} review task T1 has no authority — findings NOT stored`)],
    ["applied", applied, outcome(["Task T1 review: blocked (1 critical)"])],
    ["applied but unchanged", unchanged, outcome([logOf(unchanged)])],
  ])("renderReviewEvidence renders %s", (_name, application, expected) => {
    expect(renderReviewEvidence(AGENT, "T1", application)).toEqual(expected);
  });

  it.each<readonly [string, LockedReviewEvidenceApplication, ReturnType<typeof outcome>]>([
    ["a stored failure", failed, outcome([logOf(failed)])],
    ["a duplicate/stale failure (changed: false)", unchanged, processingFailure(
      `loom(pi): ${FAILURE}; review task T1 rejected duplicate/stale failure evidence ` +
        "under the state lock — review evidence NOT stored",
    )],
    ["a vanished Task", { kind: "missing" }, processingFailure(
      `loom(pi): ${FAILURE}; review task T1 is not in the task graph — review evidence NOT stored`,
    )],
    ["a rejected authority", { kind: "authority-rejected", problem: "has no authority" }, processingFailure(
      `loom(pi): ${FAILURE}; review task T1 has no authority under the state lock — review evidence NOT stored`,
    )],
  ])("renderFailedReviewEvidence renders %s", (_name, application, expected) => {
    expect(renderFailedReviewEvidence(FAILURE, "T1", application)).toEqual(expected);
  });

  it("marks a stored failure as evidence_capture_failed in its log line", () => {
    expect(logOf(failed)).toMatch(/— marking evidence_capture_failed$/);
  });
});

describe("reducePiSpecCheckResult", () => {
  const NOW = "2026-08-16T00:00:00.000Z";
  const runId = parseOrchestrationRunId("run.pi-spec-check");
  const authorityDigest = parseArtifactDigest("a".repeat(64));
  const batchEpoch = parseArtifactDigest("b".repeat(64));
  const floor = parseSettledFloor({ kind: "settled", count: 0 });
  if (!runId.ok || !authorityDigest.ok || !batchEpoch.ok || floor === null) {
    throw new Error("invalid spec-check authority fixture constants");
  }
  const DOCUMENTS: WaveSpecCheckDocumentsAuthority = {
    spec: { path: null, contentDigest: null },
    plan: { path: null, contentDigest: null },
  };
  const parsed = parseTaskGraph({
    ...legacyReviewGraph(),
    active_wave_gate: {
      schemaVersion: 1, kind: "active-wave-gate", runId: runId.value, wave: 1,
      authorityDigest: authorityDigest.value, revision: 1, terminalOutcome: null,
    },
    wave_review_epoch: {
      runId: runId.value, wave: 1, batchEpoch: batchEpoch.value, specCheckDocuments: DOCUMENTS,
      specCheckSlotAuthority: { slot_id: "wave-slot:spec-check", attempted: 1 }, settledSpecCheckFloor: floor,
    },
  });
  if (!parsed.ok) throw new Error(`invalid spec-check graph fixture: ${parsed.error}`);
  const state = parsed.value;
  const authority = currentPiSpecCheckAuthority(state);
  if (authority === null) throw new Error("spec-check fixture lacks exact authority");
  const rejected = (problem: string) => {
    const diagnostic = `spec-check evidence rejected: ${problem}; protected state unchanged`;
    return outcome([`loom(pi): ${diagnostic}`], [diagnostic]);
  };
  const report = (critical: number) => parseSpecCheckOutput(specCheckFooter({
    critical: Array.from({ length: critical }, (_, at) => `requirement R${at + 1} is unimplemented`),
  }));

  it.each<readonly [string, Parameters<typeof reducePiSpecCheckResult>[1], WaveSpecCheckDocumentsAuthority, string]>([
    ["no reserved authority", null, DOCUMENTS, "spec-check result has no exact reserved Wave slot/attempt authority"],
    ["a reserved attempt the current slot does not carry", { ...authority, attempt: 2 }, DOCUMENTS,
      `reserved spec-check authority run.pi-spec-check/1/wave-slot:spec-check/2 does not match current run.pi-spec-check/1/wave-slot:spec-check/1`],
    ["spec bytes the epoch did not freeze", authority, { ...DOCUMENTS, spec: { path: "spec.md", contentDigest: authorityDigest.value } },
      "current spec/plan bytes do not match exact Wave spec-check authority"],
  ])("rejects %s and leaves protected state untouched", (_name, reserved, documents, problem) => {
    const reduced = reducePiSpecCheckResult(state, reserved, { kind: "parsed", findings: report(0) }, documents, NOW);
    expect(reduced.state).toBe(state);
    expect(reduced.value).toEqual(rejected(problem));
  });

  it.each([[0, false], [1, true]] as const)("settles a parsed report with %i critical, deriving blocked=%s", (critical, blocked) => {
    const reduced = reducePiSpecCheckResult(state, authority, { kind: "parsed", findings: report(critical) }, DOCUMENTS, NOW);
    expect(reduced.value).toEqual(outcome());
    expect(reduced.state.spec_check).toMatchObject({ wave: 1, run_at: NOW, verdict: blocked ? "BLOCKED" : "PASSED" });
    expect(reduced.state.wave_gates["1"]?.blocked ?? false).toBe(blocked);
  });

  it("records a capture failure as evidence_capture_failed and logs its cause", () => {
    const reduced = reducePiSpecCheckResult(state, authority, { kind: "capture-failed", error: "transcript unreadable" }, DOCUMENTS, NOW);
    expect(reduced.state.spec_check).toMatchObject({ wave: 1, verdict: "EVIDENCE_CAPTURE_FAILED" });
    const specCheck = reduced.state.spec_check;
    if (specCheck?.verdict !== "EVIDENCE_CAPTURE_FAILED") return;
    expect(specCheck.error).toContain("transcript unreadable");
    expect(reduced.value).toEqual(outcome([`loom(pi): ${specCheck.error} — marking spec-check evidence_capture_failed`]));
  });
});

describe("reduceLockedPiPhaseResult", () => {
  it("keeps an empty graph in decompose when the decompose agent finishes (issue #50 Gap 1)", () => {
    const state: TaskGraph = {
      current_phase: "decompose",
      phase_artifacts: {},
      skipped_phases: [],
      spec_file: null,
      plan_file: null,
      tasks: [],
      wave_gates: {},
    };
    const specDir = parseSpecArtifactDirectory(SPEC_ARTIFACT_ROOT);
    if (!specDir.ok) throw new Error(specDir.message);
    const baseDir = "/nonexistent-project";
    const transition = observePhaseTransition("decompose", state, specDir.value, baseDir, { kind: "not-observed" });

    const reduced = reduceLockedPiPhaseResult(
      state,
      { agentType: "decompose-agent", completedPhase: "decompose", now: "2026-10-12T00:00:00.000Z", phaseArtifactBaseDir: baseDir },
      { updates: {}, transition },
    );

    expect(reduced.state).toEqual(state);
    expect(reduced.value).toEqual(outcome([`loom(pi): ${DECOMPOSE_AWAITS_POPULATION}`]));
  });
});

describe("transcriptTextOf", () => {
  it("joins only assistant and tool-result text, in order", () => {
    expect(transcriptTextOf([
      { role: "user", content: [{ type: "text", text: "prompt" }] },
      { role: "assistant", content: [{ type: "text", text: "a" }, { type: "opaque", originalType: "thinking" }] },
      { role: "toolResult", toolCallId: "c1", toolName: "bash", isError: false, content: [{ type: "text", text: "b" }] },
      { role: "other", originalRole: "custom", content: [{ type: "text", text: "ignored" }] },
    ])).toBe("a\nb");
  });
});

describe("outcome", () => {
  it("is frozen data with an empty default", () => {
    const empty = outcome();
    expect(empty).toEqual({ processingErrors: [], log: [] });
    expect(Object.isFrozen(empty) && Object.isFrozen(empty.log) && Object.isFrozen(empty.processingErrors)).toBe(true);
  });
});
