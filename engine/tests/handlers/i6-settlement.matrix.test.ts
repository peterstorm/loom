/**
 * I6 settlement wiring matrix (T9, AD-6, AD-7).
 *
 * The same epoch facts reach exact settlement through each harness's own
 * ledger boundary:
 *   - Claude Code: the session ledger's records, read into the agent's epoch
 *     by `claudeEpochLedger` (what `update-task-status` hands settlement);
 *   - Pi: the parent session's ledger read back under the child's grant epoch
 *     by `piImplementationLedger` over `piChildEvidence`.
 * Both settle through `settleExactImplementation`, and every row asserts the
 * two harnesses reach the identical I6 result. The remaining blocks cover the
 * unreadable-ledger and unfrozen-classification infrastructure paths, the one
 * `redThenGreenDuty` answer (frozen Proof first, each disagreement named),
 * the stored-evidence reconcile carry-forward, the brief's I6 section and
 * retry remedy, and the real SubagentStop handler path carrying the agent's
 * epoch ledger into settlement.
 */

import { frozenDocument } from "../fixtures/manifest-documents";
import { attemptRootAt } from "../fixtures/attempt-code-root";
import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { proofBaselineOf } from "../../src/core/attempt-bytes";
import { baselineRestoreCommand, NO_I6_REPAIR, restorePlan, type I6Repair, type RestoreSourceRead, type RestoreSteps } from "../../src/core/i6-restore-scope";
import {
  environmentBlockDetail,
  parseNewTestEvidence,
  redThenGreenDuty,
} from "../../src/core/implementation-application";
import {
  createImplementationAttemptAuthority,
  type ImplementationAttemptAuthority,
} from "../../src/core/implementation-completion";
import {
  redThenGreenRemedy,
  renderImplementationBrief,
  restoreSourceFor,
  RULE_DOCUMENTS,
  type ImplementationBriefInput,
  type RuleDocument,
} from "../../src/core/implementation-brief";
import { authorizeImplementationSpawn } from "../../src/core/implementation-retry";
import { parseRunScope, unobserved, type RunScope } from "../../src/core/run-scope";
import { engineRunOriginWire, preImplementationScope } from "../fixtures/engine-run-policy";
import {
  NO_CONTRACT_TASK_OBSERVATION,
  PI_STRUCTURED_EVIDENCE_POLICY,
  TRUSTED_LEDGER_ONLY_POLICY,
  type ProofEvaluationPolicy,
  type ProofObligationResult,
} from "../../src/core/proof-obligations";
import type { LedgerObservation, RedThenGreenGap, TestFileResult } from "../../src/core/red-then-green-types";
import { deriveTaskImplementationDispatch } from "../../src/core/task-implementation-dispatch";
import {
  parseAuthoredTaskRoster,
  populateTaskGraph,
  type AuthoredTask,
} from "../../src/core/task-graph-population";
import {
  freezeVerificationManifest,
  parseFrozenVerificationManifest,
  type FrozenVerificationManifest,
} from "../../src/core/verification-manifest";
import {
  settleExactImplementation,
  type ExactImplementationSettlement,
} from "../../src/handlers/helpers/exact-implementation-settlement";
import { reconcileTaskFromStoredEvidence } from "../../src/handlers/helpers/reconcile-implementation-proof";
import {
  claudeEpochLedger,
  runUpdateTaskStatus,
  type EvidenceSnapshot,
} from "../../src/handlers/subagent-stop/update-task-status";
import { registerTaskExecutionBatch } from "../../src/handlers/task-execution";
import { SUBAGENT_DIR } from "../../src/config";
import type { ImplementationAuthorityObservation } from "../../src/implementation-attempt-sidecar";
import { recordedTaskGraphPath } from "../fixtures/claude-implementation-attempt";
import type { ResolvedBaseDirectory } from "../../src/utils/no-follow-fs";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";
import { classifiedFiles } from "../fixtures/classified-files";
import { declaredDeletionRoots } from "../fixtures/declared-deletion-roots";
import { manifestedGraphFixture } from "../fixtures/task-lifecycle";
import {
  epochOf,
  parseAgentId,
  parseAgentType,
  parseSessionId,
  type AgentId,
  type AgentType,
  type EvidenceRecord,
  type SessionId,
} from "../../src/machine";
import { parseEvidenceLine } from "../../src/machine/evidence";
import { extractShellWriteTargets } from "../../src/core/shell-write-targets";
import { quoteShellArgument } from "../../src/core/shell-quoting";
import { guardDecision } from "../fixtures/guard-decision";
import type { Task, TaskGraph, TaskTestResult } from "../../src/types";
import { LOOM_PACKAGE_ROOT } from "../../src/utils/loom-package-root";
import { IMPLEMENTATION_BRIEF_TEMPLATE, readRestoreSource } from "../../src/orchestration/implementation-brief";
import { briefOwnership } from "../fixtures/owner-obligation";
import { unobservedSkeletons } from "../fixtures/frozen-signatures";
import { loomCommandsAt } from "../fixtures/loom-package-root";
import { piGrantedAgentId } from "../../../pi/write-grant";
import { piImplementationLedger } from "../../../pi/subagent-settlement";
import { GREEN_RUN, RED_RUN, rawTestRun, type RawEvent } from "../fixtures/raw-test-run";
import { mutationManifest } from "../fixtures/task-mutation";
import { AGENT_COMMAND_ORIGIN } from "../../src/machine/types";
import { agentCommandGraph, i6RunnerManifest } from "../fixtures/i6-runner-manifest";
import { AFFECTED_RUNNER } from "../fixtures/stop-check-runners";
import { declaredFilesChangedPorts } from "../fixtures/declared-files-changed-ports";
import { noAgentsNow } from "../fixtures/graph-agents";
import { NO_TASK_ADVISORIES } from "../fixtures/task-advisories";
import { baselineOf, deleteOnly, proofBaselineSource, restoreFrom, type SnapshotsByPath } from "../fixtures/restore-source";

// --- Identities ---

function required<T>(value: T | null, label: string): T {
  if (value === null) throw new Error(`fixture ${label} must parse`);
  return value;
}

const ROOT = "/fixture";
const AGENT_TYPE: AgentType = required(parseAgentType("code-implementer-agent"), "agent type");
const CLAUDE_AGENT: AgentId = required(parseAgentId("agent-7"), "Claude agent id");
const PARENT_SESSION: SessionId = required(parseSessionId("pi-parent-session"), "Pi parent session");
const GRANT_TOKEN = "c".repeat(64);
const PI_AGENT: AgentId = required(piGrantedAgentId(GRANT_TOKEN), "Pi grant agent id");
const CLAUDE_EPOCH = epochOf(CLAUDE_AGENT, AGENT_TYPE);
const PI_EPOCH = epochOf(PI_AGENT, AGENT_TYPE);

// --- Files and runs ---

const LEDGER_TEST = "engine/tests/core/ledger.test.ts";
const REPLAY_TEST = "engine/tests/core/replay.test.ts";
const LEDGER_IMPL = "engine/src/core/ledger.ts";
const LEDGER_TYPES = "engine/src/core/ledger-types.ts";
const LEDGER_FIXTURES = "engine/tests/fixtures/ledger-fixtures.ts";
const REPORTED_LEDGER_TEST = "tests/core/ledger.test.ts";
const REPORTED_REPLAY_TEST = "tests/core/replay.test.ts";


const passing = (file: string): TestFileResult => ({ file, executed: 2, failed: 0, skipped: 0, collectionError: false });
const failing = (file: string): TestFileResult => ({ file, executed: 2, failed: 1, skipped: 0, collectionError: false });
const collectionError = (file: string): TestFileResult => ({ file, executed: 1, failed: 1, skipped: 0, collectionError: true });
const write = (path: string, via: "tool" | "shell" = "tool"): RawEvent => ({ kind: "FileWrite", path, via });

const run = rawTestRun;
const reportlessRun = (exit: number): RawEvent => ({ kind: "TestRun", origin: AGENT_COMMAND_ORIGIN, command: GREEN_RUN, exit, report: null });
const red = (file = REPORTED_LEDGER_TEST): RawEvent => run([failing(file)]);
const green = (...files: readonly string[]): RawEvent =>
  run((files.length === 0 ? [REPORTED_LEDGER_TEST] : files).map(passing));

/** Ledger lines as the production line parser reads them back, under `epoch`. */
function records(events: readonly RawEvent[], epoch: string, foreign: readonly RawEvent[] = []): readonly EvidenceRecord[] {
  const line = (event: RawEvent, owner: string, index: number): EvidenceRecord => {
    const parsed = parseEvidenceLine(JSON.stringify({ epoch: owner, event, callId: `call_${owner}_${index}` }));
    if (!parsed.ok) throw new Error(`fixture ledger line ${index} is unreadable: ${parsed.error}`);
    return parsed.value;
  };
  // A foreign epoch's facts interleave; neither harness may credit them.
  return [
    ...foreign.map((event, index) => line(event, "agent-99:code-implementer-agent", index)),
    ...events.map((event, index) => line(event, epoch, index)),
  ];
}

const TRANSPORTS = ["Claude", "Pi"] as const;
/** Which `harnessLedgers` observation each transport settles from. */
const LEDGER_KEY = { Claude: "claude", Pi: "pi" } as const satisfies Record<(typeof TRANSPORTS)[number], string>;

/** Each harness's epoch observation of the same facts. */
function harnessLedgers(events: readonly RawEvent[]): Readonly<{ claude: LedgerObservation; pi: LedgerObservation }> {
  const foreign = [write(LEDGER_IMPL), red(), green()];
  const claude = claudeEpochLedger({ kind: "read", records: records(events, CLAUDE_EPOCH, foreign) }, CLAUDE_AGENT, AGENT_TYPE);
  const piLedger = records(events, PI_EPOCH, foreign);
  const pi = piImplementationLedger(PARENT_SESSION, GRANT_TOKEN, AGENT_TYPE, {
    readEvidence: (session: SessionId) => session === PARENT_SESSION ? piLedger : [],
  });
  return { claude, pi };
}

// --- Population and settlement ---

type NewTests = "required" | "claimant";

function authoredTask(id: string, fileList: readonly string[], newTests: NewTests = "required"): AuthoredTask {
  return {
    id,
    description: `implement ${id}`,
    agent: "code-implementer-agent",
    wave: 1,
    depends_on: [],
    spec_anchors: [],
    spec_contributions: [],
    verification_policy: {
      regression: { kind: "required" },
      new_tests: newTests === "required"
        ? { kind: "required" }
        : { kind: "waived", reason: "covered-by-acceptance-contract" },
    },
    file_list: fileList,
  };
}

