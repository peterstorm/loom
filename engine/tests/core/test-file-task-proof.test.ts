/**
 * A Task every declared file of which is a test file is a Test-File Task
 * (ADR-0144): it owns no implementation file, so I6's implementation write can
 * never happen in its attempt. Its Proof is the tests-only one a tests-only
 * reopening owes (ADR-0093, ADR-0106): a changed test file and passing tests,
 * with no red-then-green order and no `new-tests`. One rule decides it
 * (`testFileTaskFiles`), so `add-task`, population, re-scope, revalidation,
 * the duty rule and the State File agree.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { ENGINE_RUN_FILE_PLACEHOLDER } from "../../src/core/implementation-brief";
import { renderI6Brief } from "../fixtures/i6-brief";
import type { DeclaredArtifactBaseline } from "../../src/core/artifact-baseline";
import {
  buildTaskLocalByteObservation,
  NO_ENGINE_SKELETONS,
  settleObservedImplementation,
  type TaskLocalByteObservation,
} from "../../src/core/implementation-application";
import { createImplementationAttemptAuthority, type ImplementationAttemptAuthority } from "../../src/core/implementation-completion";
import { armImplementationAttestation } from "../../src/core/implementation-lifecycle";
import {
  DECLARED_ARTIFACT_EXPECTATIONS,
  derivePendingTaskProof,
  NO_CONTRACT_TASK_OBSERVATION,
  parseTaskProof,
  redThenGreenOwing,
  redThenGreenScope,
  testFileTaskFiles,
  testFileTaskOfProof,
  TRUSTED_LEDGER_ONLY_POLICY,
  type PendingTaskProof,
  type ProofObligation,
  type TaskFileScope,
} from "../../src/core/proof-obligations";
import { NOT_OWED_REASON_TEXT, redThenGreenStatusView, renderRedThenGreenStatus } from "../../src/core/red-then-green-status";
import { returnToRevalidation } from "../../src/core/task-revalidation";
import {
  attemptOnlySettlement,
  reconciledTaskLine,
  reconcileTaskFromStoredEvidence,
} from "../../src/handlers/helpers/reconcile-implementation-proof";
import { LOOM_PACKAGE_ROOT } from "../../src/utils/loom-package-root";
import { parseReportSummary } from "../../src/core/structured-test-report";
import type { TestFileResult } from "../../src/core/red-then-green-types";
import { addTask, parseAddTaskArgs, type AddTaskRequest } from "../../src/core/task-addition";
import { declaredTaskFiles, taskArtifactScope } from "../../src/core/task-artifact-expectation";
import { parseTaskRescopeArgs, rescopeTask } from "../../src/core/task-rescope";
import { rosterScopeProblems } from "../../src/core/task-scope-rules";
import { registerTaskExecutionBaseline } from "../../src/core/validate-task-execution";
import { parseVerificationPolicy, type StoredVerificationPolicy } from "../../src/core/verification-policy";
import { newWaveGate } from "../../src/core/wave-gate-model";
import {
  settleExactImplementation,
  type ExactImplementationSettlementPorts,
  type ExactImplementationTransportFacts,
} from "../../src/handlers/helpers/exact-implementation-settlement";
import { AGENT_COMMAND_ORIGIN, type Evidence } from "../../src/machine/types";
import { parseTaskGraph } from "../../src/state-file-wire";
import { NEW_TEST_EVIDENCE_NOT_WRITTEN, type Task, type TaskGraph, type TaskTestResult } from "../../src/types";
import { fakeResolvedBase } from "../fixtures/canonical-temp-dir";
import { i6PlanTask } from "../fixtures/i6-plan-task";
import { i6RunnerManifest, operatorManifest } from "../fixtures/i6-runner-manifest";
import { loomCommandsAt } from "../fixtures/loom-package-root";
import { value } from "../fixtures/parse-result";
import { protectedGraphFixture } from "../fixtures/task-lifecycle";

const A_TEST = "src/a.test.ts";
const B_TEST = "src/b.test.ts";
const IMPL = "src/a.ts";
const TEST_FILES = [A_TEST, B_TEST] as const;
/** The files of T1, the Wave's mixed Task, which no added Task may take. */
const T1_FILES = ["src/t1.ts", "src/t1.test.ts"] as const;

/** Wave 1 open under an I6-era manifest, holding `tasks` (by default one pending mixed Task). */
function graph(tasks: readonly Task[] = [i6PlanTask("T1", 1, T1_FILES)]): TaskGraph {
  return protectedGraphFixture({
    spec_trace_version: 2, current_phase: "execute", phase_artifacts: {}, skipped_phases: [],
    spec_file: null, plan_file: null, current_wave: 1, executing_tasks: [],
    verification_manifest: i6RunnerManifest(), wave_gates: { "1": newWaveGate() },
    tasks,
  });
}