/**
 * A populated graph. By default it admits agent commands (as a graph frozen
 * before engine-run evidence), since these scenarios pin how the judge reads
 * agent-command facts; `frozen` keeps the test-evidence mode population froze.
 */
function populate(tasks: readonly AuthoredTask[], manifest: FrozenVerificationManifest | undefined, evidence: "agent-command" | "frozen" = "agent-command"): TaskGraph {
  const roster = parseAuthoredTaskRoster(tasks);
  if (!roster.ok) throw new Error(`fixture roster refused: ${roster.error}`);
  const populated = populateTaskGraph(
    { current_phase: "decompose", phase_artifacts: {}, skipped_phases: [], spec_file: null, plan_file: "plan.md", tasks: [], wave_gates: {} },
    {
      planTitle: "Ledger plan",
      validatedPlanFile: "plan.md",
      tasks: roster.value,
      verificationManifest: manifest ?? i6RunnerManifest(),
      specIndex: { kind: "unavailable", reason: { kind: "no-spec-file" } },
      observedSpecFile: null,
      force: false,
      proofBoundary: { kind: "absent", cause: "fixture: no Git repository root" }, engineRevision: { kind: "not-observed", cause: "fixture" },
      contracts: [],
      invariants: [],
    },
  );
  if (!populated.ok) throw new Error(`fixture population refused: ${populated.error.message}`);
  return evidence === "frozen" ? populated.value.state : agentCommandGraph(populated.value.state);
}

function operatorPatternManifest(suffixes: readonly string[]): FrozenVerificationManifest {
  const source = { schemaVersion: 2, kind: "loom-verification-manifest", checks: [], testFileSuffixes: suffixes, affectedRunner: AFFECTED_RUNNER, taskMutationCheck: "off" };
  const frozen = freezeVerificationManifest(new TextEncoder().encode(JSON.stringify(source)));
  if (!frozen.ok) throw new Error(frozen.error.errors.join("; "));
  return frozen.value;
}

/** Today's exact engine-default freeze: what every TaskGraph populated before I6 carries. */
function preFeatureManifest(): FrozenVerificationManifest {
  const parsed = parseFrozenVerificationManifest({
    schemaVersion: 1,
    kind: "frozen-verification-manifest",
    source: { kind: "engine-default" },
    manifestDigest: "f151b9015dd8afd2c9ff94add17a86f6b5a9b0408931b31af70e9d4629823d6c",
    projectChecks: [],
  });
  if (!parsed.ok) throw new Error(`pre-feature manifest refused: ${parsed.error.errors.join("; ")}`);
  return parsed.value;
}

const taskOf = (graph: TaskGraph, taskId: string): Task => {
  const task = graph.tasks.find(({ id }) => id === taskId);
  if (task === undefined) throw new Error(`no ${taskId} in the fixture graph`);
  return task;
};

function reserved(graph: TaskGraph, taskId: string, reservationId = `t9-${taskId}`): Readonly<{ graph: TaskGraph; attempt: ImplementationAttemptAuthority }> {
  const task = taskOf(graph, taskId);
  const parsed = createImplementationAttemptAuthority({
    taskId: task.id,
    wave: task.wave,
    semanticAttempt: 1,
    reservationId,
    headSha: "a".repeat(40),
    reservedAt: "2026-10-16T00:00:00.000Z",
    taskScopeBaseline: [],
    dirtySetBaseline: [],
  });
  if (!parsed.ok) throw new Error(parsed.error.errors.join("; "));
  const attempt = parsed.value;
  return {
    attempt,
    graph: {
      ...graph,
      executing_tasks: [taskId],
      tasks: graph.tasks.map((candidate): Task => candidate.id === taskId
        ? { ...candidate, active_implementation_attempt: attempt, reserved_at: attempt.reservedAt, start_sha: "d".repeat(40) }
        : candidate),
    },
  };
}

type SettleOptions = Readonly<{
  transport?: "Claude" | "Pi";
  policy?: ProofEvaluationPolicy;
  testResult?: TaskTestResult;
  newTestsWritten?: boolean;
  /** Set for a second attempt of one history: each of its receipts names a reservation of its own. */
  reservationId?: string;
}>;

function settle(
  graph: TaskGraph,
  taskId: string,
  ledger: LedgerObservation,
  options: SettleOptions = {},
): ExactImplementationSettlement {
  const { graph: state, attempt } = reserved(graph, taskId, options.reservationId);
  const transport = options.transport ?? "Claude";
  return settleExactImplementation(state, {
    transport,
    authority: attempt,
    observedAt: "2026-10-16T00:05:00.000Z" as never,
    parserModifiedPaths: [],
    parserPathLabel: `${transport} fixture paths`,
    taskCompleted: true,
    test: { result: options.testResult ?? { verdict: "trusted-pass" }, evidence: `${transport} test evidence` },
    proofEvaluationPolicy: options.policy ?? (transport === "Pi" ? PI_STRUCTURED_EVIDENCE_POLICY : TRUSTED_LEDGER_ONLY_POLICY),
    ledger,
  }, declaredFilesChangedPorts(taskOf(state, taskId).file_list ?? [], options.newTestsWritten ?? true));
}

/** A Task's persisted I6 result, or undefined when its proof owes none or is not yet evaluated. */
function i6ResultOfTask(task: Task): ProofObligationResult | undefined {
  const proof = task.proof;
  if (proof === undefined || proof.state === "pending") return undefined;
  return proof.results.find((result) => result.obligation.kind === "red-then-green");
}

/** The persisted I6 result of a settled Task, or undefined when proof owes none. */
const i6Result = (settled: ExactImplementationSettlement, taskId: string): ProofObligationResult | undefined =>
  settled.application.kind === "applied" ? i6ResultOfTask(taskOf(settled.application.state, taskId)) : undefined;

const transitionOf = (settled: ExactImplementationSettlement): string | undefined =>
  settled.application.kind === "applied" ? settled.application.transition.kind : undefined;

/** An infrastructure settlement: no semantic retry counted, and the receipt says it consumed no attempt. */
function expectInfrastructureBlocked(task: Task): void {
  expect(task.retry_count).toBeUndefined();
  expect(task.implementation_attempt_history?.at(-1)).toMatchObject({ consumesSemanticAttempt: false });
}

/** Settle the same facts through both harness boundaries and require one answer. */
function settleOnBothHarnesses(graph: TaskGraph, events: readonly RawEvent[]) {
  const { claude, pi } = harnessLedgers(events);
  const claudeSettled = settle(graph, "T1", claude, { transport: "Claude" });
  const piSettled = settle(graph, "T1", pi, { transport: "Pi" });
  expect(pi).toEqual(claude);
  expect(i6Result(piSettled, "T1")).toEqual(i6Result(claudeSettled, "T1"));
  expect(transitionOf(piSettled)).toBe(transitionOf(claudeSettled));
  return { claude: claudeSettled, pi: piSettled };
}

function expectGapOnBoth(graph: TaskGraph, events: readonly RawEvent[], gap: RedThenGreenGap): void {
  const { claude } = settleOnBothHarnesses(graph, events);
  expect(environmentBlockDetail(claude.application)).toBeNull();
  expect(transitionOf(claude)).toBe("retry-required");
  expect(i6Result(claude, "T1")).toMatchObject({ state: "failed", failure: { kind: "red-then-green-unproven", gap } });
}

function expectShownOnBoth(
  graph: TaskGraph,
  events: readonly RawEvent[],
  shown: Readonly<{ red: number; redCommand?: string; implementationWrite: string; green: number; greenCommand?: string }>,
): void {
  const { claude } = settleOnBothHarnesses(graph, events);
  expect(transitionOf(claude)).toBe("implemented");
  expect(i6Result(claude, "T1")).toMatchObject({
    state: "satisfied",
    evidence: {
      kind: "red-then-green",
      red: { index: shown.red, command: shown.redCommand ?? RED_RUN },
      implementationWrite: shown.implementationWrite,
      green: { index: shown.green, command: shown.greenCommand ?? GREEN_RUN },
    },
  });
}

const i6Graph = (fileList: readonly string[] = [LEDGER_TEST, LEDGER_IMPL]): TaskGraph =>
  populate([authoredTask("T1", fileList)], i6RunnerManifest());

/** T1 with a Task-level artifact baseline: `created` files were missing at it, every other declared file present. */
function withArtifactBaseline(graph: TaskGraph, created: readonly string[]): TaskGraph {
  const task = taskOf(graph, "T1");
  const artifact_baseline = [...(task.file_list ?? [])].sort().map((artifact) => ({
    artifact,
    snapshot: created.includes(artifact) ? { kind: "missing" as const } : { kind: "sha256" as const, digest: "e".repeat(64) },
  }));
  return withTask(graph, { ...task, artifact_baseline });
}

/** A Vitest JSON run whose report lists `file` as failed to collect: no testcase at all. */
const jsonCollectionErrorRun = (file: string, command = RED_RUN): RawEvent => ({
  kind: "TestRun", origin: AGENT_COMMAND_ORIGIN,
  command,
  exit: 1,
  report: { total: 0, failed: 0, source: "vitest-json", files: { kind: "recorded", results: [{ file, executed: 0, failed: 0, skipped: 0, collectionError: true }] } },
});

// --- The matrix ---

describe("I6 settlement matrix: Claude Code and Pi settle the same epoch facts identically", () => {
  it("AS-005: red, then the first implementation write, then green satisfy I6 on both harnesses", () => {
    expectShownOnBoth(i6Graph(), [write(LEDGER_TEST), red(), write(LEDGER_IMPL), green()],
      { red: 1, implementationWrite: LEDGER_IMPL, green: 3 });
  });

  it("AS-006: an implementation write before the red run names red as out of order on both harnesses", () => {
    expectGapOnBoth(i6Graph(), [write(LEDGER_TEST), write(LEDGER_IMPL), red(), green()],
      { kind: "red-after-first-implementation-write" });
  });

  it("AS-007: no passing run after the implementation write names green as missing on both harnesses", () => {
    expectGapOnBoth(i6Graph(), [write(LEDGER_TEST), red(), write(LEDGER_IMPL), red()],
      { kind: "green-missing", untrustedOnly: false });
  });

  it("AS-008: no implementation write names the implementation write as missing on both harnesses", () => {
    expectGapOnBoth(i6Graph(), [write(LEDGER_TEST), red(), green()], { kind: "implementation-write-missing" });
  });

  it("AS-009: a collection-error-only failure is not red on both harnesses", () => {
    expect(taskOf(i6Graph(), "T1").artifact_baseline).toBeUndefined();
    expectGapOnBoth(i6Graph(), [write(LEDGER_TEST), run([collectionError(REPORTED_LEDGER_TEST)]), write(LEDGER_IMPL), green()],
      { kind: "red-missing", untrustedOnly: false });
  });

  it("AS-009: a collection error is not red for a Task whose implementation files all existed at its artifact baseline", () => {
    const graph = withArtifactBaseline(i6Graph(), []);
    expectGapOnBoth(graph, [write(LEDGER_TEST), jsonCollectionErrorRun(REPORTED_LEDGER_TEST), write(LEDGER_IMPL), green()],
      { kind: "red-missing", untrustedOnly: false });
  });

  it.each([
    { shape: "Vitest JSON", collectionRed: jsonCollectionErrorRun(REPORTED_LEDGER_TEST) },
    { shape: "JUnit", collectionRed: run([collectionError(REPORTED_LEDGER_TEST)]) },
  ])("AS-042: a $shape collection error is red on both harnesses when the Task creates its implementation file", ({ collectionRed }) => {
    const graph = withArtifactBaseline(i6Graph(), [LEDGER_TEST, LEDGER_IMPL]);
    expectShownOnBoth(graph, [write(LEDGER_TEST), collectionRed, write(LEDGER_IMPL), green()],
      { red: 1, implementationWrite: LEDGER_IMPL, green: 3 });
  });

  it("AS-010: a fixture write before red is the first implementation write on both harnesses", () => {
    expectGapOnBoth(i6Graph([LEDGER_TEST, LEDGER_FIXTURES, LEDGER_IMPL]),
      [write(LEDGER_TEST), write(LEDGER_FIXTURES), red(), write(LEDGER_IMPL), green()],
      { kind: "red-after-first-implementation-write" });
  });

  it("AS-011: a red run without an exit code and a green run without a report count on neither harness", () => {
    expectGapOnBoth(i6Graph(), [write(LEDGER_TEST), run([failing(REPORTED_LEDGER_TEST)], { exit: null }), write(LEDGER_IMPL), reportlessRun(0)],
      { kind: "red-missing", untrustedOnly: true });
  });

  it("AS-013: a file_list with no test file is refused at population, before any attempt can be spent on it", () => {
    expect(() => i6Graph([LEDGER_IMPL, LEDGER_TYPES])).toThrow(/requires new tests but its file_list holds no test file/);
  });

  it("AS-018: under a declared pattern a JVM Task proves I6 identically on both harnesses", () => {
    const main = "src/main/java/com/example/ledger/Ledger.java";
    const test = "src/test/java/com/example/ledger/LedgerTest.java";
    const graph = populate([authoredTask("T1", [main, test])], operatorPatternManifest(["Test.java"]));
    expectShownOnBoth(graph, [
      write(test),
      run([failing("com.example.ledger.LedgerTest")], { command: "mvn test" }),
      write(main),
      run([passing("com.example.ledger.LedgerTest")], { command: "mvn test" }),
    ], { red: 1, redCommand: "mvn test", implementationWrite: main, green: 3, greenCommand: "mvn test" });
  });

  it("AS-014: the same epoch facts settle to the identical judgment twice on each harness", () => {
    const events = [write(LEDGER_TEST), write(REPLAY_TEST), run([failing(REPORTED_LEDGER_TEST), passing(REPORTED_REPLAY_TEST)]), write(LEDGER_IMPL), green(REPORTED_LEDGER_TEST)];
    const graph = i6Graph([LEDGER_TEST, REPLAY_TEST, LEDGER_IMPL]);
    const first = settleOnBothHarnesses(graph, events);
    const second = settleOnBothHarnesses(graph, events);
    expect(second.claude).toEqual(first.claude);
    expect(second.pi).toEqual(first.pi);
    expect(i6Result(first.claude, "T1")).toMatchObject({ failure: { gap: { kind: "green-missing", untrustedOnly: false } } });
  });

  it("AS-012: a claimant Task owes no I6 on either harness, so an unread ledger never blocks it", () => {
    const graph = populate([
      authoredTask("T1", [LEDGER_TEST, LEDGER_IMPL]),
      authoredTask("T2", [REPLAY_TEST, "engine/src/core/replay.ts"], "claimant"),
    ], i6RunnerManifest());
    for (const transport of ["Claude", "Pi"] as const) {
      const settled = settle(graph, "T2", { kind: "unreadable", reason: "ledger file is corrupt" }, { transport });
      expect(transitionOf(settled)).toBe("implemented");
      expect(i6Result(settled, "T2")).toBeUndefined();
    }
  });
});

describe("Pi settlement reads the child's epoch from the parent ledger (FR-035)", () => {
  it("AS-037: a Pi child's red, first implementation write and green in the parent ledger satisfy I6", () => {
    const events = [write(LEDGER_TEST), red(), write(LEDGER_IMPL, "shell"), green()];
    const ledger = piImplementationLedger(PARENT_SESSION, GRANT_TOKEN, AGENT_TYPE, {
      readEvidence: (session: SessionId) => session === PARENT_SESSION ? records(events, PI_EPOCH) : [],
    });
    const settled = settle(i6Graph(), "T1", ledger, {
      transport: "Pi",
      testResult: { verdict: "untrusted", passed: true, label: "pi-structured", provenance: "pi-structured" },
    });
    expect(transitionOf(settled)).toBe("implemented");
    expect(i6Result(settled, "T1")).toMatchObject({
      state: "satisfied",
      evidence: { kind: "red-then-green", red: { index: 1 }, implementationWrite: LEDGER_IMPL, green: { index: 3 } },
    });
  });

  it("AS-038: Pi-structured transcript evidence with only report-less ledger runs fails I6 naming the untrusted-only red step", () => {
    const events = [write(LEDGER_TEST), reportlessRun(1), write(LEDGER_IMPL), reportlessRun(0)];
    const ledger = piImplementationLedger(PARENT_SESSION, GRANT_TOKEN, AGENT_TYPE, {
      readEvidence: () => records(events, PI_EPOCH),
    });
    for (const policy of [PI_STRUCTURED_EVIDENCE_POLICY, TRUSTED_LEDGER_ONLY_POLICY]) {
      const settled = settle(i6Graph(), "T1", ledger, {
        transport: "Pi",
        policy,
        testResult: { verdict: "untrusted", passed: true, label: "pi-structured", provenance: "pi-structured" },
      });
      expect(transitionOf(settled)).toBe("retry-required");
      expect(i6Result(settled, "T1")).toMatchObject({
        state: "failed",
        failure: { kind: "red-then-green-unproven", gap: { kind: "red-missing", untrustedOnly: true } },
      });
    }
  });

  it("AS-038: Pi-structured evidence with no ledger TestRun at all still names the untrusted-only step", () => {
    const ledger = piImplementationLedger(PARENT_SESSION, GRANT_TOKEN, AGENT_TYPE, {
      readEvidence: () => records([write(LEDGER_TEST), write(LEDGER_IMPL)], PI_EPOCH),
    });
    const settled = settle(i6Graph(), "T1", ledger, {
      transport: "Pi",
      testResult: { verdict: "untrusted", passed: true, label: "pi-structured", provenance: "pi-structured" },
    });
    expect(i6Result(settled, "T1")).toMatchObject({ failure: { gap: { kind: "red-missing", untrustedOnly: true } } });
  });

  it("names why a Pi child's epoch cannot be read instead of reading it as empty", () => {
    const registry = { readEvidence: (): readonly EvidenceRecord[] => [] };
    expect(piImplementationLedger(null, GRANT_TOKEN, AGENT_TYPE, registry)).toMatchObject({ kind: "unreadable", reason: expect.stringMatching(/parent session/) });
    expect(piImplementationLedger(PARENT_SESSION, null, AGENT_TYPE, registry)).toMatchObject({ kind: "unreadable", reason: expect.stringMatching(/write grant/) });
    expect(piImplementationLedger(PARENT_SESSION, GRANT_TOKEN, "bad/agent", registry)).toMatchObject({ kind: "unreadable", reason: expect.stringMatching(/agent type/) });
    expect(piImplementationLedger(PARENT_SESSION, "not-a-token", AGENT_TYPE, registry)).toMatchObject({ kind: "unreadable" });
    expect(piImplementationLedger(PARENT_SESSION, GRANT_TOKEN, AGENT_TYPE, {
      readEvidence: () => { throw new Error("EIO: ledger read failed"); },
    })).toEqual({ kind: "unreadable", reason: "EIO: ledger read failed" });
  });
});

describe("Claude Code settlement reads the agent's own epoch (claudeEpochLedger)", () => {
  it("keeps only the agent's epoch, in ledger order, with duplicate deliveries dropped", () => {
    const own = records([write(LEDGER_TEST), red()], CLAUDE_EPOCH, [write(LEDGER_IMPL)]);
    const duplicated = [...own, own[own.length - 1]!];
    const ledger = claudeEpochLedger({ kind: "read", records: duplicated }, CLAUDE_AGENT, AGENT_TYPE);
    expect(ledger).toEqual({ kind: "read", events: own.slice(1).map(({ event }) => event) });
  });

  it("is unreadable, never an empty epoch, when the ledger read failed or the agent identity is unknown", () => {
    expect(claudeEpochLedger({ kind: "unreadable", reason: "snapshot failed" }, CLAUDE_AGENT, AGENT_TYPE))
      .toEqual({ kind: "unreadable", reason: "snapshot failed" });
    expect(claudeEpochLedger({ kind: "read", records: [] }, null, AGENT_TYPE)).toMatchObject({ kind: "unreadable" });
    expect(claudeEpochLedger({ kind: "read", records: [] }, CLAUDE_AGENT, null)).toMatchObject({ kind: "unreadable" });
  });
});

describe("an unreadable ledger is an infrastructure failure, never a semantic retry", () => {
  it.each(TRANSPORTS)("settles an owed Task as infrastructure-blocked on %s when its ledger is unreadable", (transport) => {
    const settled = settle(i6Graph(), "T1", { kind: "unreadable", reason: "ledger line 4 is corrupt" }, { transport });
    expect(environmentBlockDetail(settled.application)).toContain("ledger line 4 is corrupt");
    expect(transitionOf(settled)).toBe("infrastructure-blocked");
    if (settled.application.kind !== "applied") return;
    expectInfrastructureBlocked(taskOf(settled.application.state, "T1"));
  });

  it.each(TRANSPORTS)("settles an owed Task as infrastructure-blocked on %s when its TaskGraph froze no test-file classification", (transport) => {
    const populated = i6Graph();
    expect(taskOf(populated, "T1").proof?.obligations.map(({ kind }) => kind)).toContain("red-then-green");
    const unclassified: TaskGraph = { ...populated, verification_manifest: preFeatureManifest() };
    const ledger = harnessLedgers([write(LEDGER_TEST), red(), write(LEDGER_IMPL), green()])[LEDGER_KEY[transport]];
    const settled = settle(unclassified, "T1", ledger, { transport });
    expect(environmentBlockDetail(settled.application)).toMatch(/T1 owes red-then-green but its TaskGraph freezes no test-file classification/);
    expect(transitionOf(settled)).toBe("infrastructure-blocked");
    if (settled.application.kind !== "applied") throw new Error("infrastructure settlement must apply");
    expectInfrastructureBlocked(taskOf(settled.application.state, "T1"));
  });

  it("FR-005: a pre-feature TaskGraph settles without consulting the ledger at all", () => {
    const graph = populate([authoredTask("T1", [LEDGER_TEST, LEDGER_IMPL])], preFeatureManifest());
    expect(taskOf(graph, "T1").proof?.obligations.map(({ kind }) => kind)).not.toContain("red-then-green");
    expect(transitionOf(settle(graph, "T1", { kind: "read", events: [] }))).toBe("implemented");
    expect(transitionOf(settle(graph, "T1", { kind: "unreadable", reason: "ledger file is corrupt" }))).toBe("implemented");
  });
});