const addRequest = (...files: readonly string[]): AddTaskRequest => value(parseAddTaskArgs([
  ...files.flatMap((file) => ["--file", file]), "--description", "Strengthen the tests", "--reason", "mutants survive",
]));

/** `state` with a Task added over `files` (with new tests required, add-task's default), and that Task. */
function added(state: TaskGraph, ...files: readonly string[]): Readonly<{ graph: TaskGraph; task: Task }> {
  const result = addTask(state, addRequest(...files));
  if (!result.ok || result.value.kind !== "added") throw new Error(`expected an added Task: ${JSON.stringify(result)}`);
  return { graph: result.value.graph, task: result.value.task };
}

const kinds = (task: Task): readonly string[] => task.proof.obligations.map(({ kind }) => kind);
/** A pending I6-era Task over `files` carrying `proof` in place of the one its fixture derives. */
const pendingWith = (id: string, files: readonly string[], proof: PendingTaskProof, extra: Partial<Task> = {}): Task => {
  const base = i6PlanTask(id, 1, files, extra);
  if (base.status !== "pending") throw new Error("fixture Task must be pending");
  return { ...base, proof };
};
const roundTrip = (state: TaskGraph) => parseTaskGraph(JSON.parse(JSON.stringify(state)));
const byId = (state: TaskGraph, id: string): Task => state.tasks.find((candidate) => candidate.id === id)!;
const scopeOf = (state: TaskGraph) => redThenGreenScope(state.verification_manifest, state.acceptance_contracts ?? []);

const TEST_FILE_TASK_OBLIGATIONS: readonly ProofObligation[] = [
  { kind: "task-completed" },
  { kind: "regression-test-pass" },
  { kind: "test-file-task-changed", testFiles: TEST_FILES },
];

/** What `testFileTaskFiles` reads of a `changed`-expectation Task T1 over `fileList`. */
const changedTask = (fileList: readonly string[], deleted: readonly string[] = []): TaskFileScope =>
  ({ id: "T1", fileList, deleted, expectation: "changed" });

describe("the Test-File Task rule", () => {
  const scope = redThenGreenScope(i6RunnerManifest(), []);
  const files = changedTask;

  it("names the test files of a Task that declares nothing else", () => {
    expect(testFileTaskFiles(scope, files(TEST_FILES))).toEqual(TEST_FILES);
  });

  it("is null for a mixed Task, a deleted implementation file included, and a Task that keeps no test file", () => {
    expect(testFileTaskFiles(scope, files([IMPL, A_TEST]))).toBeNull();
    expect(testFileTaskFiles(scope, files([IMPL, A_TEST], [IMPL]))).toBeNull();
    expect(testFileTaskFiles(scope, files([A_TEST], [A_TEST]))).toBeNull();
    expect(testFileTaskFiles(scope, files([]))).toBeNull();
  });

  it("keeps a deleted test file out of the files it names", () => {
    expect(testFileTaskFiles(scope, files(TEST_FILES, [B_TEST]))).toEqual([A_TEST]);
  });

  it("is null before I6 and for an Acceptance Contract writer, whose acceptance tests must stay red", () => {
    expect(testFileTaskFiles(redThenGreenScope(undefined, []), files(TEST_FILES))).toBeNull();
    expect(testFileTaskFiles(redThenGreenScope(i6RunnerManifest(), [{ id: "CT-1", contractTask: "T1" }]), files(TEST_FILES))).toBeNull();
  });

  it("is null for an attesting Task and a Distill Task over test files only: each keeps its own expectation's Proof", () => {
    expect(testFileTaskFiles(scope, { ...files(TEST_FILES), expectation: "attested" })).toBeNull();
    expect(testFileTaskFiles(scope, { ...files(TEST_FILES), expectation: "preserved" })).toBeNull();
  });

  it("is exactly: a changed expectation, I6 era, no contract writer, every declared file a test file, at least one kept", () => {
    const pool = [A_TEST, B_TEST, IMPL, "src/b.ts"] as const;
    fc.assert(fc.property(
      fc.subarray([...pool]), fc.subarray([...pool]), fc.boolean(), fc.constantFrom(...DECLARED_ARTIFACT_EXPECTATIONS),
      (fileList, deletedPool, writer, expectation) => {
        const deleted = deletedPool.filter((file) => fileList.includes(file));
        const graphScope = redThenGreenScope(i6RunnerManifest(), writer ? [{ id: "CT-1", contractTask: "T1" }] : []);
        const kept = fileList.filter((file) => !deleted.includes(file));
        const expected = expectation === "changed" && !writer && fileList.every((file) => file.endsWith(".test.ts")) && kept.length > 0
          ? kept
          : null;
        const task: TaskFileScope = { id: "T1", fileList, deleted, expectation };
        expect(testFileTaskFiles(graphScope, task)).toEqual(expected);
        // The duty rule asks the same rule: its file-half exemption is given exactly to a Test-File Task.
        const owing = redThenGreenOwing(graphScope, task, value(parseVerificationPolicy({
          regression: { kind: "required" }, new_tests: { kind: "required" },
        })));
        expect(owing.kind === "not-owed" && owing.exemption.kind === "test-file-task").toBe(expected !== null);
      },
    ), { numRuns: 300 });
  });

  describe("loom#379, ADR-0152: a Test Support File is neither a test file nor an implementation file", () => {
    const FIXTURE = "src/fixtures/a.json";
    const rooted = redThenGreenScope(operatorManifest({ schemaVersion: 2, testSupportRoots: ["src/fixtures"] }), []);
    const owingOf = (fileList: readonly string[]) => redThenGreenOwing(rooted, files(fileList), value(parseVerificationPolicy({
      regression: { kind: "required" }, new_tests: { kind: "required" },
    })));

    it("a Task that declares test files and a fixture, and no implementation file, is a Test-File Task naming only its tests", () => {
      expect(testFileTaskFiles(rooted, files([A_TEST, FIXTURE]))).toEqual([A_TEST]);
      expect(owingOf([A_TEST, FIXTURE])).toEqual({ kind: "not-owed", exemption: { kind: "test-file-task" } });
    });

    it("a Task that declares only a fixture keeps no test file: it is no Test-File Task, and I6 stays owed", () => {
      expect(testFileTaskFiles(rooted, files([FIXTURE]))).toBeNull();
      expect(owingOf([FIXTURE])).toEqual({ kind: "owed" });
    });

    it("without the root the fixture is an implementation file again, so the same Task owes I6", () => {
      expect(testFileTaskFiles(scope, files([A_TEST, FIXTURE]))).toBeNull();
    });
  });
});