// --- One answer to "does this Task owe I6" ---

const withTask = (graph: TaskGraph, task: Task): TaskGraph =>
  ({ ...graph, tasks: graph.tasks.map((candidate) => candidate.id === task.id ? task : candidate) });

describe("redThenGreenDuty: the frozen Proof decides, and every disagreement is named", () => {
  it("reads owed from the frozen Proof and hands over the frozen classification", () => {
    const graph = i6Graph();
    expect(redThenGreenDuty(taskOf(graph, "T1"), graph.verification_manifest)).toEqual({
      kind: "owed",
      testFiles: graph.verification_manifest?.testFiles,
    });
  });

  it("reads not-owed from a frozen Proof without red-then-green, whatever the era", () => {
    const claimant = populate([authoredTask("T1", [LEDGER_TEST, LEDGER_IMPL], "claimant")], i6RunnerManifest());
    expect(redThenGreenDuty(taskOf(claimant, "T1"), claimant.verification_manifest)).toEqual({ kind: "not-owed" });
    const preFeature = populate([authoredTask("T1", [LEDGER_TEST, LEDGER_IMPL])], preFeatureManifest());
    expect(redThenGreenDuty(taskOf(preFeature, "T1"), preFeature.verification_manifest)).toEqual({ kind: "not-owed" });
  });

  it("names a frozen Proof that owes I6 under a manifest with no test-file classification", () => {
    const graph = i6Graph();
    expect(redThenGreenDuty(taskOf(graph, "T1"), preFeatureManifest())).toEqual({
      kind: "classification-unfrozen",
      reason: "T1 owes red-then-green but its TaskGraph freezes no test-file classification",
    });
  });
});

// --- Stored-evidence reconcile (INV-6 sibling) ---

describe("reconcileTaskFromStoredEvidence carries a satisfied I6 result forward and never re-judges it", () => {
  const changed = [LEDGER_TEST, LEDGER_IMPL];
  const written = parseNewTestEvidence(true, "new tests in engine/tests/core/ledger.test.ts");

  /** A Task whose I6 was shown but whose proof failed on new-test evidence. */
  function failedOnNewTests(): Readonly<{ graph: TaskGraph; task: Task }> {
    const settled = settle(i6Graph(), "T1", harnessLedgers([write(LEDGER_TEST), red(), write(LEDGER_IMPL), green()]).claude, { newTestsWritten: false });
    expect(transitionOf(settled)).toBe("retry-required");
    if (settled.application.kind !== "applied") throw new Error("fixture settlement must apply");
    return { graph: settled.application.state, task: taskOf(settled.application.state, "T1") };
  }

  it("FR-012: keeps the earlier satisfied red-then-green evidence when another obligation is repaired", () => {
    const { graph, task } = failedOnNewTests();
    const reconciled = reconcileTaskFromStoredEvidence(task, changed, written, manifestedGraphFixture(graph).verification_manifest, NO_CONTRACT_TASK_OBSERVATION, { kind: "clean" });
    expect(reconciled.proof?.state).toBe("satisfied");
    expect(reconciled.proof?.state === "satisfied" ? reconciled.proof.evidence : []).toContainEqual({
      kind: "red-then-green",
      red: { index: 1, command: RED_RUN },
      implementationWrite: LEDGER_IMPL,
      green: { index: 3, command: GREEN_RUN },
    });
  });

  it("fails as ledger-unavailable when no satisfied I6 result exists to carry forward", () => {
    const settled = settle(i6Graph(), "T1", harnessLedgers([write(LEDGER_IMPL), green()]).claude);
    if (settled.application.kind !== "applied") throw new Error("fixture settlement must apply");
    const graph = settled.application.state;
    const reconciled = reconcileTaskFromStoredEvidence(taskOf(graph, "T1"), changed, written, manifestedGraphFixture(graph).verification_manifest, NO_CONTRACT_TASK_OBSERVATION, { kind: "clean" });
    expect(reconciled.proof).toMatchObject({
      state: "failed",
      failures: expect.arrayContaining([{ kind: "red-then-green-unproven", gap: { kind: "ledger-unavailable" } }]),
    });
  });

  it("FR-005: a pre-feature TaskGraph's Task is never newly obligated", () => {
    const manifest = preFeatureManifest();
    const graph = populate([authoredTask("T1", [LEDGER_TEST, LEDGER_IMPL])], manifest);
    const task: Task = { ...taskOf(graph, "T1"), test_result: { verdict: "trusted-pass" } } as Task;
    const reconciled = reconcileTaskFromStoredEvidence(task, changed, written, manifest, NO_CONTRACT_TASK_OBSERVATION, { kind: "clean" });
    expect(reconciled.proof?.obligations.map(({ kind }) => kind)).not.toContain("red-then-green");
  });

  it("keeps a frozen red-then-green obligation even when handed a manifest with no classification, so I6 is never silently dropped", () => {
    const { task } = failedOnNewTests();
    const reconciled = reconcileTaskFromStoredEvidence(task, changed, written, preFeatureManifest(), NO_CONTRACT_TASK_OBSERVATION, { kind: "clean" });
    expect(reconciled.proof?.obligations.map(({ kind }) => kind)).toContain("red-then-green");
    expect(reconciled.proof?.state).toBe("satisfied");
  });
});

// --- The brief (AD-7) ---

const TEMPLATE = readFileSync(join(LOOM_PACKAGE_ROOT, IMPLEMENTATION_BRIEF_TEMPLATE), "utf8");
const RULES: ReadonlyMap<RuleDocument, string> = new Map(RULE_DOCUMENTS.map((name) =>
  [name, readFileSync(join(LOOM_PACKAGE_ROOT, "rules", name), "utf8")] as const));

function briefInput(graph: TaskGraph, task: Task, overrides: Partial<ImplementationBriefInput> = {}): ImplementationBriefInput {
  const derivation = deriveTaskImplementationDispatch(task, graph);
  if (derivation.kind !== "dispatch") throw new Error(`fixture Task must be owed a dispatch, got ${derivation.kind}`);
  return {
    template: TEMPLATE,
    task,
    dispatch: derivation.dispatch,
    planFile: "plan.md",
    spec: { kind: "unavailable", reason: { kind: "no-spec-file" } },
    rules: RULES,
    roster: graph.tasks,
    ownership: briefOwnership(graph.owner_obligations, [], task.file_list ?? []),
    contracts: [],
    verificationManifest: graph.verification_manifest,
    repositoryRoot: ROOT,
    // The start commit holds the Task's proof baseline, so every own file the baseline records present restores from it,
    // and no file is seen to hold a predecessor's work.
    i6Repair: restoreSourceFor(task, graph, { startCommit: () => proofBaselineSource(task), nextAttempt: () => baselineOf({}) }),
    commands: loomCommandsAt("/loom"),
    operatorNotes: [], advisories: NO_TASK_ADVISORIES, reopenedFindings: [],
    frozenSignatures: unobservedSkeletons(graph),
    ...overrides,
  };
}

function renderedPrompt(input: ImplementationBriefInput): string {
  const rendered = renderImplementationBrief(input);
  if (!rendered.ok) throw new Error(rendered.error.message);
  return rendered.value.prompt;
}

/** The brief's I6 section, or "" when the brief carries none. */
const i6Section = (prompt: string): string => prompt.split("**I6 red-then-green")[1] ?? "";

/** The repair of a retry whose previous attempt wrote its implementation before its red. */
const afterLateRed = (source: RestoreSourceRead): I6Repair =>
  ({ kind: "after-i6-failure", failures: ["proof:red-then-green-unproven:red-after-first-implementation-write"], source });

/** A retry-owed Task whose previous attempt settled with `events`. */
function retryAfter(graph: TaskGraph, events: readonly RawEvent[], newTestsWritten = true): Readonly<{ graph: TaskGraph; task: Task }> {
  const settled = settle(graph, "T1", harnessLedgers(events).claude, { newTestsWritten });
  if (settled.application.kind !== "applied") throw new Error("fixture settlement must apply");
  expect(settled.application.transition.kind).toBe("retry-required");
  const state = settled.application.state;
  const task: Task = { ...taskOf(state, "T1"), implementation_retry_protocol: 2, implementation_retry_history_start: 0 } as Task;
  return { graph: state, task };
}