describe("add-task with only test files", () => {
  it("derives the tests-only Proof: a changed test file and regression, no I6 and no new-tests", () => {
    const { task } = added(graph(), ...TEST_FILES);
    expect(task.proof.obligations).toEqual(TEST_FILE_TASK_OBLIGATIONS);
    expect(kinds(task)).not.toContain("red-then-green");
    expect(kinds(task)).not.toContain("new-tests");
    expect(testFileTaskOfProof(task.proof.obligations)).toEqual(TEST_FILES);
  });

  it("round-trips through the State File, which proves the Proof against the frozen classification", () => {
    const state = added(graph(), ...TEST_FILES).graph;
    const parsed = roundTrip(state);
    expect(parsed.ok, parsed.ok ? "" : parsed.error).toBe(true);
    if (parsed.ok) expect(byId(parsed.value, "T2").proof).toEqual(byId(state, "T2").proof);
  });

  it("is not refused for want of an engine runner: it owes no I6", () => {
    const runnerless = { ...i6RunnerManifest(), affectedRunner: undefined };
    const policy = value(parseVerificationPolicy({ regression: { kind: "required" }, new_tests: { kind: "required" } }));
    const roster = (fileList: readonly string[]) => [{ ...changedTask(fileList), id: "T2", policy }];
    expect(rosterScopeProblems(roster(TEST_FILES), { manifest: runnerless, contracts: [] })).toEqual([]);
    expect(rosterScopeProblems(roster([IMPL, A_TEST]), { manifest: runnerless, contracts: [] }))
      .toEqual([{ kind: "no-engine-runner", taskIds: ["T2"] }]);
  });
});

describe("a Task with an implementation file still owes I6", () => {
  it("derives red-then-green and new-tests for a mixed added Task", () => {
    const { task, graph: state } = added(graph(), "src/c.ts", "src/c.test.ts");
    expect(kinds(task)).toEqual(expect.arrayContaining(["new-tests", "red-then-green", "declared-artifact-changed"]));
    expect(kinds(task)).not.toContain("test-file-task-changed");
    expect(redThenGreenOwing(scopeOf(state), declaredTaskFiles(task), value(parseVerificationPolicy(task.verification_policy))))
      .toEqual({ kind: "owed" });
  });

  it("re-derives I6 when a re-scope adds an implementation file to a Test-File Task, and drops it when it leaves", () => {
    const state = added(graph(), ...TEST_FILES).graph;
    const widened = rescopeTask(state, value(parseTaskRescopeArgs(["--task", "T2", "--add-file", "src/c.ts", "--reason", "needs code"])), null);
    if (!widened.ok || widened.value.kind !== "rescoped") throw new Error(`expected a re-scope: ${JSON.stringify(widened)}`);
    expect(kinds(byId(widened.value.graph, "T2"))).toContain("red-then-green");
    const narrowed = rescopeTask(
      widened.value.graph, value(parseTaskRescopeArgs(["--task", "T2", "--remove-file", "src/c.ts", "--reason", "no code after all"])), null,
    );
    if (!narrowed.ok || narrowed.value.kind !== "rescoped") throw new Error(`expected a re-scope: ${JSON.stringify(narrowed)}`);
    expect(byId(narrowed.value.graph, "T2").proof.obligations).toEqual(TEST_FILE_TASK_OBLIGATIONS);
  });
});

describe("the State File and a Test-File Task's Proof", () => {
  it("accepts a Test-File Task's Proof frozen before ADR-0144, I6 included: a frozen Proof stays authoritative", () => {
    const legacy = i6PlanTask("T2", 1, TEST_FILES);
    expect(kinds(legacy)).toContain("red-then-green");
    const parsed = roundTrip(graph([i6PlanTask("T1", 1, T1_FILES), legacy]));
    expect(parsed.ok, parsed.ok ? "" : parsed.error).toBe(true);
  });

  it("refuses a Test-File Task's Proof on a mixed Task, and the mixed Proof's I6 dropped", () => {
    const testFileProof = derivePendingTaskProof({
      verificationPolicy: value(parseVerificationPolicy({ regression: { kind: "required" }, new_tests: { kind: "required" } })),
      declaredArtifacts: [IMPL, A_TEST],
      testFileTask: [A_TEST],
      redThenGreen: "owed-if-new-tests",
    });
    const document = JSON.parse(JSON.stringify(graph([i6PlanTask("T1", 1, [IMPL, A_TEST])])));
    document.tasks[0].proof = JSON.parse(JSON.stringify(testFileProof));
    expect(parseTaskGraph(document)).toMatchObject({ ok: false, error: expect.stringContaining("proof obligations do not exactly match") });
  });

  it("refuses a test-file-task-changed obligation over other files than the Task declares", () => {
    const document = JSON.parse(JSON.stringify(added(graph(), ...TEST_FILES).graph));
    const t2 = document.tasks.find((task: { id: string }) => task.id === "T2");
    t2.proof.obligations[2].testFiles = [A_TEST];
    t2.proof.results[2].obligation.testFiles = [A_TEST];
    expect(parseTaskGraph(document)).toMatchObject({ ok: false, error: expect.stringContaining("proof obligations do not exactly match") });
  });

  it("refuses a Test-File Task's Proof that also owes implementation-files-unchanged, which belongs to a reopening", () => {
    const proof = JSON.parse(JSON.stringify(added(graph(), ...TEST_FILES).task.proof));
    const unchanged = { kind: "implementation-files-unchanged", implementationFiles: [] };
    const mixedShape = {
      ...proof,
      obligations: [...proof.obligations, unchanged],
      results: [...proof.results, { state: "pending", obligation: unchanged }],
    };
    expect(parseTaskProof(mixedShape)).toMatchObject({
      ok: false, errors: [expect.stringContaining("implementation-files-unchanged and test-files-changed must stand together")],
    });
    expect(parseTaskProof(proof)).toMatchObject({ ok: true });
  });

  it("refuses a result that names other test files than its obligation, or a reopening its kind has none of", () => {
    const proof = JSON.parse(JSON.stringify(added(graph(), ...TEST_FILES).task.proof));
    const drifted = JSON.parse(JSON.stringify(proof));
    drifted.results[2].obligation.testFiles = [A_TEST];
    expect(parseTaskProof(drifted)).toMatchObject({
      ok: false, errors: [expect.stringContaining("changed-test-files results must carry their obligation exactly")],
    });
    const relinked = JSON.parse(JSON.stringify(proof));
    relinked.results[2].obligation.reopening = 0;
    expect(parseTaskProof(relinked)).toMatchObject({ ok: false, errors: [expect.stringContaining("reopening")] });
  });

  it("refuses a pre-ADR-0144 I6 Proof on an attesting Task over test files only: only a Test-File Task keeps the legacy Proof", () => {
    const armed = armImplementationAttestation(added(graph(), ...TEST_FILES).task, { executing: false });
    if (!armed.ok) throw new Error(`expected attestation to arm: ${armed.error.kind}`);
    const state = graph([i6PlanTask("T1", 1, T1_FILES), armed.value.task]);
    const accepted = roundTrip(state);
    expect(accepted.ok, accepted.ok ? "" : accepted.error).toBe(true);
    // The Proof a `changed` Task over these files was frozen with before ADR-0144, I6 included.
    const legacy = i6PlanTask("T2", 1, TEST_FILES);
    expect(kinds(legacy)).toContain("red-then-green");
    const document = JSON.parse(JSON.stringify(state));
    document.tasks[1].proof = JSON.parse(JSON.stringify(legacy.proof));
    expect(parseTaskGraph(document)).toMatchObject({ ok: false, error: expect.stringContaining("proof obligations do not exactly match") });
  });
});