describe("the implementation brief states I6 up front and names the repair on retry", () => {
  it("AS-005: an owing Task's brief lists its test and implementation files, the order, and that only reported ledger runs count", () => {
    const graph = i6Graph([LEDGER_TEST, LEDGER_FIXTURES, LEDGER_IMPL]);
    const task = taskOf(graph, "T1");
    const prompt = renderedPrompt(briefInput(graph, task));
    const section = i6Section(prompt);
    expect(section).not.toBe("");
    expect(section).toContain(`Test files:\n- ${LEDGER_TEST}`);
    expect(section).toContain(`Implementation files:\n- ${LEDGER_FIXTURES}\n- ${LEDGER_IMPL}`);
    expect(section).toMatch(/1\. \*\*Red\.\*\*[\s\S]*2\. \*\*First implementation write\.\*\*[\s\S]*3\. \*\*Green\.\*\*/);
    expect(section).toMatch(/exit code and a parsed structured report/);
    expect(section).not.toContain("I6 repair for this retry");
    expect(authorizeImplementationSpawn(task, prompt, undefined)).toMatchObject({ ok: true, kind: "initial" });
  });

  it("AS-018: the brief classifies the file_list by the frozen operator pattern, not the engine default", () => {
    const spec = "tests/ledger.spec.ts";
    const notATest = "tests/ledger.test.ts";
    const graph = populate([authoredTask("T1", ["src/ledger.ts", spec, notATest])], operatorPatternManifest([".spec.ts"]));
    const section = i6Section(renderedPrompt(briefInput(graph, taskOf(graph, "T1"))));
    expect(section).toContain(`Test files:\n- ${spec}`);
    expect(section).toContain(`Implementation files:\n- src/ledger.ts\n- ${notATest}`);
  });

  it("AS-012: a claimant's brief carries no I6 section", () => {
    const graph = populate([
      authoredTask("T1", [LEDGER_TEST, LEDGER_IMPL]),
      authoredTask("T2", [REPLAY_TEST, "engine/src/core/replay.ts"], "claimant"),
    ], i6RunnerManifest());
    expect(renderedPrompt(briefInput(graph, taskOf(graph, "T2")))).not.toContain("I6 red-then-green");
  });

  it("AS-013: an owing Task with no test file, on a graph populated before population refused one, is told so before it starts", () => {
    const graph = i6Graph();
    const task = { ...taskOf(graph, "T1"), file_list: [LEDGER_IMPL, LEDGER_TYPES] };
    const section = i6Section(renderedPrompt(briefInput(graph, task)));
    expect(section).toContain("Test files:\nNone — your file list matches no test file");
    expect(section).toMatch(/no-test-files/);
  });

  it("refuses an owing Task's brief when the TaskGraph's frozen test-file classification is not supplied", () => {
    const graph = i6Graph();
    const rendered = renderImplementationBrief(briefInput(graph, taskOf(graph, "T1"), { verificationManifest: undefined }));
    expect(rendered).toMatchObject({ ok: false, error: { kind: "test-file-classification-unavailable" } });
  });

  it("step 2 exempts the baseline git restore from the first implementation write, as the minting rule does", () => {
    const graph = i6Graph();
    const section = i6Section(renderedPrompt(briefInput(graph, taskOf(graph, "T1"))));
    const step2 = section.split("\n").find((line) => line.startsWith("2. **First implementation write.**")) ?? "";
    expect(step2).toMatch(/by a file tool or a shell command/);
    expect(step2).toMatch(/`git restore`[^.]*mints no FileWrite and is exempt/);
    // The exemption is the minting rule's, not a promise: a restore line mints no write.
    expect(extractShellWriteTargets(`git restore --source ${"d".repeat(40)} -- ${LEDGER_IMPL}`)).toEqual([]);
  });

  it("AS-006: a retry after an I6 failure tells the agent to restore its implementation files, observe red, then implement", () => {
    const { graph, task } = retryAfter(withArtifactBaseline(i6Graph([LEDGER_TEST, LEDGER_TYPES, LEDGER_IMPL]), [LEDGER_TEST]),
      [write(LEDGER_TEST), write(LEDGER_IMPL), red(), green()]);
    const prompt = renderedPrompt(briefInput(graph, task));
    expect(prompt).toContain("proof:red-then-green-unproven:red-after-first-implementation-write");
    const command = baselineRestoreCommand(restoreFrom("d".repeat(40), [LEDGER_TYPES, LEDGER_IMPL]), ROOT);
    expect(prompt).toContain(command);
    expect(prompt).toMatch(/mints no FileWrite/);
    expect(prompt).toMatch(/observe red[\s\S]*then implement/i);
    // The restore is the named exception to the template's never-`git restore` constraint.
    expect(prompt).toMatch(/one exception to the Constraints' never-`git restore` rule/);
    expect(authorizeImplementationSpawn(task, prompt, undefined)).toMatchObject({ ok: true, kind: "retry" });
    // #118: the command the brief renders must pass the agent's own state-file guard.
    expect(guardDecision(command)).toBe("allow");
  });

  it("#118: the restore command passes the state-file guard for any repository root, and the old substitution form is judged as a variable", () => {
    for (const root of [ROOT, "/home/dev/my repo", "/srv/project's work"]) {
      for (const steps of [
        restoreFrom("d".repeat(40), [LEDGER_TYPES, LEDGER_IMPL]),
        restoreFrom("d".repeat(40), [LEDGER_IMPL], [LEDGER_TYPES]),
        deleteOnly([LEDGER_TYPES, LEDGER_IMPL]),
      ]) {
        expect(guardDecision(baselineRestoreCommand(steps, root))).toBe("allow");
        expect(extractShellWriteTargets(baselineRestoreCommand(steps, root))).toEqual([]);
      }
    }
    // The pilot's form moves to an opaque `$(…)`, which names nothing guarded, as
    // `"$X"` names nothing (ADR-0148). On a line that names guarded state, the
    // restore's writers run where the guard cannot place them, and it blocks.
    const restore = baselineRestoreCommand(restoreFrom("d".repeat(40), [LEDGER_TYPES, LEDGER_IMPL]), ROOT);
    const tail = restore.slice(restore.indexOf(" && "));
    const pilot = `(cd "$(git rev-parse --show-toplevel)"${tail}`;
    expect(guardDecision(pilot)).toBe(guardDecision(`(cd "$X"${tail}`));
    expect(guardDecision(`${pilot}; cat .claude/state/f`)).toBe("block");
    // Without a writer the move writes nothing: a subshell's `cd` is admitted like a group's (ADR-0120).
    const probe = `cd "$(git rev-parse --show-toplevel)" && git rev-parse --verify --quiet ${"d".repeat(40)}^0`;
    expect(guardDecision(`(${probe})`)).toBe("allow");
    expect(guardDecision(`{ ${probe}; }`)).toBe("allow");
  });

  describe("the retry's restore command, run by real bash against a real repository", () => {
    const FILES = ["src/ledger.ts", "src/ledger types.ts"] as const;

    /** A repository whose baseline commit holds `src/ledger.ts`, after an
     *  attempt that changed it and created `src/ledger types.ts` (a space in
     *  its name). Returns the baseline commit. */
    function attemptedRepository(repository: string): string {
      const git = (...args: string[]): string => execFileSync("git", args, { cwd: repository, encoding: "utf8" }).trim();
      git("init", "-q");
      git("config", "user.name", "Loom Test");
      git("config", "user.email", "loom@example.test");
      mkdirSync(join(repository, "src"));
      writeFileSync(join(repository, FILES[0]), "baseline\n");
      git("add", FILES[0]);
      git("commit", "-qm", "baseline");
      writeFileSync(join(repository, FILES[0]), "attempt\n");
      writeFileSync(join(repository, FILES[1]), "created\n");
      return git("rev-parse", "HEAD");
    }

    const bash = (command: string, cwd: string): number => {
      try {
        execFileSync("bash", ["-c", command], { cwd, stdio: "ignore" });
        return 0;
      } catch (error) {
        return (error as { status?: number }).status ?? -1;
      }
    };

    function inRepository(body: (repository: ResolvedBaseDirectory) => void): void {
      const repository = canonicalTempDir("loom-i6-restore-");
      try {
        body(repository);
      } finally {
        rmSync(repository, { recursive: true, force: true });
      }
    }

    /** The steps that restore `FILES[0]` from `revision` and delete the created `FILES[1]`. */
    const repairOf = (revision: string): RestoreSteps => restoreFrom(revision, [FILES[0]], [FILES[1]]);

    it("returns changed files to the baseline, deletes created ones, and mints no FileWrite", () => inRepository((repository) => {
      const command = baselineRestoreCommand(repairOf(attemptedRepository(repository)), repository);
      expect(bash(command, repository)).toBe(0);
      expect(readFileSync(join(repository, FILES[0]), "utf8")).toBe("baseline\n");
      expect(() => readFileSync(join(repository, FILES[1]))).toThrow(/ENOENT/);
      expect(extractShellWriteTargets(command)).toEqual([]);
    }));

    it("restores the root-relative paths when the agent's cwd is a subdirectory", () => inRepository((repository) => {
      const command = baselineRestoreCommand(repairOf(attemptedRepository(repository)), repository);
      expect(bash(command, join(repository, "src"))).toBe(0);
      expect(readFileSync(join(repository, FILES[0]), "utf8")).toBe("baseline\n");
      expect(() => readFileSync(join(repository, FILES[1]))).toThrow(/ENOENT/);
    }));

    it("deletes without naming a commit when nothing is restored", () => inRepository((repository) => {
      attemptedRepository(repository);
      const command = baselineRestoreCommand(deleteOnly([FILES[1]]), repository);
      expect(command).not.toContain("git");
      expect(bash(command, repository)).toBe(0);
      expect(() => readFileSync(join(repository, FILES[1]))).toThrow(/ENOENT/);
      expect(readFileSync(join(repository, FILES[0]), "utf8")).toBe("attempt\n");
    }));

    it("fails and changes nothing when the source is not a commit", () => inRepository((repository) => {
      attemptedRepository(repository);
      for (const source of ["e".repeat(40), "HEAD~5"]) {
        expect(bash(baselineRestoreCommand(repairOf(source), repository), repository)).not.toBe(0);
        expect(readFileSync(join(repository, FILES[0]), "utf8")).toBe("attempt\n");
        expect(readFileSync(join(repository, FILES[1]), "utf8")).toBe("created\n");
      }
    }));

    it("fails and changes nothing when the root it names is no repository", () => inRepository((directory) => {
      writeFileSync(join(directory, "ledger.ts"), "attempt\n");
      writeFileSync(join(directory, "created.ts"), "created\n");
      expect(bash(baselineRestoreCommand(restoreFrom("HEAD", ["ledger.ts"], ["created.ts"]), directory), directory)).not.toBe(0);
      expect(readFileSync(join(directory, "ledger.ts"), "utf8")).toBe("attempt\n");
      expect(readFileSync(join(directory, "created.ts"), "utf8")).toBe("created\n");
    }));

    it("leaves an earlier Wave's uncommitted file alone, end to end through the shell's read (the T53 incident)", () => inRepository((repository) => {
      // The start commit holds only `src/ledger.ts`. An earlier Wave wrote `src/audit.ts` and never committed it, so
      // the Task's proof baseline records it present, at bytes its start commit does not hold.
      const start = attemptedRepository(repository);
      const EARLIER = "src/audit.ts";
      writeFileSync(join(repository, EARLIER), "earlier wave\n");
      const digest = (text: string) => ({ kind: "sha256" as const, digest: createHash("sha256").update(text).digest("hex") });
      const task = {
        ...taskOf(i6Graph([LEDGER_TEST, ...FILES, EARLIER]), "T1"),
        start_sha: start,
        artifact_baseline: [
          { artifact: FILES[0], snapshot: digest("baseline\n") },
          { artifact: FILES[1], snapshot: { kind: "missing" as const } },
          { artifact: EARLIER, snapshot: digest("earlier wave\n") },
          { artifact: LEDGER_TEST, snapshot: { kind: "missing" as const } },
        ],
      } as Task;
      const source = readRestoreSource(repository, task);
      expect(source).toMatchObject({ kind: "read", revision: start });
      const plan = restorePlan({
        taskId: "T1", startSha: start, implementationFiles: [...FILES, EARLIER], roster: [task],
        proofBaseline: proofBaselineOf(task), source,
      });
      expect(plan).toMatchObject({
        fromCommit: { revision: start, files: [FILES[0]] },
        deleted: [FILES[1]],
        kept: [{ path: EARLIER, reason: { kind: "absent-at-source" } }],
      });
      expect(bash(baselineRestoreCommand(repairOf(start), repository), repository)).toBe(0);
      expect(readFileSync(join(repository, FILES[0]), "utf8")).toBe("baseline\n");
      expect(() => readFileSync(join(repository, FILES[1]))).toThrow(/ENOENT/);
      expect(readFileSync(join(repository, EARLIER), "utf8")).toBe("earlier wave\n");
      // The brief built from that read never names the kept file in its command, and tells the agent to show red by a test.
      const remedy = redThenGreenRemedy(task, classifiedFiles([LEDGER_TEST, ...FILES, EARLIER], { created: [FILES[1]] }), { repositoryRoot: repository, roster: [task], i6Repair: afterLateRed(source) }).join("\n");
      expect(remedy).toContain(baselineRestoreCommand(repairOf(start), repository));
      expect(remedy).toContain(`\`${EARLIER}\` (your proof baseline records it, but \`${start}\` does not hold it)`);
      expect(remedy).toContain("add a test that fails against its current bytes");
    }));

    it("the shell reads HEAD's commit for a Task with no start commit, and an unreadable revision as unread", () => inRepository((repository) => {
      const head = attemptedRepository(repository);
      expect(readRestoreSource(repository, { file_list: [...FILES] })).toMatchObject({ kind: "read", revision: head });
      expect(readRestoreSource(repository, { start_sha: "e".repeat(40), file_list: [...FILES] })).toMatchObject({ kind: "unread" });
    }));

    it("the shell reads a repository with no commit, for a Task with no start commit, as unread: HEAD names no commit", () => inRepository((repository) => {
      execFileSync("git", ["init", "-q"], { cwd: repository });
      writeFileSync(join(repository, "ledger.ts"), "uncommitted\n");
      expect(readRestoreSource(repository, { file_list: ["ledger.ts"] })).toMatchObject({ kind: "unread" });
    }));

    it("the shell's read records a file-list path the commit lacks as missing there (the T53 incident's file)", () => inRepository((repository) => {
      const start = attemptedRepository(repository);
      const EARLIER = "src/audit.ts";
      writeFileSync(join(repository, EARLIER), "earlier wave\n");
      const source = readRestoreSource(repository, { start_sha: start, file_list: [FILES[0], EARLIER] });
      if (source.kind !== "read") throw new Error(`expected a read, got ${source.reason}`);
      expect(source.revision).toBe(start);
      expect(source.files).toContainEqual({ artifact: EARLIER, snapshot: { kind: "missing" } });
      expect(source.files.find(({ artifact }) => artifact === FILES[0])?.snapshot.kind).toBe("sha256");
    }));
  });

  it("FR-007a: the Red step of a Task that creates implementation files names them and says a failure to load them is red", () => {
    const graph = withArtifactBaseline(i6Graph([LEDGER_TEST, LEDGER_TYPES, LEDGER_IMPL]), [LEDGER_TEST, LEDGER_IMPL]);
    const section = i6Section(renderedPrompt(briefInput(graph, taskOf(graph, "T1"))));
    const red = section.split("\n").find((line) => line.startsWith("1. **Red.**")) ?? "";
    expect(red).toBe(
      "1. **Red.** A trusted test run in which at least one testcase in one of your test files fails. " +
        `Your Task creates \`${LEDGER_IMPL}\`: before you write it, your tests failing to load it (a collection or import error in one of your test files) IS red.`,
    );
  });

  it("FR-007: the Red step of a Task that creates no implementation file keeps the collection-error exclusion", () => {
    for (const graph of [i6Graph(), withArtifactBaseline(i6Graph(), [LEDGER_TEST])]) {
      const section = i6Section(renderedPrompt(briefInput(graph, taskOf(graph, "T1"))));
      expect(section).toContain("A collection or import error with no failing testcase is not red.");
      expect(section).not.toContain("Your Task creates");
    }
  });

  it("FR-007a: the retry remedy's red step names the created files the restore deleted", () => {
    const created = [LEDGER_TYPES, LEDGER_IMPL];
    const failed = retryAfter(withArtifactBaseline(i6Graph([LEDGER_TEST, LEDGER_TYPES, LEDGER_IMPL]), [LEDGER_TEST, ...created]),
      [write(LEDGER_TEST), write(LEDGER_IMPL), red(), green()]);
    const prompt = renderedPrompt(briefInput(failed.graph, failed.task));
    const remedy = prompt.split("**I6 repair for this retry.**")[1] ?? "";
    const step2 = remedy.split("\n").find((line) => line.startsWith("2. Run your tests and observe red")) ?? "";
    expect(step2).toBe(
      "2. Run your tests and observe red: at least one testcase in one of your test files fails. " +
        `Your Task creates \`${LEDGER_TYPES}\`, \`${LEDGER_IMPL}\`: before you write them, your tests failing to load them (a collection or import error in one of your test files) IS red.`,
    );
  });

  it("a retry in a worktree of its own restores there, never in the main tree (ADR-0167)", () => {
    const { graph, task } = retryAfter(withArtifactBaseline(i6Graph([LEDGER_TEST, LEDGER_IMPL]), [LEDGER_TEST]),
      [write(LEDGER_TEST), write(LEDGER_IMPL), red(), green()]);
    const prompt = renderedPrompt(briefInput(graph, task, {
      verificationManifest: frozenDocument({ attemptWorktrees: { use: "on", ignoredFiles: [] } }),
    }));
    expect(prompt).toMatch(/`\(cd '?\.'? && /);
    expect(prompt).not.toContain(`cd ${ROOT}`);
    expect(prompt).not.toContain(`cd '${ROOT}'`);
  });

  it("a retry of a Task with no recorded start commit restores from the commit HEAD named, and says so", () => {
    const { graph, task } = retryAfter(withArtifactBaseline(i6Graph([LEDGER_TEST, LEDGER_IMPL]), [LEDGER_TEST]),
      [write(LEDGER_TEST), write(LEDGER_IMPL), red(), green()]);
    const { start_sha: _start, ...unrecorded } = task;
    const head = "c".repeat(40);
    const prompt = renderedPrompt(briefInput(graph, unrecorded as Task, { i6Repair: afterLateRed(proofBaselineSource(task, head)) }));
    expect(prompt).toContain(baselineRestoreCommand(restoreFrom(head, [LEDGER_IMPL]), ROOT));
    expect(prompt).toContain(`No start commit was recorded for this Task, so \`${head}\`, the commit \`HEAD\` named when this brief was rendered, stands in.`);
    expect(prompt).not.toContain("<the Task's start commit>");
  });

  it("a retry whose start commit could not be read restores nothing from a commit and leaves its files alone", () => {
    const { graph, task } = retryAfter(withArtifactBaseline(i6Graph([LEDGER_TEST, LEDGER_IMPL]), [LEDGER_TEST]),
      [write(LEDGER_TEST), write(LEDGER_IMPL), red(), green()]);
    const prompt = renderedPrompt(briefInput(graph, task, { i6Repair: afterLateRed({ kind: "unread", reason: "fatal: bad object" }) }));
    expect(prompt).not.toContain("git restore --source");
    expect(prompt).toContain("1. None of your implementation files can be returned to your proof baseline by a restore or a delete");
    expect(prompt).toContain(`\`${LEDGER_IMPL}\` (the start commit could not be read (fatal: bad object))`);
  });

  /** The brief's repair when the next attempt starts on `found`, and which reads the choice made. */
  function repairOf(graph: TaskGraph, task: Task, found: SnapshotsByPath) {
    const reads: string[] = [];
    const repair = restoreSourceFor(task, graph, {
      startCommit: () => { reads.push("start"); return proofBaselineSource(task); },
      nextAttempt: () => { reads.push("next"); return baselineOf(found); },
    });
    return { repair, reads };
  }
  const AT_START = { kind: "sha256", digest: "e".repeat(64) } as const;
  const WORK = { kind: "sha256", digest: "1".repeat(64) } as const;
  const baselined = (): TaskGraph => withArtifactBaseline(i6Graph([LEDGER_TEST, LEDGER_IMPL]), [LEDGER_TEST]);
  /** A retry after an attempt that showed I6 and failed only for its missing new tests. */
  const otherFailure = () => retryAfter(baselined(), [write(LEDGER_TEST), red(), write(LEDGER_IMPL), green()], false);
  const NOTHING_READ = { repair: NO_I6_REPAIR, reads: [] };

  it("a retry that inherits I6 failures repairs after them; a Task with no earlier attempt reads nothing", () => {
    const first = baselined();
    expect(repairOf(first, taskOf(first, "T1"), { [LEDGER_IMPL]: WORK })).toEqual(NOTHING_READ);
    const { graph, task } = retryAfter(baselined(), [write(LEDGER_TEST), write(LEDGER_IMPL), red(), green()]);
    expect(repairOf(graph, task, { [LEDGER_IMPL]: WORK })).toEqual({ repair: afterLateRed(proofBaselineSource(task)), reads: ["start"] });
  });

  it("loom#251: a retry after another failure finds its predecessor's work, and only when the files hold some", () => {
    const { graph, task } = otherFailure();
    expect(repairOf(graph, task, { [LEDGER_TEST]: WORK, [LEDGER_IMPL]: WORK })).toEqual({
      repair: { kind: "predecessor-work", files: [LEDGER_IMPL], source: proofBaselineSource(task) },
      reads: ["next", "start"],
    });
    expect(repairOf(graph, task, { [LEDGER_TEST]: WORK, [LEDGER_IMPL]: AT_START })).toEqual({ repair: NO_I6_REPAIR, reads: ["next"] });
    // Another Task's work in a shared file is not the predecessor's; the Wave's distill pass owns no work.
    const listing = (agent: string): TaskGraph => ({ ...graph, tasks: [...graph.tasks, { ...task, id: "T9", agent } as Task] });
    expect(repairOf(listing("code-implementer-agent"), task, { [LEDGER_IMPL]: WORK }).repair).toBe(NO_I6_REPAIR);
    expect(repairOf(listing("distill-agent"), task, { [LEDGER_IMPL]: WORK }).repair).toMatchObject({ kind: "predecessor-work" });
  });

  it("never rewinds a Task that was implemented once, nor reads for one that owes no I6", () => {
    const { graph, task } = otherFailure();
    const { claude: shown } = harnessLedgers([write(LEDGER_TEST), red(), write(LEDGER_IMPL), green()]);
    const historyOf = (ledger: LedgerObservation, options: SettleOptions = {}) => {
      const { application } = settle(i6Graph(), "T1", ledger, options);
      if (application.kind !== "applied") throw new Error("fixture settlement must apply");
      return taskOf(application.state, "T1").implementation_attempt_history ?? [];
    };
    const implemented = historyOf(shown);
    // Implemented and returned, then perhaps failed or blocked: a later shortfall does not turn proven work into leftovers.
    for (const [later, transitions] of [
      [[], ["implemented"]],
      [historyOf(shown, { newTestsWritten: false, reservationId: "t9-T1-later" }), ["implemented", "retry-required"]],
      [historyOf({ kind: "unreadable", reason: "ledger file is corrupt" }, { reservationId: "t9-T1-later" }), ["implemented", "infrastructure-blocked"]],
    ] as const) {
      const returned = { ...task, implementation_attempt_history: [...implemented, ...later] } as Task;
      expect(returned.implementation_attempt_history?.map(({ transition }) => transition)).toEqual(transitions);
      expect(repairOf(graph, returned, { [LEDGER_IMPL]: WORK })).toEqual(NOTHING_READ);
    }
    const claimant = populate([authoredTask("T1", [LEDGER_TEST, LEDGER_IMPL], "claimant")], i6RunnerManifest());
    const blocked = { ...taskOf(claimant, "T1"), artifact_baseline: task.artifact_baseline, implementation_attempt_history: task.implementation_attempt_history,
      implementation_retry_protocol: 2, implementation_retry_history_start: 0 } as Task;
    expect(repairOf(claimant,blocked, { [LEDGER_IMPL]: WORK })).toEqual(NOTHING_READ);
  });

  it("the brief of such a retry is told of the work instead of an I6 failure, and is admitted", () => {
    const { graph, task } = otherFailure();
    expect(renderedPrompt(briefInput(graph, task))).not.toMatch(/I6 repair for this retry|Work an earlier attempt left/);
    const prompt = renderedPrompt(briefInput(graph, task, { i6Repair: { kind: "predecessor-work", files: [LEDGER_IMPL], source: proofBaselineSource(task) } }));
    expect(prompt).toContain("**Work an earlier attempt left (ADR-0210).**");
    expect(prompt).not.toContain("I6 repair for this retry");
    expect(authorizeImplementationSpawn(task, prompt, undefined)).toMatchObject({ ok: true, kind: "retry" });
  });
});

// --- The SubagentStop handler path (update-task-status → settlement) ---

describe("update-task-status hands settlement the agent's own epoch ledger (claudeEpochLedger)", () => {
  const roots: string[] = [];
  const pointers: string[] = [];
  const initialProject = process.env.CLAUDE_PROJECT_DIR;
  const initialState = process.env.LOOM_STATE_PATH;
  const TEST_FILE = "src/artifact.test.ts";
  const IMPL_FILE = "src/artifact.ts";

  afterEach(() => {
    vi.restoreAllMocks();
    if (initialProject === undefined) delete process.env.CLAUDE_PROJECT_DIR;
    else process.env.CLAUDE_PROJECT_DIR = initialProject;
    if (initialState === undefined) delete process.env.LOOM_STATE_PATH;
    else process.env.LOOM_STATE_PATH = initialState;
    for (const pointer of pointers.splice(0)) rmSync(pointer, { force: true });
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  const git = (cwd: string, ...args: string[]): string => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

  /** One owing Task registered against a real repository, its bytes then
   *  changed. `implementation` says whether the baseline commit already holds
   *  the implementation file or the Task creates it. */
  async function armedOwingTask(label: string, implementation: "existing" | "created" = "existing") {
    const repository = canonicalTempDir("loom-i6-handler-");
    roots.push(repository);
    git(repository, "init", "-q");
    git(repository, "config", "user.name", "Loom Test");
    git(repository, "config", "user.email", "loom@example.test");
    mkdirSync(join(repository, "src"));
    writeFileSync(join(repository, ".gitignore"), ".claude/\n");
    if (implementation === "existing") writeFileSync(join(repository, IMPL_FILE), "export const value = 1;\n");
    git(repository, "add", ".gitignore", ...(implementation === "existing" ? [IMPL_FILE] : []));
    git(repository, "commit", "-qm", "baseline");
    const statePath = join(repository, ".claude", "state", "active_task_graph.json");
    mkdirSync(join(repository, ".claude", "state"), { recursive: true });
    process.env.CLAUDE_PROJECT_DIR = repository;
    delete process.env.LOOM_STATE_PATH;

    const graph: TaskGraph = { ...populate([authoredTask("T1", [TEST_FILE, IMPL_FILE])], i6RunnerManifest()), current_phase: "execute" };
    expect(taskOf(graph, "T1").proof?.obligations.map(({ kind }) => kind)).toContain("red-then-green");
    writeFileSync(statePath, JSON.stringify(graph));
    const registered = await registerTaskExecutionBatch([{
      kind: "implementation", prompt: "Task ID: T1", description: "implement T1",
    }], "parallel", noAgentsNow(), repository);
    if (registered.kind !== "registered") throw new Error(registered.message);
    const authority = registered.authorities[0]!;

    const sessionId = `claude-i6-${label}-${process.pid}-${Date.now()}`;
    mkdirSync(SUBAGENT_DIR, { recursive: true });
    const pointer = join(SUBAGENT_DIR, `${sessionId}.task_graph`);
    writeFileSync(pointer, statePath);
    pointers.push(pointer);

    writeFileSync(join(repository, TEST_FILE), "it('works', () => {});\n");
    writeFileSync(join(repository, IMPL_FILE), "export const value = 2;\n");
    const transcript = join(repository, ".claude", "transcript.jsonl");
    writeFileSync(transcript, [TEST_FILE, IMPL_FILE].map((file_path, index) => JSON.stringify({
      type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: `tool-${index}`, name: "Write", input: { file_path } }] },
    })).join("\n") + "\n");
    const observation: ImplementationAuthorityObservation = {
      kind: "authority-observed",
      sidecar: {
        schemaVersion: 1, kind: "claude-implementation-attempt-sidecar",
        sessionId: sessionId as never, agentId: "agent-7" as never,
        canonicalTaskGraphPath: recordedTaskGraphPath(statePath), authority,
      },
    };
    const stop = (snapshot: EvidenceSnapshot) => {
      vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      return runUpdateTaskStatus(JSON.stringify({
        session_id: sessionId, agent_id: "agent-7", agent_type: "code-implementer-agent", agent_transcript_path: transcript,
      }), [], snapshot, observation);
    };
    const persistedTask = (): Task => taskOf(JSON.parse(readFileSync(statePath, "utf8")) as TaskGraph, "T1");
    return { stop, persistedTask };
  }

  const reportedRun = (results: readonly TestFileResult[]): RawEvent => run(results, { command: "npx vitest run" });
  /** The test file fails to load before the implementation write, then passes after it. Only the baseline differs between AS-042 and AS-009. */
  const collectionRedEpoch = [write(TEST_FILE), jsonCollectionErrorRun(TEST_FILE, "npx vitest run"), write(IMPL_FILE), reportedRun([passing(TEST_FILE)])];

  it("judges I6 from the agent's own snapshot epoch, crediting no foreign epoch's facts", async () => {
    const { stop, persistedTask } = await armedOwingTask("own-epoch");
    const events = [write(TEST_FILE), reportedRun([failing(TEST_FILE)]), write(IMPL_FILE), reportedRun([passing(TEST_FILE)])];
    await stop({ kind: "snapshot", events: records(events, CLAUDE_EPOCH, [write(IMPL_FILE)]) });
    expect(i6ResultOfTask(persistedTask())).toMatchObject({
      state: "satisfied",
      evidence: { kind: "red-then-green", red: { index: 1 }, implementationWrite: IMPL_FILE, green: { index: 3 } },
    });
  }, 30_000);

  it("AS-042: a test that cannot load the module the Task creates is red, judged against the registered artifact baseline", async () => {
    const { stop, persistedTask } = await armedOwingTask("created-module", "created");
    expect(persistedTask().artifact_baseline).toContainEqual({ artifact: IMPL_FILE, snapshot: { kind: "missing" } });
    await stop({ kind: "snapshot", events: records(collectionRedEpoch, CLAUDE_EPOCH) });
    expect(i6ResultOfTask(persistedTask())).toMatchObject({
      state: "satisfied",
      evidence: { kind: "red-then-green", red: { index: 1 }, implementationWrite: IMPL_FILE, green: { index: 3 } },
    });
  }, 30_000);

  it("AS-009: the same collection error is not red when the implementation file existed at the baseline", async () => {
    const { stop, persistedTask } = await armedOwingTask("existing-module");
    expect(persistedTask().artifact_baseline).toContainEqual({ artifact: IMPL_FILE, snapshot: expect.objectContaining({ kind: "sha256" }) });
    await stop({ kind: "snapshot", events: records(collectionRedEpoch, CLAUDE_EPOCH) });
    expect(i6ResultOfTask(persistedTask())).toMatchObject({
      state: "failed",
      failure: { kind: "red-then-green-unproven", gap: { kind: "red-missing", untrustedOnly: false } },
    });
  }, 30_000);

  it("settles as infrastructure-blocked when the dispatcher's snapshot of that epoch failed", async () => {
    const { stop, persistedTask } = await armedOwingTask("snapshot-failed");
    await stop({ kind: "snapshot-failed" });
    const task = persistedTask();
    expect(task.implementation_attempt_history?.at(-1)).toMatchObject({ transition: "infrastructure-blocked" });
    expectInfrastructureBlocked(task);
  }, 30_000);
});

describe("I6 settlement in an engine-run graph (loom#198)", () => {
  const manifest = mutationManifest();
  /** T1 as an attempt spawns it: its attempt baseline records LEDGER_IMPL not yet created (ADR-0127). */
  const engineGraph = (): TaskGraph => {
    const graph = populate([authoredTask("T1", [LEDGER_TEST, LEDGER_IMPL])], manifest, "frozen");
    const attempt_artifact_baseline = [{ artifact: LEDGER_IMPL, snapshot: { kind: "missing" as const } }];
    return withTask(graph, { ...taskOf(graph, "T1"), attempt_artifact_baseline });
  };
  /** An engine run, over the code before T1's implementation unless `scope` says otherwise. */
  const engineRun = (event: RawEvent, scope: RunScope = preImplementationScope([LEDGER_IMPL])): RawEvent =>
    ({ ...event, origin: engineRunOriginWire(ROOT, manifest.manifestDigest, scope) });

  it("population froze the mode the settlement reads", () => {
    expect(engineGraph().test_evidence).toEqual({ kind: "engine-run", manifestDigest: manifest.manifestDigest, adoptedBy: "population" });
  });

  it("an agent's own red and green settle as red-missing on untrusted runs alone, on both harnesses", () => {
    expectGapOnBoth(engineGraph(), [write(LEDGER_TEST), red(), write(LEDGER_IMPL), green()], { kind: "red-missing", untrustedOnly: true });
  });

  it("engine runs bound to the graph's root and manifest satisfy I6 on both harnesses", () => {
    expectShownOnBoth(engineGraph(), [write(LEDGER_TEST), engineRun(red()), write(LEDGER_IMPL), engineRun(green())],
      { red: 1, implementationWrite: LEDGER_IMPL, green: 3 });
  });

  /** A Run Scope showing LEDGER_IMPL written: bytes the attempt baseline (not yet created) does not hold. */
  const implemented = parseRunScope({ kind: "steady", artifacts: [{ artifact: LEDGER_IMPL, snapshot: { kind: "sha256", digest: "e".repeat(64) } }] });

  it("an engine red over an implementation file put there first ran after the first implementation write, on both harnesses (ADR-0127, loom#397)", () => {
    expectGapOnBoth(engineGraph(), [write(LEDGER_TEST), engineRun(red(), implemented), write(LEDGER_IMPL), engineRun(green())],
      { kind: "red-after-first-implementation-write" });
  });

  it("an engine red whose bytes were not observed is no red and witnesses no write: red-missing on untrusted runs (ADR-0127)", () => {
    expectGapOnBoth(engineGraph(), [write(LEDGER_TEST), engineRun(red(), unobserved("the attempt scope could not be captured")), write(LEDGER_IMPL), engineRun(green())],
      { kind: "red-missing", untrustedOnly: true });
  });

  it("an engine run bound to another manifest is not admitted", () => {
    const foreign = (event: RawEvent): RawEvent => ({ ...event, origin: { kind: "engine-run", repositoryRoot: ROOT, manifestDigest: "0".repeat(64) } });
    expectGapOnBoth(engineGraph(), [write(LEDGER_TEST), foreign(red()), write(LEDGER_IMPL), foreign(green())], { kind: "red-missing", untrustedOnly: true });
  });

  describe("loom#397: a write the ledger never saw is witnessed by the bytes the next engine run observed", () => {
    it("a red, then an implementation made by a script or sed -i, then a green over the new bytes satisfy I6 on both harnesses", () => {
      expectShownOnBoth(engineGraph(), [write(LEDGER_TEST), engineRun(red()), engineRun(green(), implemented)],
        { red: 1, implementationWrite: LEDGER_IMPL, green: 2 });
    });

    it("the earlier of a ledger write and an observed change is the first implementation write", () => {
      expectShownOnBoth(engineGraph(), [write(LEDGER_TEST), engineRun(red()), engineRun(red(), implemented), write(LEDGER_IMPL), engineRun(green(), implemented)],
        { red: 1, implementationWrite: LEDGER_IMPL, green: 4 });
    });

    it("a run over unobserved bytes witnesses nothing: the write is still missing", () => {
      expectGapOnBoth(engineGraph(), [write(LEDGER_TEST), engineRun(red()), engineRun(green(), unobserved("old receipt"))],
        { kind: "implementation-write-missing" });
    });

    it("a run bound to another manifest witnesses nothing, whatever bytes it observed", () => {
      const foreign = (event: RawEvent): RawEvent => ({ ...event, origin: engineRunOriginWire(ROOT, "0".repeat(64), implemented) });
      expectGapOnBoth(engineGraph(), [write(LEDGER_TEST), engineRun(red()), foreign(green())], { kind: "implementation-write-missing" });
    });
  });
});