// --- Settlement: the attempt of the added Test-File Task T2 ---

type Bytes = Readonly<Record<string, string>>;
const BEFORE: Bytes = { [A_TEST]: "1", [B_TEST]: "2" };
const snapshot = (bytes: Bytes, files: readonly string[] = TEST_FILES): readonly DeclaredArtifactBaseline[] =>
  files.map((artifact) => ({ artifact, snapshot: { kind: "sha256" as const, digest: (bytes[artifact] ?? "0").repeat(64) } }));

function attemptAuthority(semanticAttempt: 1 | 2, before: Bytes): ImplementationAttemptAuthority {
  return value(createImplementationAttemptAuthority({
    taskId: "T2", wave: 1, semanticAttempt, reservationId: `test-file-task-${semanticAttempt}`,
    headSha: "a".repeat(40), reservedAt: `2026-12-10T00:00:0${semanticAttempt}.000Z`,
    taskScopeBaseline: snapshot(before), dirtySetBaseline: [],
  }));
}

function registered(state: TaskGraph, attempt: ImplementationAttemptAuthority, before: Bytes): TaskGraph {
  return {
    ...state,
    executing_tasks: ["T2"],
    tasks: state.tasks.map((task) => task.id !== "T2" ? task : {
      ...registerTaskExecutionBaseline(task, attempt.headSha, snapshot(before), snapshot(before), []),
      active_implementation_attempt: attempt,
      implementation_retry_protocol: 2,
      implementation_retry_history_start: 0,
      reserved_at: attempt.reservedAt,
    }),
  };
}

/** What the shell observes of T2's attempt, which left its files at `after` and wrote `outside` beyond its scope. */
function observedBytes(state: TaskGraph, before: Bytes, after: Bytes, outside: readonly string[] = []): TaskLocalByteObservation {
  const t2 = byId(state, "T2");
  const written = TEST_FILES.filter((file) => before[file] !== after[file]);
  return buildTaskLocalByteObservation({
    attemptBaseline: snapshot(before),
    currentAttemptScope: snapshot(after),
    proofBaseline: t2.artifact_baseline,
    currentProofScope: snapshot(after),
    ...(t2.reopen_baseline === undefined ? {} : { reopenScope: { baseline: t2.reopen_baseline, current: snapshot(after) } }),
    parserModifiedPaths: [...written, ...outside],
    priorAttributedPaths: [],
    repositoryChangedPaths: [...outside],
    siblingOwnedPaths: [],
    engineSkeletons: NO_ENGINE_SKELETONS,
  });
}

function settled(state: TaskGraph, attempt: ImplementationAttemptAuthority, bytes: TaskLocalByteObservation) {
  const result = settleObservedImplementation(
    state, attempt, `2026-12-10T00:05:0${attempt.semanticAttempt}.000Z` as never,
    {
      taskCompleted: true, contractTask: NO_CONTRACT_TASK_OBSERVATION, changedFileLint: { kind: "clean" },
      newTests: NEW_TEST_EVIDENCE_NOT_WRITTEN, testResult: { verdict: "trusted-pass" },
    },
    TRUSTED_LEDGER_ONLY_POLICY,
    bytes,
  );
  if (result.kind !== "applied") throw new Error(`expected an applied settlement, got ${result.kind}`);
  return result;
}