// --- Declared Deletions (loom#340, ADR-0134) ---

describe("a deleted test file is a Declared Deletion, not a test the green must pass (loom#340)", () => {
  const LEGACY_TEST = "engine/tests/core/legacy-ledger.test.ts";
  const FILES = [LEDGER_TEST, LEGACY_TEST, LEDGER_IMPL] as const;
  /** The alert-bridge T38 shape: the Task deletes a legacy test file and proves its new behavior with another. */
  const deletingGraph = (deleted: readonly string[] = [LEGACY_TEST]): TaskGraph =>
    populate([{ ...authoredTask("T1", FILES), deleted_files: deleted }], i6RunnerManifest());
  /** Red on the kept test, the implementation write, then green on the kept test alone: the deleted file is in no run. */
  const EPOCH = [write(LEDGER_TEST), red(), write(LEDGER_IMPL), green(REPORTED_LEDGER_TEST)];

  const roots = declaredDeletionRoots("loom-i6-deleted-");
  const settleAt = (root: string, graph: TaskGraph = deletingGraph(), epoch: readonly RawEvent[] = EPOCH) => {
    const { graph: state, attempt } = reserved(graph, "T1");
    const ports = declaredFilesChangedPorts(taskOf(graph, "T1").file_list ?? []);
    return settleExactImplementation(state, {
      transport: "Claude", authority: attempt, observedAt: "2026-10-16T00:05:00.000Z" as never,
      parserModifiedPaths: [], parserPathLabel: "Claude fixture paths", taskCompleted: true,
      test: { result: { verdict: "trusted-pass" }, evidence: "Claude test evidence" },
      proofEvaluationPolicy: TRUSTED_LEDGER_ONLY_POLICY, ledger: harnessLedgers(epoch).claude,
    }, { ...ports, repository: { ...ports.repository, root: attemptRootAt(root) } });
  };

  it("population keeps the declaration, and the scope rule counts the kept test file", () => {
    expect(taskOf(deletingGraph(), "T1").deleted_files).toEqual([LEGACY_TEST]);
    expect(() => populate([{ ...authoredTask("T1", [LEGACY_TEST, LEDGER_IMPL]), deleted_files: [LEGACY_TEST] }], i6RunnerManifest()))
      .toThrow(/requires new tests but its file_list holds no test file/);
  });

  it("settles I6 shown when the deleted test file is gone: no run owes it", () => {
    const settled = settleAt(roots.holding([LEDGER_TEST]));
    expect(transitionOf(settled)).toBe("implemented");
    expect(i6Result(settled, "T1")).toMatchObject({
      state: "satisfied",
      evidence: { kind: "red-then-green", red: { index: 1 }, implementationWrite: LEDGER_IMPL, green: { index: 3 } },
    });
  });

  it("the same epoch without the declaration is the T38 escalation: green-missing", () => {
    const settled = settleAt(roots.holding([LEDGER_TEST]), populate([authoredTask("T1", FILES)], i6RunnerManifest()));
    expect(i6Result(settled, "T1")).toMatchObject({ state: "failed", failure: { gap: { kind: "green-missing", untrustedOnly: false } } });
  });

  it("owes the green over a declared deletion still on disk: the declaration alone excuses nothing", () => {
    const settled = settleAt(roots.holding([LEDGER_TEST, LEGACY_TEST]));
    expect(transitionOf(settled)).toBe("retry-required");
    expect(i6Result(settled, "T1")).toMatchObject({ state: "failed", failure: { gap: { kind: "green-missing", untrustedOnly: false } } });
  });

  it("keeps a deleted implementation file an implementation file: deleting it is the implementation write I6 shows", () => {
    const LEGACY_IMPL = "engine/src/core/legacy-ledger.ts";
    const graph = populate(
      [{ ...authoredTask("T1", [...FILES, LEGACY_IMPL]), deleted_files: [LEGACY_TEST, LEGACY_IMPL] }],
      i6RunnerManifest(),
    );
    // The only write between red and green removes the legacy module: were it read as a deleted test file, I6 would find no implementation write.
    const settled = settleAt(roots.holding([LEDGER_TEST]), graph, [write(LEDGER_TEST), red(), write(LEGACY_IMPL), green(REPORTED_LEDGER_TEST)]);
    expect(transitionOf(settled)).toBe("implemented");
    expect(i6Result(settled, "T1")).toMatchObject({
      state: "satisfied",
      evidence: { kind: "red-then-green", implementationWrite: LEGACY_IMPL },
    });
  });

  it.skipIf(process.getuid?.() === 0)("blocks on the environment, consuming no attempt, when the deletion cannot be observed", () => {
    const root = roots.holding([LEDGER_TEST]);
    const settled = roots.whileUnreadable(join(root, "engine/tests/core"), () => settleAt(root));
    expect(transitionOf(settled)).toBe("infrastructure-blocked");
    expect(environmentBlockDetail(settled.application)).toContain(`Declared Deletion ${LEGACY_TEST} could not be observed`);
    if (settled.application.kind === "applied") expectInfrastructureBlocked(taskOf(settled.application.state, "T1"));
  });

  it("the brief lists the deleted test file apart, marks it in the file list, and never asks a run to pass it", () => {
    const graph = deletingGraph();
    const prompt = renderedPrompt(briefInput(graph, taskOf(graph, "T1")));
    const section = i6Section(prompt);
    expect(section).toContain(`Test files:\n- ${LEDGER_TEST}\n`);
    expect(section).toContain(`Deleted test files (Declared Deletions): delete each one, and never name it in a run.`);
    expect(section).toContain(`- ${LEGACY_TEST}`);
    expect(prompt).toContain(`${LEGACY_TEST} — delete this file (Declared Deletion: the Task removes it from the repository)`);
  });
});