describe("an added Test-File Task's attempt, settled", () => {
  const attempt = attemptAuthority(1, BEFORE);
  const start = () => registered(added(graph(), ...TEST_FILES).graph, attempt, BEFORE);

  it("settles implemented on a changed test file and the regression pass, with no red-then-green and no implementation write", () => {
    const state = start();
    const result = settled(state, attempt, observedBytes(state, BEFORE, { ...BEFORE, [A_TEST]: "3" }));
    expect(result.transition.kind).toBe("implemented");
    expect(byId(result.state, "T2").proof).toMatchObject({
      state: "satisfied",
      obligations: TEST_FILE_TASK_OBLIGATIONS,
      evidence: expect.arrayContaining([{ kind: "test-file-task-changed", changed: [A_TEST] }]),
    });
    const parsed = roundTrip(result.state);
    expect(parsed.ok, parsed.ok ? "" : parsed.error).toBe(true);
  });

  it("owes the change of one test file, not of each: strengthening one of two settles", () => {
    const state = start();
    expect(settled(state, attempt, observedBytes(state, BEFORE, { ...BEFORE, [B_TEST]: "5" })).transition.kind).toBe("implemented");
  });

  it("fails an attempt that changed no test file as test-files-not-changed", () => {
    const state = start();
    expect(settled(state, attempt, observedBytes(state, BEFORE, BEFORE)).transition)
      .toMatchObject({ kind: "retry-required", receipt: { failureKinds: ["proof:test-files-not-changed"] } });
  });

  it("fails an attempt that wrote an implementation file: it declares none, so the write is outside its byte scope", () => {
    const state = start();
    const result = settled(state, attempt, observedBytes(state, BEFORE, { ...BEFORE, [A_TEST]: "3" }, [IMPL]));
    expect(result.transition).toMatchObject({
      kind: "retry-required", receipt: { failureKinds: [expect.stringMatching(/^task-byte-scope-violation/)] },
    });
  });
});

// --- A Test-File Task whose Proof is derived under a regression waiver owes test-files-pass (ADR-0106's proof) ---

describe("a Test-File Task under a waived regression", () => {
  const WAIVED: StoredVerificationPolicy = {
    regression: { kind: "waived", reason: "acceptance-red-window" }, new_tests: { kind: "required" },
  };
  const waivedTask = (): Task => {
    const scope = redThenGreenScope(i6RunnerManifest(), []);
    const source = { id: "T2", agent: "code-implementer-agent", file_list: TEST_FILES };
    return pendingWith("T2", TEST_FILES, derivePendingTaskProof({
      verificationPolicy: value(parseVerificationPolicy(WAIVED)),
      declaredArtifacts: TEST_FILES,
      ...taskArtifactScope(source, testFileTaskFiles(scope, declaredTaskFiles(source))),
      redThenGreen: "owed-if-new-tests",
    }), { verification_policy: WAIVED });
  };

  it("owes test-files-pass over its test files in place of regression, and the State File agrees", () => {
    const task = waivedTask();
    expect(task.proof.obligations).toEqual([
      { kind: "task-completed" },
      { kind: "test-files-pass", testFiles: TEST_FILES },
      { kind: "test-file-task-changed", testFiles: TEST_FILES },
    ]);
    const parsed = roundTrip(graph([i6PlanTask("T1", 1, T1_FILES), task]));
    expect(parsed.ok, parsed.ok ? "" : parsed.error).toBe(true);
  });

  it("is left to its attempt by reconcile, which reads no ledger, and reconcile says so", () => {
    const task: Task = { ...waivedTask(), test_result: { verdict: "trusted-pass" }, files_modified: [A_TEST] };
    const reconciled = reconcileTaskFromStoredEvidence(
      task, [A_TEST], NEW_TEST_EVIDENCE_NOT_WRITTEN, i6RunnerManifest(), NO_CONTRACT_TASK_OBSERVATION, { kind: "clean" },
    );
    expect(reconciled).toBe(task);
    expect(attemptOnlySettlement(task)).toBe("test-files-pass");
    expect(reconciledTaskLine(task)).toBe(
      "T2: status=pending, proof=pending, left to its next attempt: " +
      "test-files-pass is judged only from its attempt's ledger, which reconcile never reads",
    );
  });

  const passing = (file: string, failed = 0): TestFileResult => ({ file, executed: 2, failed, skipped: 0, collectionError: false });
  const testRun = (results: readonly TestFileResult[], exit: number): Evidence => {
    const report = parseReportSummary(
      results.reduce((sum, { executed }) => sum + executed, 0), results.reduce((sum, file) => sum + file.failed, 0),
      "junit-xml", { kind: "recorded", results },
    );
    if (report === null) throw new Error("fixture report must reconcile");
    return { kind: "TestRun", origin: AGENT_COMMAND_ORIGIN, command: "npx vitest run src/a.test.ts src/b.test.ts", exit, report };
  };
  const GREEN = testRun([passing(A_TEST), passing(B_TEST)], 0);
  const RED = testRun([passing(A_TEST, 1), passing(B_TEST)], 1);
  const WRITE_TEST: Evidence = { kind: "FileWrite", path: A_TEST, via: "tool" };
  const attempt = attemptAuthority(1, BEFORE);

  function settleThroughShell(ledger: ExactImplementationTransportFacts["ledger"], testResult: TaskTestResult = { verdict: "trusted-fail" }) {
    const after = { ...BEFORE, [A_TEST]: "3" };
    const state = registered(graph([i6PlanTask("T1", 1, T1_FILES), waivedTask()]), attempt, BEFORE);
    const ports: ExactImplementationSettlementPorts = {
      repository: {
        root: fakeResolvedBase("/repo"),
        authoritativeStatePath: "/repo/.claude/state/active_task_graph.json",
        observeTaskLocal: () => observedBytes(state, BEFORE, after),
      },
      lint: () => ({ ok: true, value: { kind: "clean" } }),
      newTests: { collect: () => ({ ok: true, value: NEW_TEST_EVIDENCE_NOT_WRITTEN }) },
    };
    const facts: ExactImplementationTransportFacts = {
      transport: "Claude", authority: attempt, observedAt: "2026-12-10T00:05:01.000Z" as never,
      parserModifiedPaths: [A_TEST], parserPathLabel: "fixture paths",
      taskCompleted: true, test: { result: testResult, evidence: "full suite red by design" },
      proofEvaluationPolicy: TRUSTED_LEDGER_ONLY_POLICY, ledger,
    };
    const result = settleExactImplementation(state, facts, ports);
    if (result.application.kind !== "applied") throw new Error(`expected an applied settlement, got ${result.application.kind}`);
    return result.application;
  }

  it("settles implemented on a passing run of its test files after the last edit, the red full suite notwithstanding", () => {
    const application = settleThroughShell({ kind: "read", events: [WRITE_TEST, GREEN] });
    expect(application.transition.kind).toBe("implemented");
    expect(byId(application.state, "T2").proof).toMatchObject({
      state: "satisfied",
      evidence: expect.arrayContaining([{ kind: "test-files-pass", run: { index: 1, command: GREEN.kind === "TestRun" ? GREEN.command : "" }, lastTestWrite: A_TEST }]),
    });
    const parsed = roundTrip(application.state);
    expect(parsed.ok, parsed.ok ? "" : parsed.error).toBe(true);
  });

  it("fails a failing run of its test files by that gap, never by red-then-green", () => {
    const application = settleThroughShell({ kind: "read", events: [WRITE_TEST, RED] });
    expect(application.transition).toMatchObject({
      kind: "retry-required", receipt: { failureKinds: ["proof:test-files-pass-unproven:test-file-failed"] },
    });
  });
});

describe("the brief for a Test-File Task", () => {
  it("states the Test-File Task Proof over its test files and owes no I6 section", () => {
    const prompt = renderI6Brief(added(graph(), ...TEST_FILES).task);
    expect(prompt).toContain("Test-File Task (ADR-0144) — BINDING.");
    expect(prompt).toContain("at least one of `src/a.test.ts`, `src/b.test.ts` changed, and your tests pass (regression).");
    expect(prompt).not.toContain("I6 red-then-green — BINDING");
    expect(prompt).not.toContain("Reopened for tests only");
  });

  it("names its test files in the engine-run command, though it owes no I6", () => {
    const engineRun = { kind: "engine-run" as const, manifestDigest: "0".repeat(64), adoptedBy: "population" as const };
    const prompt = renderI6Brief(added(graph(), ...TEST_FILES).task, { testEvidence: engineRun });
    expect(prompt).toContain("**Test evidence: engine runs only (BINDING).**");
    expect(prompt).toContain(`\`${loomCommandsAt("/loom").runTests(TEST_FILES)}\``);
    expect(prompt).toContain("Keep one `--files` per test file, as above.");
    expect(prompt).not.toContain(ENGINE_RUN_FILE_PLACEHOLDER);
  });

  it("keeps the I6 section for a mixed Task", () => {
    const prompt = renderI6Brief(added(graph(), "src/c.ts", "src/c.test.ts").task);
    expect(prompt).toContain("I6 red-then-green — BINDING");
    expect(prompt).not.toContain("Test-File Task (ADR-0144)");
  });
});

describe("the Red-Then-Green Status of a Test-File Task", () => {
  it("explains its not-owed duty as test-file-task, in the words the helpers reference quotes", () => {
    const state = added(graph(), ...TEST_FILES).graph;
    const view = redThenGreenStatusView({ graph: state, taskId: "T2", live: { kind: "no-live-attempt" } });
    expect(view).toMatchObject({ kind: "task", duty: { kind: "not-owed", reason: { kind: "test-file-task" } } });
    const rendering = renderRedThenGreenStatus({ graph: state, taskId: "T2", live: { kind: "no-live-attempt" } });
    if (rendering.kind !== "rendered") throw new Error("expected a rendering");
    const text = NOT_OWED_REASON_TEXT["test-file-task"];
    expect(text).toBe("every declared file is a test file: the tests-only Proof is owed");
    expect(rendering.lines[0]).toMatch(new RegExp(`^T2 \\(Wave 1, pending\\): I6 not owed\\W+${text}$`));
    const helpers = readFileSync(join(LOOM_PACKAGE_ROOT, "docs", "reference", "helpers.md"), "utf8");
    expect(helpers).toContain(`- \`${text}\`: the Task is a Test-File Task`);
  });
});