describe("the engine-run command never names a Declared Deletion (loom#340: run-tests counted a deleted file as a failure)", () => {
  const LEGACY_TEST = "engine/tests/core/legacy-ledger.test.ts";

  it("names the kept test files and leaves the deleted one out", () => {
    const graph = populate([{ ...authoredTask("T1", [LEDGER_TEST, LEGACY_TEST, LEDGER_IMPL]), deleted_files: [LEGACY_TEST] }], mutationManifest(), "frozen");
    const prompt = renderedPrompt(briefInput(graph, taskOf(graph, "T1"), { testEvidence: graph.test_evidence }));
    const command = prompt.split("**Test evidence: engine runs only (BINDING).**")[1]?.split("\n")[1] ?? "";
    expect(command).toContain(`--files ${quoteShellArgument(LEDGER_TEST)}`);
    expect(command).not.toContain(LEGACY_TEST);
  });

  it("names every declared test file when none is deleted", () => {
    const graph = populate([authoredTask("T1", [LEDGER_TEST, LEGACY_TEST, LEDGER_IMPL])], mutationManifest(), "frozen");
    const prompt = renderedPrompt(briefInput(graph, taskOf(graph, "T1"), { testEvidence: graph.test_evidence }));
    const command = prompt.split("**Test evidence: engine runs only (BINDING).**")[1]?.split("\n")[1] ?? "";
    expect(command).toContain(LEDGER_TEST);
    expect(command).toContain(LEGACY_TEST);
  });
});