/** T2, added over test files only, as a tests-only reopening (ADR-0093) left it: its scope and the Proof the scope derives. */
function reopenedForTests(): TaskGraph {
  const state = added(graph(), ...TEST_FILES).graph;
  const reopenScope = { testFiles: TEST_FILES, implementationFiles: [], reopening: 0 } as const;
  return {
    ...state,
    tasks: state.tasks.map((task) => task.id !== "T2" || task.status !== "pending" ? task : {
      ...task,
      reopen_scope: reopenScope,
      proof: derivePendingTaskProof({
        verificationPolicy: value(parseVerificationPolicy(task.verification_policy)),
        declaredArtifacts: TEST_FILES,
        testsOnly: reopenScope,
        redThenGreen: "owed-if-new-tests",
      }),
    }),
  };
}

describe("a re-derivation that ends a Test-File Task's reopening or attestation derives its Test-File Task Proof", () => {
  const scope = redThenGreenScope(i6RunnerManifest(), []);

  it("returnToRevalidation of a Test-File Task whose tests-only reopening ended derives the Test-File Task obligations", () => {
    const t2 = byId(reopenedForTests(), "T2");
    expect(kinds(t2)).toContain("implementation-files-unchanged");
    const returned = returnToRevalidation(t2, scope);
    expect(returned.reopen_scope).toBeUndefined();
    expect(returned.proof.obligations).toEqual(TEST_FILE_TASK_OBLIGATIONS);
  });

  it("returnToRevalidation of an attesting Test-File Task leaves attestation for the Test-File Task obligations", () => {
    const armed = armImplementationAttestation(added(graph(), ...TEST_FILES).task, { executing: false });
    if (!armed.ok) throw new Error(`expected attestation to arm: ${armed.error.kind}`);
    expect(kinds(armed.value.task)).toContain("declared-artifact-attested");
    const returned = returnToRevalidation(armed.value.task, scope);
    expect(returned.implementation_attestation).toBeUndefined();
    expect(returned.proof.obligations).toEqual(TEST_FILE_TASK_OBLIGATIONS);
  });

  it("escalation of a tests-only reopened Test-File Task derives the Test-File Task obligations, never I6", () => {
    const first = attemptAuthority(1, BEFORE);
    const start = registered(reopenedForTests(), first, BEFORE);
    const retry = settled(start, first, observedBytes(start, BEFORE, BEFORE));
    expect(retry.transition).toMatchObject({ kind: "retry-required", receipt: { failureKinds: ["proof:test-files-not-changed"] } });
    const second = attemptAuthority(2, BEFORE);
    const again = registered(retry.state, second, BEFORE);
    const escalated = settled(again, second, observedBytes(again, BEFORE, BEFORE));
    expect(escalated.transition.kind).toBe("escalation-required");
    const t2 = byId(escalated.state, "T2");
    expect(t2.reopen_scope).toBeUndefined();
    expect(t2).toMatchObject({ status: "pending", revalidation_required: true, proof: { state: "pending", obligations: TEST_FILE_TASK_OBLIGATIONS } });
  });
});

describe("reconcile and a Test-File Task's frozen Proof", () => {
  it("judges test-file-task-changed from the frozen obligation, over the cumulative delta", () => {
    const attempt = attemptAuthority(1, BEFORE);
    const state = registered(added(graph(), ...TEST_FILES).graph, attempt, BEFORE);
    const failed = byId(settled(state, attempt, observedBytes(state, BEFORE, BEFORE)).state, "T2");
    expect(failed.proof.state).toBe("failed");
    expect(attemptOnlySettlement(failed)).toBeNull();
    const reconciled = reconcileTaskFromStoredEvidence(
      { ...failed, test_result: { verdict: "trusted-pass" } }, [A_TEST], NEW_TEST_EVIDENCE_NOT_WRITTEN, i6RunnerManifest(),
      NO_CONTRACT_TASK_OBSERVATION, { kind: "clean" },
    );
    expect(reconciled.proof).toMatchObject({
      state: "satisfied",
      obligations: TEST_FILE_TASK_OBLIGATIONS,
      evidence: expect.arrayContaining([{ kind: "test-file-task-changed", changed: [A_TEST] }]),
    });
  });
});
