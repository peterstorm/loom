import { describe, expect, it } from "vitest";
import fc from "fast-check";
import {
  applyImplementationCompletionTransition,
  buildTaskLocalByteObservation,
  describeSettlement,
  environmentBlockDetail,
  INFRASTRUCTURE_REASON_LIMIT,
  isWaveComplete,
  NAMED_SCOPE_VIOLATION_PATHS,
  NO_ENGINE_SKELETONS,
  normalizeImplementationEvidence,
  settleAttemptFault as settleReportedFault,
  settleEnvironmentBlock,
  settleObservedImplementation,
  unavailableTaskLocalByteObservation,
  type EngineSkeletonObservation,
  type TaskLocalByteObservation,
} from "../../src/core/implementation-application";
import {
  createImplementationAttemptAuthority,
  type ImplementationAttemptAuthority,
  type IsoInstant,
} from "../../src/core/implementation-completion";
import {
  NO_CONTRACT_TASK_OBSERVATION,
  TRUSTED_LEDGER_ONLY_POLICY,
  derivePendingTaskProof,
  parseContractViolatedFailureKind,
  parseTaskProof,
  type ContractTaskObservation,
  type FailedTaskProof,
  type PendingTaskProof,
} from "../../src/core/proof-obligations";
import { taskFixture } from "../fixtures/task-lifecycle";
import { capturedSpecCheck } from "../../src/core/spec-check";
import type { ConformanceViolation, ContractConformance, SkeletonRecord } from "../../src/core/skeleton/types";
import { authorizeImplementationSpawn, deriveImplementationRetryDisposition } from "../../src/core/implementation-retry";
import type { Task, TaskGraph } from "../../src/types";
import { NEW_TEST_EVIDENCE_NOT_WRITTEN, parseNewTestEvidence } from "../../src/types";
import { preI6DefaultVerificationManifest } from "../../src/core/verification-manifest";
import { agentFault, environmentFault, type AttemptFault } from "../../src/core/attempt-fault";
import { EMPTY_EPOCH, NO_REPORTS } from "../fixtures/problem-report";

/** A fault's settlement for an attempt that made no Problem Report. */
const settleAttemptFault = (state: TaskGraph, attempt: ImplementationAttemptAuthority, observedAt: IsoInstant, fault: AttemptFault) =>
  settleReportedFault(state, attempt, observedAt, fault, EMPTY_EPOCH);

/** An environment fault's settlement with `detail`, as every shell that cannot observe an attempt settles one. */
const settleEnvironmentFault = (
  state: TaskGraph,
  attempt: ImplementationAttemptAuthority,
  observedAt: IsoInstant,
  detail: string,
  bytes?: TaskLocalByteObservation,
) => {
  const fault = environmentFault("transcript-unavailable", detail);
  return bytes === undefined
    ? settleAttemptFault(state, attempt, observedAt, fault)
    : settleEnvironmentBlock(state, attempt, observedAt, fault, bytes);
};

const digest = (value: string) => value.repeat(64).slice(0, 64);
const baseline = (path: string, value: string | null) => [{
  artifact: path,
  snapshot: value === null
    ? { kind: "missing" as const }
    : { kind: "sha256" as const, digest: value },
}];

function authority(
  semanticAttempt: 1 | 2 = 1,
  reservationId = `application-${semanticAttempt}`,
): ImplementationAttemptAuthority {
  const created = createImplementationAttemptAuthority({
    taskId: "T1",
    wave: 1,
    semanticAttempt,
    reservationId,
    headSha: "a".repeat(40),
    reservedAt: `2026-08-24T00:00:0${semanticAttempt}.000Z`,
    taskScopeBaseline: baseline("src/a.ts", digest("a")),
    dirtySetBaseline: [],
  });
  if (!created.ok) throw new Error(created.error.errors.join("; "));
  return created.value;
}

function observedBytes(
  overrides: Partial<Parameters<typeof buildTaskLocalByteObservation>[0]> = {},
): TaskLocalByteObservation {
  return buildTaskLocalByteObservation({
    attemptBaseline: baseline("src/a.ts", digest("a")),
    currentAttemptScope: baseline("src/a.ts", digest("b")),
    proofBaseline: baseline("src/a.ts", digest("a")),
    currentProofScope: baseline("src/a.ts", digest("b")),
    parserModifiedPaths: ["src/a.ts"],
    priorAttributedPaths: [],
    repositoryChangedPaths: [],
    siblingOwnedPaths: [],
    engineSkeletons: NO_ENGINE_SKELETONS,
    ...overrides,
  });
}

function pendingTask(
  attempt: ImplementationAttemptAuthority,
  overrides: Partial<Task> = {},
): Task {
  return taskFixture({
    id: "T1",
    description: "settle",
    agent: "code-implementer-agent",
    wave: 1,
    status: "pending",
    depends_on: [],
    file_list: ["src/a.ts"],
    new_tests_required: false,
    proof: derivePendingTaskProof({ declaredArtifactExpectation: "changed", newTestsRequired: false, declaredArtifacts: ["src/a.ts"] }),
    active_implementation_attempt: attempt,
    attempt_artifact_baseline: baseline("src/a.ts", digest("a")),
    attempt_repository_baseline: [],
    repository_baseline: [],
    artifact_baseline: baseline("src/a.ts", digest("a")),
    reserved_at: attempt.reservedAt,
    ...overrides,
  });
}

function graph(task: Task): TaskGraph {
  return {
    current_phase: "execute",
    verification_manifest: preI6DefaultVerificationManifest(),
    phase_artifacts: {},
    skipped_phases: [],
    spec_file: null,
    plan_file: null,
    current_wave: 1,
    executing_tasks: ["T1"],
    tasks: [task],
    wave_gates: {
      "1": { impl_complete: false, tests_passed: true, reviews_complete: true, blocked: true },
    },
    spec_check: capturedSpecCheck({
      wave: 1,
      runAt: "2026-08-24T00:00:00.000Z",
      criticalFindings: ["stale spec finding"],
    }),
  };
}

const completedEvidence = {
  taskCompleted: true,
  contractTask: NO_CONTRACT_TASK_OBSERVATION, changedFileLint: { kind: "clean" as const },
  newTests: parseNewTestEvidence(false, "verification_policy.new_tests waived: legacy-new-tests-required-false"),
};

function expectApplied(result: ReturnType<typeof settleObservedImplementation>) {
  expect(result.kind).toBe("applied");
  if (result.kind !== "applied") throw new Error(`expected applied, got ${result.kind}`);
  return result;
}

describe("Task-local byte-scope application core", () => {
  it("accepts only parser-proven changed bytes inside the attempt baseline", () => {
    const bytes = observedBytes({
      parserModifiedPaths: ["src/a.ts"],
      priorAttributedPaths: ["src/old.ts"],
    });
    expect(bytes.byteScope).toEqual({ kind: "accepted" });
    expect(bytes.attributedAttemptChangedPaths).toEqual(["src/a.ts"]);
    expect(bytes.cumulativeModifiedPaths).toEqual(["src/a.ts"]);
    expect(bytes.cumulativeProofArtifactChanges).toEqual(["src/a.ts"]);
    expect(bytes.taskBytesChangedOrUnobservable).toBe(true);
  });

  it("keeps a no-op parser path unattributed while the proof boundary still sees all task production", () => {
    // Production regression (T13): attempt 1's writes were never recorded
    // because its settlement was infrastructure-blocked; a verify-only re-run
    // then failed declared-artifact-not-changed for bytes that had changed.
    const bytes = observedBytes({
      currentAttemptScope: baseline("src/a.ts", digest("a")),
      currentProofScope: baseline("src/a.ts", digest("b")),
      parserModifiedPaths: [],
      priorAttributedPaths: [],
    });
    expect(bytes.byteScope).toEqual({ kind: "accepted" });
    expect(bytes.attributedAttemptChangedPaths).toEqual([]);
    expect(bytes.taskBytesChangedOrUnobservable).toBe(false);
    // INV-DF1: the proof boundary predates the Task's production, so the
    // proof-scope change is task production the settlement must see — the
    // no-op parser path gains no ATTRIBUTION, but the cumulative paths and the
    // Oracle's filesModified still credit it.
    expect(bytes.cumulativeModifiedPaths).toEqual(["src/a.ts"]);
    expect(bytes.cumulativeProofArtifactChanges).toEqual(["src/a.ts"]);
  });

  it("credits committed production even when the child makes no edits (stale flow)", () => {
    const attempt = authority(1, "stale-flow-committed");
    // The population-time proof baseline predates the committed production; the
    // re-registered child makes no edits and its attempt scope never moves.
    const bytes = observedBytes({
      attemptBaseline: baseline("src/a.ts", digest("b")),
      currentAttemptScope: baseline("src/a.ts", digest("b")),
    });
    expect(bytes.byteScope).toEqual({ kind: "accepted" });
    expect(bytes.attributedAttemptChangedPaths).toEqual([]);
    expect(bytes.cumulativeModifiedPaths).toEqual(["src/a.ts"]);
    expect(bytes.cumulativeProofArtifactChanges).toEqual(["src/a.ts"]);

    const result = expectApplied(settleObservedImplementation(
      graph(pendingTask(attempt)),
      attempt,
      "2026-08-24T00:08:00.000Z" as never,
      completedEvidence,
      TRUSTED_LEDGER_ONLY_POLICY,
      bytes,
    ));
    expect(result.transition.kind).toBe("implemented");
    expect(result.state.tasks[0]).toMatchObject({
      status: "implemented",
      files_modified: ["src/a.ts"],
      proof: { state: "satisfied" },
    });
    expect(result.state.executing_tasks).toEqual([]);
  });

  it("property: proof credit is exactly the declared bytes changed from the first Task baseline", () => {
    fc.assert(fc.property(
      fc.boolean(),
      fc.boolean(),
      fc.subarray(["src/a.ts"]),
      fc.subarray(["src/a.ts"]),
      (attemptChanged, proofChanged, parserPaths, priorPaths) => {
        const bytes = observedBytes({
          currentAttemptScope: baseline("src/a.ts", digest(attemptChanged ? "b" : "a")),
          currentProofScope: baseline("src/a.ts", digest(proofChanged ? "b" : "a")),
          parserModifiedPaths: parserPaths,
          priorAttributedPaths: priorPaths,
        });
        expect(bytes.cumulativeProofArtifactChanges).toEqual(proofChanged ? ["src/a.ts"] : []);
        if (proofChanged) expect(bytes.cumulativeModifiedPaths).toContain("src/a.ts");
      },
    ));
  });

  it("retains a prior allowed attribution while refusing an additional no-op parser credit", () => {
    const bytes = observedBytes({
      currentAttemptScope: baseline("src/a.ts", digest("a")),
      currentProofScope: baseline("src/a.ts", digest("b")),
      parserModifiedPaths: ["src/a.ts"],
      priorAttributedPaths: ["src/a.ts"],
    });
    expect(bytes.cumulativeModifiedPaths).toEqual(["src/a.ts"]);
    expect(bytes.cumulativeProofArtifactChanges).toEqual(["src/a.ts"]);
  });

  it("classifies transcript paths outside the registered attempt scope as semantic failure", () => {
    const bytes = observedBytes({ parserModifiedPaths: ["foreign.ts"] });
    expect(bytes.byteScope).toEqual({
      kind: "out-of-scope-writes",
      paths: ["foreign.ts"],
    });
  });

  it("classifies malformed/mismatched baseline observations as infrastructure unavailable", () => {
    const bytes = observedBytes({ currentAttemptScope: [] });
    expect(bytes.byteScope).toMatchObject({ kind: "observation-unavailable" });
    expect(bytes.taskBytesChangedOrUnobservable).toBe(true);
    expect(bytes.invalidationBytesChanged).toBe(true);
  });

  it("refuses a hand-built observation at compile time: only the two constructors mint one", () => {
    const accepted = observedBytes({ parserModifiedPaths: [] });
    const foreign = observedBytes({ repositoryChangedPaths: ["src/foreign.ts"] });
    // @ts-expect-error a literal pairing an accepted scope with unresolved repository paths is not minted
    const forged: TaskLocalByteObservation = {
      byteScope: accepted.byteScope,
      attributedAttemptChangedPaths: [],
      attemptScopeChangedPaths: [],
      cumulativeModifiedPaths: [],
      cumulativeProofArtifactChanges: [],
      reopenScopeChangedPaths: [],
      taskBytesChangedOrUnobservable: false,
      unresolvedRepositoryPaths: foreign.unresolvedRepositoryPaths,
      invalidationBytesChanged: false,
    };
    void forged;
    expect(accepted.byteScope).toEqual({ kind: "accepted" });
    expect(foreign.unresolvedRepositoryPaths).toEqual(["src/foreign.ts"]);
    // What a minted observation holds instead: unresolved paths are written outside the scope.
    expect(foreign.byteScope.kind).toBe("out-of-scope-writes");
  });

  it("never turns sibling repository movement into Task attribution, proof, or invalidation", () => {
    const bytes = observedBytes({
      currentAttemptScope: baseline("src/a.ts", digest("a")),
      currentProofScope: baseline("src/a.ts", digest("a")),
      parserModifiedPaths: [],
      repositoryChangedPaths: ["src/sibling.ts"],
      siblingOwnedPaths: ["src/sibling.ts"],
    });
    expect(bytes.byteScope).toEqual({ kind: "accepted" });
    expect(bytes.attributedAttemptChangedPaths).toEqual([]);
    expect(bytes.cumulativeProofArtifactChanges).toEqual([]);
    expect(bytes.unresolvedRepositoryPaths).toEqual([]);
    expect(bytes.taskBytesChangedOrUnobservable).toBe(false);
    expect(bytes.invalidationBytesChanged).toBe(false);
  });

  it("carries every unowned repository delta even when the parser omits it", () => {
    const first = observedBytes({
      parserModifiedPaths: ["src/a.ts"],
      repositoryChangedPaths: ["src/foreign.ts", "src/sibling.ts"],
      siblingOwnedPaths: ["src/sibling.ts"],
    });
    expect(first.byteScope).toEqual({
      kind: "out-of-scope-writes",
      paths: ["src/foreign.ts"],
    });
    expect(first.unresolvedRepositoryPaths).toEqual(["src/foreign.ts"]);
    expect(first.invalidationBytesChanged).toBe(true);

    const persistent = observedBytes({
      parserModifiedPaths: [],
      repositoryChangedPaths: ["src/foreign.ts", "src/sibling.ts"],
      siblingOwnedPaths: ["src/sibling.ts"],
    });
    expect(persistent.byteScope).toEqual({
      kind: "out-of-scope-writes",
      paths: ["src/foreign.ts"],
    });
    expect(persistent.unresolvedRepositoryPaths).toEqual(["src/foreign.ts"]);
  });

  it("keeps a current Task-owned repository path local without granting parser attribution", () => {
    const scoped = [
      ...baseline("src/a.ts", digest("a")),
      ...baseline("src/foreign.ts", digest("f")),
    ];
    const bytes = observedBytes({
      attemptBaseline: scoped,
      currentAttemptScope: scoped,
      parserModifiedPaths: [],
      repositoryChangedPaths: ["src/foreign.ts", "src/sibling.ts"],
      siblingOwnedPaths: ["src/sibling.ts"],
    });
    expect(bytes.byteScope).toEqual({ kind: "accepted" });
    expect(bytes.attributedAttemptChangedPaths).toEqual([]);
    expect(bytes.unresolvedRepositoryPaths).toEqual([]);
  });

  it("accepts cleanup once foreign bytes return to the retained baseline", () => {
    const bytes = observedBytes({
      currentAttemptScope: baseline("src/a.ts", digest("a")),
      currentProofScope: baseline("src/a.ts", digest("a")),
      parserModifiedPaths: [],
      repositoryChangedPaths: ["src/sibling.ts"],
      siblingOwnedPaths: ["src/sibling.ts"],
    });
    expect(bytes.byteScope).toEqual({ kind: "accepted" });
    expect(bytes.attributedAttemptChangedPaths).toEqual([]);
    expect(bytes.unresolvedRepositoryPaths).toEqual([]);
    expect(bytes.invalidationBytesChanged).toBe(false);
  });

  it("scopes, attributes and proves a directory artifact through writes below it", () => {
    const scoped = [...baseline("src/a.ts", digest("a")), ...baseline("calibration/run", null)];
    const current = [...baseline("src/a.ts", digest("a")), ...baseline("calibration/run", digest("d"))];
    const bytes = observedBytes({
      attemptBaseline: scoped,
      currentAttemptScope: current,
      proofBaseline: scoped,
      currentProofScope: current,
      parserModifiedPaths: ["calibration/run/result.json"],
      repositoryChangedPaths: ["calibration/run/result.json", "calibration/runner.ts"],
    });
    expect(bytes.byteScope).toEqual({
      kind: "out-of-scope-writes",
      paths: ["calibration/runner.ts"],
    });
    expect(bytes.attributedAttemptChangedPaths).toEqual(["calibration/run"]);
    expect(bytes.cumulativeProofArtifactChanges).toEqual(["calibration/run"]);
    expect(bytes.unresolvedRepositoryPaths).toEqual(["calibration/runner.ts"]);
  });

  it("treats repository movement below a sibling-owned directory as inert", () => {
    const bytes = observedBytes({
      currentAttemptScope: baseline("src/a.ts", digest("a")),
      currentProofScope: baseline("src/a.ts", digest("a")),
      parserModifiedPaths: [],
      repositoryChangedPaths: ["calibration/run/result.json"],
      siblingOwnedPaths: ["calibration/run"],
    });
    expect(bytes.byteScope).toEqual({ kind: "accepted" });
    expect(bytes.attributedAttemptChangedPaths).toEqual([]);
    expect(bytes.unresolvedRepositoryPaths).toEqual([]);
  });

  it("fails raw parser paths outside Task scope even when a sibling owns them", () => {
    const bytes = observedBytes({
      parserModifiedPaths: ["src/sibling.ts"],
      repositoryChangedPaths: ["src/sibling.ts"],
      siblingOwnedPaths: ["src/sibling.ts"],
    });
    expect(bytes.byteScope).toEqual({
      kind: "out-of-scope-writes",
      paths: ["src/sibling.ts"],
    });
    expect(bytes.unresolvedRepositoryPaths).toEqual([]);
  });
});

describe("shared evidence preservation", () => {
  it("reads an absent new-test ADT as the canonical not-written observation", () => {
    const attempt = authority();
    const normalized = normalizeImplementationEvidence(
      pendingTask(attempt),
      { taskCompleted: true, contractTask: NO_CONTRACT_TASK_OBSERVATION, changedFileLint: { kind: "clean" }, },
      observedBytes(),
    );
    expect(normalized.newTests).toEqual({ kind: "not-written", written: false, evidence: "" });
  });

  it.each([
    ["trusted-fail", true, false, "trusted-fail"],
    ["trusted-pass", false, false, "trusted-pass"],
    ["trusted-pass", true, false, "untrusted"],
    ["trusted-pass", false, true, "untrusted"],
  ] as const)(
    "%s with bytesChanged=%s revalidation=%s resolves to %s",
    (trusted, bytesChanged, revalidation, expected) => {
      const attempt = authority();
      const task = pendingTask(attempt, {
        test_result: { verdict: trusted },
        test_evidence: "trusted history",
        ...(revalidation ? { revalidation_required: true } : {}),
      });
      const bytes = observedBytes({
        currentAttemptScope: baseline("src/a.ts", bytesChanged ? digest("b") : digest("a")),
      });
      const normalized = normalizeImplementationEvidence(task, {
        taskCompleted: true,
        contractTask: NO_CONTRACT_TASK_OBSERVATION, changedFileLint: { kind: "clean" },
        testResult: { verdict: "untrusted", passed: true, label: "fallback", provenance: "unverified" },
        testEvidence: "fallback",
      }, bytes);
      expect(normalized.testResult?.verdict).toBe(expected);
      expect(normalized.testEvidence).toBe(expected === "untrusted" ? "fallback" : "trusted history");
    },
  );

  it.each([
    ["untrusted", false, undefined],
    ["trusted-fail", true, "trusted-fail"],
    ["trusted-pass", false, "trusted-pass"],
    ["trusted-pass", true, undefined],
  ] as const)(
    "an attempt that observed no test result leaves stored %s (bytesChanged=%s) as %s",
    (stored, bytesChanged, expected) => {
      const attempt = authority();
      const task = pendingTask(attempt, {
        test_result: stored === "untrusted"
          ? { verdict: "untrusted", passed: true, label: "earlier attempt", provenance: "pi-structured" }
          : { verdict: stored },
        test_evidence: "earlier attempt",
      });
      const bytes = observedBytes({
        currentAttemptScope: baseline("src/a.ts", bytesChanged ? digest("b") : digest("a")),
      });
      const normalized = normalizeImplementationEvidence(task, completedEvidence, bytes);
      expect(normalized.testResult?.verdict).toBe(expected);
      expect(normalized.testEvidence).toBe(expected === undefined ? undefined : "earlier attempt");
    },
  );

  it("never carries an earlier attempt's untrusted result past a settlement that observed none", () => {
    const attempt = authority();
    const result = expectApplied(settleObservedImplementation(
      graph(pendingTask(attempt, {
        test_result: { verdict: "untrusted", passed: true, label: "earlier attempt", provenance: "pi-structured" },
        test_evidence: "earlier attempt",
      })),
      attempt,
      "2026-08-24T00:01:00.000Z" as never,
      completedEvidence,
      TRUSTED_LEDGER_ONLY_POLICY,
      observedBytes(),
    ));
    expect(result.state.tasks[0]?.test_result).toBeUndefined();
    expect(result.state.tasks[0]?.test_evidence).toBeUndefined();
  });
});

describe("exact transition application", () => {
  it("implements, appends one receipt, clears exact authority, invalidates review/spec/Wave, and recomputes projection", () => {
    const attempt = authority();
    const initial = graph(pendingTask(attempt, { review_status: "passed", review_generation: 4 }));
    const result = expectApplied(settleObservedImplementation(
      initial,
      attempt,
      "2026-08-24T00:01:00.000Z" as never,
      completedEvidence,
      TRUSTED_LEDGER_ONLY_POLICY,
      observedBytes(),
    ));
    expect(result.transition.kind).toBe("implemented");
    const task = result.state.tasks[0]!;
    expect(task).toMatchObject({
      status: "implemented",
      review_status: "pending",
      review_generation: 5,
      files_modified: ["src/a.ts"],
    });
    expect(task.active_implementation_attempt).toBeUndefined();
    expect(task.repository_baseline).toBeUndefined();
    expect(task).not.toHaveProperty("unresolved_repository_paths");
    expect(task.implementation_attempt_history).toHaveLength(1);
    expect(task.implementation_attempt_history?.[0]).toMatchObject({
      transition: "implemented",
      consumesSemanticAttempt: false,
    });
    expect(result.state.executing_tasks).toEqual([]);
    expect(result.state.spec_check).toBeUndefined();
    expect(result.state.wave_gates["1"]).toEqual({
      impl_complete: true,
      tests_passed: null,
      reviews_complete: false,
      blocked: false,
    });
  });

  it("re-derives Wave blocked from surviving critical review causes", () => {
    const attempt = authority(1, "critical-review-cause");
    const initial = graph(pendingTask(attempt, {
      critical_findings: ["still active"],
      review_status: "blocked",
    }));
    const result = expectApplied(settleObservedImplementation(
      initial,
      attempt,
      "2026-08-24T00:01:30.000Z" as never,
      completedEvidence,
      TRUSTED_LEDGER_ONLY_POLICY,
      observedBytes(),
    ));
    expect(result.state.spec_check).toBeUndefined();
    expect(result.state.wave_gates["1"]?.blocked).toBe(true);
  });

  it("records attempt-1 retry and attempt-2 escalation without dispatching either", () => {
    for (const semanticAttempt of [1, 2] as const) {
      const attempt = authority(semanticAttempt, `semantic-${semanticAttempt}`);
      const task = pendingTask(attempt, {
        proof: derivePendingTaskProof({ declaredArtifactExpectation: "changed", newTestsRequired: true, declaredArtifacts: ["src/a.ts"] }),
        new_tests_required: true,
      });
      const result = expectApplied(settleObservedImplementation(
        graph(task),
        attempt,
        `2026-08-24T00:02:0${semanticAttempt}.000Z` as never,
        {
          taskCompleted: true,
          testResult: { verdict: "trusted-fail" },
          testEvidence: "red",
          newTests: NEW_TEST_EVIDENCE_NOT_WRITTEN,
          contractTask: NO_CONTRACT_TASK_OBSERVATION, changedFileLint: { kind: "clean" },
        },
        TRUSTED_LEDGER_ONLY_POLICY,
        observedBytes(),
      ));
      expect(result.transition.kind).toBe(semanticAttempt === 1 ? "retry-required" : "escalation-required");
      expect(result.state.tasks[0]).toMatchObject({ status: "pending", proof: { state: "failed" } });
      expect(result.state.tasks[0]?.implementation_attempt_history?.[0]?.consumesSemanticAttempt).toBe(true);
      expect(result.state.executing_tasks).toEqual([]);
      expect(result.state.tasks[0]?.active_implementation_attempt).toBeUndefined();
      // Both semantic-failure arms retire the attempt's repository boundary:
      // the re-armed attempt freezes a fresh one at its own registration.
      expect(result.state.tasks[0]?.repository_baseline).toBeUndefined();
      expect(result.state.tasks[0]).not.toHaveProperty("unresolved_repository_paths");
      expect(result.state.tasks[0]).not.toHaveProperty("retry_request");
    }
  });

  it("implements a verify-only retry whose declared bytes an infrastructure-blocked attempt produced", () => {
    const attempt = authority(1, "verify-only-after-infrastructure-block");
    const result = expectApplied(settleObservedImplementation(
      graph(pendingTask(attempt, { attempt_artifact_baseline: baseline("src/a.ts", digest("b")) })),
      attempt,
      "2026-08-24T00:02:30.000Z" as never,
      completedEvidence,
      TRUSTED_LEDGER_ONLY_POLICY,
      observedBytes({
        attemptBaseline: baseline("src/a.ts", digest("b")),
        currentAttemptScope: baseline("src/a.ts", digest("b")),
        parserModifiedPaths: [],
      }),
    ));
    expect(result.transition.kind).toBe("implemented");
    expect(result.state.tasks[0]).toMatchObject({ status: "implemented", files_modified: ["src/a.ts"] });
  });

  it("keeps satisfied historical Proof pending+revalidation and retires the attempt boundary on retry", () => {
    const attempt = authority();
    const result = expectApplied(settleObservedImplementation(
      graph(pendingTask(attempt)),
      attempt,
      "2026-08-24T00:03:00.000Z" as never,
      completedEvidence,
      TRUSTED_LEDGER_ONLY_POLICY,
      observedBytes({
        parserModifiedPaths: ["src/a.ts", "foreign.ts"],
        repositoryChangedPaths: ["foreign.ts", "sibling.ts"],
        siblingOwnedPaths: ["sibling.ts"],
      }),
    ));
    expect(result.transition.kind).toBe("retry-required");
    expect(result.state.tasks[0]).toMatchObject({
      status: "pending",
      proof: { state: "satisfied" },
      revalidation_required: true,
    });
    // The unowned foreign delta observed DURING the attempt still invalidates
    // its review; only the boundary and its diagnostics retire with the
    // attempt, so the re-armed attempt freezes a fresh repository boundary.
    expect(result.state.tasks[0]).toMatchObject({ review_status: "pending", review_generation: 1 });
    expect(result.state.tasks[0]?.repository_baseline).toBeUndefined();
    expect(result.state.tasks[0]).not.toHaveProperty("unresolved_repository_paths");
    expect(result.state.tasks[0]?.attempt_repository_baseline).toBeUndefined();
  });

  it("infrastructure settlement after exact byte observation retires the attempt boundary", () => {
    const attempt = authority(1, "infrastructure-unowned-path");
    const bytes = observedBytes({
      parserModifiedPaths: [],
      repositoryChangedPaths: ["foreign.ts", "sibling.ts"],
      siblingOwnedPaths: ["sibling.ts"],
    });
    const result = settleEnvironmentFault(
      graph(pendingTask(attempt)),
      attempt,
      "2026-08-24T00:03:30.000Z" as never,
      "new-test observation failed",
      bytes,
    );
    expect(result.kind).toBe("applied");
    if (result.kind !== "applied") return;
    // Newly discovered unowned paths invalidate this attempt (the settlement
    // diagnostics carry them) but retire WITH the attempt: they are evidence
    // against this attempt's boundary, not a durable carry into the next one.
    expect(result.state.tasks[0]).toMatchObject({
      repository_baseline: undefined,
      failure_reason: expect.stringContaining("infrastructure-blocked"),
    });
  });

  it("infrastructure settlement appends a non-consuming receipt, preserves history evidence, and releases exact authority", () => {
    const attempt = authority();
    const initial = graph(pendingTask(attempt, {
      test_result: { verdict: "trusted-pass" },
      test_evidence: "historical pass",
      files_modified: ["src/a.ts"],
    }));
    const result = settleEnvironmentFault(
      initial,
      attempt,
      "2026-08-24T00:04:00.000Z" as never,
      "transcript unreadable",
    );
    expect(result.kind).toBe("applied");
    if (result.kind !== "applied") return;
    expect(result.transition.kind).toBe("infrastructure-blocked");
    expect(result.state.tasks[0]).toMatchObject({
      status: "pending",
      revalidation_required: true,
      test_result: { verdict: "trusted-pass" },
      test_evidence: "historical pass",
      files_modified: ["src/a.ts"],
    });
    expect(result.state.tasks[0]?.implementation_attempt_history?.[0]).toMatchObject({
      transition: "infrastructure-blocked",
      consumesSemanticAttempt: false,
    });
    // The retired boundary leaves no unresolved-path carry behind.
    expect(result.state.tasks[0]).not.toHaveProperty("unresolved_repository_paths");
    expect(result.state.tasks[0]?.repository_baseline).toBeUndefined();
    expect(result.state.executing_tasks).toEqual([]);
  });

  it("refuses a transition receipt minted for a different authority", () => {
    const old = authority(1, "transition-old");
    const replacement = authority(1, "transition-new");
    const oldTransition = expectApplied(settleObservedImplementation(
      graph(pendingTask(old)),
      old,
      "2026-08-24T00:04:30.000Z" as never,
      completedEvidence,
      TRUSTED_LEDGER_ONLY_POLICY,
      observedBytes(),
    )).transition;
    const current = graph(pendingTask(replacement));
    const applied = applyImplementationCompletionTransition(
      current,
      replacement,
      oldTransition,
      { bytes: observedBytes() },
    );
    expect(applied).toMatchObject({ kind: "ignored", reason: "stale" });
    expect(applied.state).toBe(current);
  });

  it("preserves a newer reservation when a late result arrives", () => {
    const old = authority(1, "old-result");
    const replacement = authority(1, "new-reservation");
    const initial = graph(pendingTask(replacement));
    const result = settleEnvironmentFault(
      initial,
      old,
      "2026-08-24T00:05:00.000Z" as never,
      "late failed process",
    );
    expect(result).toMatchObject({ kind: "ignored", reason: "stale" });
    expect(result.state).toBe(initial);
  });

  it("is idempotent for a duplicate result", () => {
    const attempt = authority();
    const first = expectApplied(settleObservedImplementation(
      graph(pendingTask(attempt)),
      attempt,
      "2026-08-24T00:06:00.000Z" as never,
      completedEvidence,
      TRUSTED_LEDGER_ONLY_POLICY,
      observedBytes(),
    ));
    const duplicate = settleObservedImplementation(
      first.state,
      attempt,
      "2026-08-24T00:06:00.000Z" as never,
      completedEvidence,
      TRUSTED_LEDGER_ONLY_POLICY,
      observedBytes(),
    );
    expect(duplicate).toMatchObject({ kind: "ignored", reason: "duplicate" });
    expect(duplicate.state).toBe(first.state);
  });

  it("property: a byte-scope settlement names the first ten offending paths and counts the rest", () => {
    fc.assert(fc.property(fc.integer({ min: 1, max: 25 }), (count) => {
      const attempt = authority(1, `scope-description-${count}`);
      const foreign = Array.from({ length: count }, (_, index) => `foreign/${String(index).padStart(2, "0")}.ts`);
      const result = expectApplied(settleObservedImplementation(
        graph(pendingTask(attempt)),
        attempt,
        "2026-08-24T00:03:45.000Z" as never,
        completedEvidence,
        TRUSTED_LEDGER_ONLY_POLICY,
        observedBytes({ parserModifiedPaths: ["src/a.ts", ...foreign] }),
      ));
      const named = foreign.slice(0, NAMED_SCOPE_VIOLATION_PATHS).join(", ");
      const rest = count > NAMED_SCOPE_VIOLATION_PATHS ? ` and ${count - NAMED_SCOPE_VIOLATION_PATHS} more` : "";
      const expected = `retry-required: task-byte-scope-violation (outside the declared files: ${named}${rest})`;
      expect(result.transition.kind).toBe("retry-required");
      expect(describeSettlement(result.transition)).toBe(expected);
      expect(result.state.tasks[0]?.failure_reason).toBe(expected);
    }));
  });

  it("describes a proof failure by its kind alone, exactly as failure_reason records it", () => {
    const attempt = authority(1, "proof-description");
    const result = expectApplied(settleObservedImplementation(
      graph(pendingTask(attempt, {
        proof: derivePendingTaskProof({ declaredArtifactExpectation: "changed", newTestsRequired: true, declaredArtifacts: ["src/a.ts"] }),
        new_tests_required: true,
      })),
      attempt,
      "2026-08-24T00:03:50.000Z" as never,
      {
        taskCompleted: true, testResult: { verdict: "trusted-fail" }, testEvidence: "red", newTests: NEW_TEST_EVIDENCE_NOT_WRITTEN,
        contractTask: NO_CONTRACT_TASK_OBSERVATION, changedFileLint: { kind: "clean" },
      },
      TRUSTED_LEDGER_ONLY_POLICY,
      observedBytes(),
    ));
    expect(describeSettlement(result.transition)).toBe("retry-required: regression-tests-failed, new-tests-not-observed");
    expect(result.state.tasks[0]?.failure_reason).toBe(describeSettlement(result.transition));
  });

  it("names each infrastructure failure's own reason, so a blocked settlement explains itself", () => {
    const attempt = authority(1, "infrastructure-distinct-reasons");
    const result = expectApplied(settleEnvironmentFault(
      graph(pendingTask(attempt)),
      attempt,
      "2026-08-24T00:03:59.000Z" as never,
      "Claude JSONL transcript record 16.message.role must be user or assistant",
      observedBytes({ currentAttemptScope: [] }),
    ));
    const description = describeSettlement(result.transition);
    expect(description).toMatch(
      /^infrastructure-blocked: implementation-observation-unavailable \(transcript-unavailable: Claude JSONL transcript record 16\.message\.role must be user or assistant\), task-byte-scope-unavailable \(.+\); environment block 1 of 3 on semantic attempt 1$/,
    );
    expect(result.state.tasks[0]?.failure_reason).toBe(description);
  });

  it("property: an infrastructure description bounds every reason it names", () => {
    fc.assert(fc.property(fc.string({ minLength: 1, maxLength: 5_000 }).filter((reason) => reason.trim() !== ""), (reason) => {
      const attempt = authority(1, "infrastructure-bounded-reason");
      const result = expectApplied(settleEnvironmentFault(
        graph(pendingTask(attempt)),
        attempt,
        "2026-08-24T00:03:59.500Z" as never,
        reason,
      ));
      const description = describeSettlement(result.transition);
      expect(description.startsWith("infrastructure-blocked: implementation-observation-unavailable (")).toBe(true);
      expect(description.length).toBeLessThanOrEqual(
        "infrastructure-blocked: ".length + 2 * (INFRASTRUCTURE_REASON_LIMIT + 64) + "; environment block 1 of 3 on semantic attempt 1".length,
      );
    }), { numRuns: 50 });
  });

  it("describes implemented and infrastructure settlements by kind, the latter with its failure kinds", () => {
    const attempt = authority(1, "kind-description");
    const implemented = expectApplied(settleObservedImplementation(
      graph(pendingTask(attempt)),
      attempt,
      "2026-08-24T00:03:55.000Z" as never,
      completedEvidence,
      TRUSTED_LEDGER_ONLY_POLICY,
      observedBytes(),
    ));
    expect(describeSettlement(implemented.transition)).toBe("implemented");

    const blocked = authority(1, "infrastructure-description");
    const infrastructure = expectApplied(settleEnvironmentFault(
      graph(pendingTask(blocked)),
      blocked,
      "2026-08-24T00:03:58.000Z" as never,
      "transcript unreadable",
    ));
    // The default byte-scope fault repeats the observation's, so it is named once.
    expect(describeSettlement(infrastructure.transition)).toBe(
      "infrastructure-blocked: implementation-observation-unavailable (transcript-unavailable: transcript unreadable), " +
      "task-byte-scope-unavailable; environment block 1 of 3 on semantic attempt 1",
    );
    expect(infrastructure.state.tasks[0]?.failure_reason).toBe(describeSettlement(infrastructure.transition));
  });

  it("property: infrastructure receipts never consume a semantic attempt", () => {
    fc.assert(fc.property(fc.constantFrom(1 as const, 2 as const), (semanticAttempt) => {
      const attempt = authority(semanticAttempt, `infra-property-${semanticAttempt}`);
      const result = settleEnvironmentFault(
        graph(pendingTask(attempt)),
        attempt,
        `2026-08-24T00:07:0${semanticAttempt}.000Z` as never,
        "infrastructure unavailable",
      );
      expect(result.kind).toBe("applied");
      if (result.kind === "applied") {
        expect(result.transition.kind).toBe("infrastructure-blocked");
        expect(result.transition.receipt.consumesSemanticAttempt).toBe(false);
      }
    }));
  });
});

describe("attempt faults (ADR-0130)", () => {
  const PROTOCOL_2 = { implementation_retry_protocol: 2, implementation_retry_history_start: 0 } as const;

  it("an agent fault consumes semantic attempt 1, keeps the stored Proof and evidence, and owes revalidation", () => {
    const attempt = authority(1, "agent-fault-attempt-1");
    const initial = graph(pendingTask(attempt, {
      test_result: { verdict: "trusted-pass" },
      test_evidence: "historical pass",
      files_modified: ["src/a.ts"],
    }));
    const fault = agentFault("unsafe-write-path", "transcript files_modified[0]: ../outside.ts leaves the repository");
    const result = expectApplied(settleAttemptFault(initial, attempt, "2026-08-24T00:08:00.000Z" as never, fault));
    expect(result.transition).toMatchObject({ kind: "retry-required", basis: "agent-fault", fault });
    expect(result.transition.receipt).toMatchObject({
      transition: "retry-required",
      consumesSemanticAttempt: true,
      failureKinds: [`agent-fault:unsafe-write-path: ${fault.detail}`],
    });
    expect(describeSettlement(result.transition))
      .toBe(`retry-required: agent-fault (unsafe-write-path: ${fault.detail})`);
    expect(result.state.tasks[0]).toMatchObject({
      status: "pending",
      proof: initial.tasks[0]!.proof,
      revalidation_required: true,
      retry_count: 1,
      test_result: { verdict: "trusted-pass" },
      test_evidence: "historical pass",
      files_modified: ["src/a.ts"],
      failure_reason: describeSettlement(result.transition),
    });
    expect(result.state.executing_tasks).toEqual([]);
  });

  it("an agent fault on semantic attempt 2 escalates on the lineage machine", () => {
    const first = authority(1, "agent-fault-lineage-1");
    const fault = agentFault("malformed-tool-call", "messages[3].content[0].arguments must be an object");
    const retried = expectApplied(settleAttemptFault(graph(pendingTask(first, PROTOCOL_2)), first, "2026-08-24T00:09:00.000Z" as never, fault));
    const second = authority(2, "agent-fault-lineage-2");
    const reserved: TaskGraph = {
      ...retried.state,
      executing_tasks: ["T1"],
      tasks: retried.state.tasks.map((task) => ({ ...task, active_implementation_attempt: second, reserved_at: second.reservedAt })),
    };
    const escalated = expectApplied(settleAttemptFault(reserved, second, "2026-08-24T00:10:00.000Z" as never, fault));
    expect(escalated.transition).toMatchObject({ kind: "escalation-required", basis: "agent-fault" });
    expect(deriveImplementationRetryDisposition(escalated.state.tasks[0]!, undefined))
      .toMatchObject({ kind: "escalated", cause: "semantic-attempts-exhausted" });
  });

  it("an environment fault's third consecutive block reaches the cap and the description says the Task escalated", () => {
    let state = graph(pendingTask(authority(1, "cap-0"), PROTOCOL_2));
    const fault = environmentFault("evidence-ledger-unreadable", "ledger line 4 is corrupt");
    const descriptions: string[] = [];
    for (const index of [0, 1, 2]) {
      const attempt = authority(1, `cap-${index}`);
      const reserved: TaskGraph = {
        ...state,
        executing_tasks: ["T1"],
        tasks: state.tasks.map((task) => ({ ...task, active_implementation_attempt: attempt, reserved_at: attempt.reservedAt })),
      };
      const applied = expectApplied(settleAttemptFault(reserved, attempt, `2026-08-24T00:1${index}:30.000Z` as never, fault));
      descriptions.push(describeSettlement(applied.transition));
      state = applied.state;
    }
    expect(descriptions[0]).toContain("environment block 1 of 3 on semantic attempt 1");
    expect(descriptions[1]).toContain("environment block 2 of 3 on semantic attempt 1");
    expect(descriptions[2]).toMatch(/environment block 3 of 3 on semantic attempt 1: the Environment Block Cap is reached and the Task is escalated at terminal receipt /);
    const disposition = deriveImplementationRetryDisposition(state.tasks[0]!, undefined);
    expect(disposition).toMatchObject({ kind: "escalated", cause: "environment-blocks-exhausted" });
    expect(authorizeImplementationSpawn(state.tasks[0]!, "implement T1", undefined)).toMatchObject({
      ok: false,
      error: expect.stringContaining("reached the Environment Block Cap (3 consecutive environment blocks on one semantic attempt)"),
    });
  });

  it("an environment fault without bytes settles exactly as an environment block on the same fault's unavailable observation", () => {
    const attempt = authority(1, "environment-default-bytes");
    const initial = graph(pendingTask(attempt, PROTOCOL_2));
    const fault = environmentFault("evidence-ledger-unreadable", "ledger line 4 is corrupt");
    const observedAt = "2026-08-24T00:20:00.000Z" as never;
    expect(settleAttemptFault(initial, attempt, observedAt, fault))
      .toEqual({ ...settleEnvironmentBlock(initial, attempt, observedAt, fault, unavailableTaskLocalByteObservation(fault)), reports: NO_REPORTS });
  });

  it("environmentBlockDetail names each distinct environment fault behind a block, and nothing for any other application", () => {
    const attempt = authority(1, "block-detail");
    const initial = graph(pendingTask(attempt, PROTOCOL_2));
    const fault = environmentFault("evidence-ledger-unreadable", "ledger line 4 is corrupt");
    // The default byte observation restates the same fault: named once.
    expect(environmentBlockDetail(settleAttemptFault(initial, attempt, "2026-08-24T00:21:00.000Z" as never, fault)))
      .toBe("ledger line 4 is corrupt");
    const other = environmentFault("byte-observation-unavailable", "worktree unreadable");
    expect(environmentBlockDetail(settleEnvironmentBlock(
      initial, attempt, "2026-08-24T00:21:30.000Z" as never, fault, unavailableTaskLocalByteObservation(other),
    ))).toBe("ledger line 4 is corrupt; worktree unreadable");
    const agent = agentFault("unsafe-write-path", "files[0]: ../outside.ts leaves the repository");
    expect(environmentBlockDetail(settleAttemptFault(initial, attempt, "2026-08-24T00:22:00.000Z" as never, agent))).toBeNull();
    const implemented = settleObservedImplementation(
      initial, attempt, "2026-08-24T00:22:30.000Z" as never, completedEvidence, TRUSTED_LEDGER_ONLY_POLICY, observedBytes(),
    );
    expect(environmentBlockDetail(implemented)).toBeNull();
  });
});

describe("engine skeleton bytes are no implementer write (FR-012)", () => {
  const ENGINE = digest("e");
  const record = (path: string): SkeletonRecord => ({
    path,
    contract: "CT-1",
    language: "typescript",
    origin: "spawn",
    engineSha256: ENGINE,
    typesSha256: digest("t"),
    stale: null,
  });
  /** The engine's records at `paths`, each observed holding `currentDigest`
   *  (`null`: no regular file there now). */
  const engineAt = (currentDigest: string | null, ...paths: readonly string[]): EngineSkeletonObservation =>
    paths.map((path) => ({ record: record(path), currentDigest }));
  /** The engine wrote `src/a.ts` before the attempt baselines; the first Task
   *  baseline still predates it. */
  const skeletonBytes = (current: string | null, overrides: Partial<Parameters<typeof buildTaskLocalByteObservation>[0]> = {}) =>
    observedBytes({
      attemptBaseline: baseline("src/a.ts", ENGINE),
      currentAttemptScope: baseline("src/a.ts", current),
      proofBaseline: baseline("src/a.ts", null),
      currentProofScope: baseline("src/a.ts", current),
      parserModifiedPaths: [],
      engineSkeletons: engineAt(current, "src/a.ts"),
      ...overrides,
    });

  it("AS-015: an untouched engine skeleton never counts as changed and never enters the attempt-scope delta", () => {
    const bytes = skeletonBytes(ENGINE);
    expect(bytes.cumulativeProofArtifactChanges).toEqual([]);
    expect(bytes.cumulativeModifiedPaths).toEqual([]);
    expect(bytes.attemptScopeChangedPaths).toEqual([]);
    expect(bytes.byteScope).toEqual({ kind: "accepted" });
    expect(bytes.attributedAttemptChangedPaths).toEqual([]);
  });

  it("AS-015: without the recorded engine digest the same bytes are the Task's own production", () => {
    const bytes = skeletonBytes(ENGINE, { engineSkeletons: NO_ENGINE_SKELETONS });
    expect(bytes.cumulativeProofArtifactChanges).toEqual(["src/a.ts"]);
    expect(bytes.cumulativeModifiedPaths).toEqual(["src/a.ts"]);
  });

  it("FR-012: implementing the skeleton is the implementer's write", () => {
    const bytes = skeletonBytes(digest("f"), { parserModifiedPaths: ["src/a.ts"] });
    expect(bytes.cumulativeProofArtifactChanges).toEqual(["src/a.ts"]);
    expect(bytes.cumulativeModifiedPaths).toEqual(["src/a.ts"]);
    expect(bytes.byteScope).toEqual({ kind: "accepted" });
    expect(bytes.attributedAttemptChangedPaths).toEqual(["src/a.ts"]);
  });

  it("FR-012: deleting the skeleton is the implementer's write too", () => {
    const bytes = skeletonBytes(null, { parserModifiedPaths: ["src/a.ts"], proofBaseline: baseline("src/a.ts", digest("a")) });
    expect(bytes.cumulativeProofArtifactChanges).toEqual(["src/a.ts"]);
  });

  it("FR-012: a repository-changed path still holding a recorded engine digest stays out of the out-of-scope set", () => {
    const stub = observedBytes({
      repositoryChangedPaths: ["src/stub.ts"],
      engineSkeletons: engineAt(ENGINE, "src/stub.ts"),
    });
    expect(stub.byteScope).toEqual({ kind: "accepted" });
    expect(stub.attributedAttemptChangedPaths).toEqual(["src/a.ts"]);
    expect(stub.unresolvedRepositoryPaths).toEqual([]);

    const edited = observedBytes({
      repositoryChangedPaths: ["src/stub.ts"],
      engineSkeletons: engineAt(digest("f"), "src/stub.ts"),
    });
    expect(edited.byteScope).toEqual({ kind: "out-of-scope-writes", paths: ["src/stub.ts"] });
    expect(edited.unresolvedRepositoryPaths).toEqual(["src/stub.ts"]);

    const removed = observedBytes({
      repositoryChangedPaths: ["src/stub.ts"],
      engineSkeletons: engineAt(null, "src/stub.ts"),
    });
    expect(removed.unresolvedRepositoryPaths).toEqual(["src/stub.ts"]);

    const unrecorded = observedBytes({
      repositoryChangedPaths: ["src/stub.ts"],
      engineSkeletons: NO_ENGINE_SKELETONS,
    });
    expect(unrecorded.unresolvedRepositoryPaths).toEqual(["src/stub.ts"]);
  });

  it("matches recorded engine paths through the plan-path rule", () => {
    const bytes = skeletonBytes(ENGINE, {
      engineSkeletons: engineAt(ENGINE, "./src/a.ts", "./src/stub.ts"),
      repositoryChangedPaths: ["src/stub.ts"],
    });
    expect(bytes.cumulativeProofArtifactChanges).toEqual([]);
    expect(bytes.unresolvedRepositoryPaths).toEqual([]);
  });
});

describe("contract conformance at settlement (AD-5, FR-021)", () => {
  const UNIMPLEMENTED: ConformanceViolation = { subject: "priceOrder", reason: "still-unimplemented", remedy: null };
  const RELISTED: ConformanceViolation = {
    subject: "OrderState",
    reason: "re-lists-frozen-variants",
    remedy: "LegacyState re-lists the variants of the frozen union OrderState",
  };
  const violated = (violations: readonly [ConformanceViolation, ...ConformanceViolation[]]): ContractConformance =>
    ({ kind: "judged", violations: new Map([["src/a.ts", violations]]) });
  const retryTask = (attempt: ImplementationAttemptAuthority) =>
    pendingTask(attempt, { implementation_retry_protocol: 2, implementation_retry_history_start: 0 });

  it("FR-021: a violated contract refuses completion through declared-artifact-contract-violated, listing every violation", () => {
    const attempt = authority(1, "contract-violated");
    const result = expectApplied(settleObservedImplementation(
      graph(retryTask(attempt)),
      attempt,
      "2026-08-24T00:05:00.000Z" as never,
      { ...completedEvidence, contractTask: { ...NO_CONTRACT_TASK_OBSERVATION, conformance: violated([UNIMPLEMENTED, RELISTED]) } },
      TRUSTED_LEDGER_ONLY_POLICY,
      observedBytes(),
    ));
    expect(result.transition.kind).toBe("retry-required");
    const task = result.state.tasks[0]!;
    expect(task.proof?.state === "failed" ? task.proof.failures : []).toEqual([
      { kind: "declared-artifact-contract-violated", artifact: "src/a.ts", violations: [UNIMPLEMENTED, RELISTED] },
    ]);
    expect(task.failure_reason).toBe("retry-required: declared-artifact-contract-violated");
    const [kind, ...rest] = task.implementation_attempt_history?.[0]?.failureKinds ?? [];
    expect(rest).toEqual([]);
    expect(parseContractViolatedFailureKind(kind ?? "")).toEqual({
      ok: true,
      value: { artifact: "src/a.ts", shown: [UNIMPLEMENTED, RELISTED], omitted: 0 },
    });
  });

  it("FR-021: the semantic retry appendix lists every violation of the refused attempt", () => {
    const attempt = authority(1, "contract-retry-appendix");
    const result = expectApplied(settleObservedImplementation(
      graph(retryTask(attempt)),
      attempt,
      "2026-08-24T00:05:01.000Z" as never,
      { ...completedEvidence, contractTask: { ...NO_CONTRACT_TASK_OBSERVATION, conformance: violated([UNIMPLEMENTED, RELISTED]) } },
      TRUSTED_LEDGER_ONLY_POLICY,
      observedBytes(),
    ));
    const retried = result.state.tasks[0]!;
    const disposition = deriveImplementationRetryDisposition(retried, undefined);
    expect(disposition.kind).toBe("retry");
    if (disposition.kind !== "retry") return;
    const [contextLine, ...violationLines] = disposition.promptAppendix.split("\n");
    expect(contextLine?.startsWith("LOOM_IMPLEMENTATION_RETRY_CONTEXT: {")).toBe(true);
    expect(violationLines).toEqual([
      "Declared-artifact contract violations (declared-artifact-contract-violated) the previous attempt left; " +
        "fix every one before completing:",
      "src/a.ts:",
      "  - priceOrder: still-unimplemented",
      "  - OrderState: re-lists-frozen-variants — LegacyState re-lists the variants of the frozen union OrderState",
    ]);
    // The spawn gate admits the exact appendix and refuses one stripped of its violations.
    expect(authorizeImplementationSpawn(retried, `Task ID: T1\n${disposition.promptAppendix}`, undefined))
      .toMatchObject({ ok: true, kind: "retry" });
    expect(authorizeImplementationSpawn(retried, `Task ID: T1\n${contextLine}`, undefined)).toMatchObject({ ok: false });
  });

  it("bounds an over-long violation list in its failure kind, naming how many it leaves out", () => {
    const attempt = authority(1, "contract-violated-bounded");
    const many = Array.from({ length: 400 }, (_, index): ConformanceViolation => ({
      subject: `export${index}`,
      reason: "deleted",
      remedy: null,
    }));
    const result = expectApplied(settleObservedImplementation(
      graph(retryTask(attempt)),
      attempt,
      "2026-08-24T00:05:02.000Z" as never,
      { ...completedEvidence, contractTask: { ...NO_CONTRACT_TASK_OBSERVATION, conformance: violated(many as unknown as readonly [ConformanceViolation, ...ConformanceViolation[]]) } },
      TRUSTED_LEDGER_ONLY_POLICY,
      observedBytes(),
    ));
    const [kind] = result.state.tasks[0]?.implementation_attempt_history?.[0]?.failureKinds ?? [];
    expect(kind?.length).toBeLessThanOrEqual(4_096);
    const decoded = parseContractViolatedFailureKind(kind ?? "");
    if (!decoded.ok) throw new Error(decoded.errors.join("; "));
    expect(decoded.value.shown[0]).toEqual({ subject: "export0", reason: "deleted", remedy: null });
    expect(decoded.value.omitted).toBeGreaterThan(0);
    expect(decoded.value.shown.length + decoded.value.omitted).toBe(400);
    const disposition = deriveImplementationRetryDisposition(result.state.tasks[0]!, undefined);
    expect(disposition.kind === "retry" ? disposition.promptAppendix : "")
      .toContain(`  - and ${decoded.value.omitted} more violations not shown`);
    // The stored Proof still carries every violation.
    const proof = result.state.tasks[0]?.proof;
    expect(proof?.state === "failed" ? proof.failures[0] : undefined).toMatchObject({ violations: many });
  });

  it("ADR-0104: a contract writer whose re-frozen file is byte-identical settles implemented, its evidence held for the freeze", () => {
    const attempt = authority(1, "contract-writer-refreeze");
    const unchanged = observedBytes({
      currentAttemptScope: baseline("src/a.ts", digest("a")),
      currentProofScope: baseline("src/a.ts", digest("a")),
      parserModifiedPaths: [],
    });
    const settle = (contractTask: ContractTaskObservation) => expectApplied(settleObservedImplementation(
      graph(retryTask(attempt)),
      attempt,
      "2026-08-24T00:05:04.000Z" as never,
      { ...completedEvidence, contractTask },
      TRUSTED_LEDGER_ONLY_POLICY,
      unchanged,
    ));

    const held = settle({ ...NO_CONTRACT_TASK_OBSERVATION, heldForFreeze: [{ artifact: "src/a.ts", contract: "CT-1" }] });
    expect(held.transition.kind).toBe("implemented");
    expect(held.state.tasks[0]?.proof).toMatchObject({
      state: "satisfied",
      evidence: [
        { kind: "task-completed" },
        { kind: "declared-artifact-changed", artifact: "src/a.ts", basis: { kind: "held-for-freeze", contract: "CT-1" } },
      ],
    });
    expect(settle(NO_CONTRACT_TASK_OBSERVATION).state.tasks[0]?.failure_reason).toBe("retry-required: declared-artifact-not-changed");
  });

  it("AS-037: a not-owed observation settles exactly as before", () => {
    const attempt = authority(1, "contract-not-owed");
    const result = expectApplied(settleObservedImplementation(
      graph(retryTask(attempt)),
      attempt,
      "2026-08-24T00:05:03.000Z" as never,
      completedEvidence,
      TRUSTED_LEDGER_ONLY_POLICY,
      observedBytes(),
    ));
    expect(result.transition.kind).toBe("implemented");
  });
});

describe("a coupled file set owes one change (ADR-0137)", () => {
  const MANIFEST = "package.json";
  const LOCKFILE = "bun.lock";
  const scope = (manifest: string, lockfile: string) => [...baseline(MANIFEST, manifest), ...baseline(LOCKFILE, lockfile)];
  const pairAuthority = (semanticAttempt: 1 | 2, reservationId: string): ImplementationAttemptAuthority => {
    const created = createImplementationAttemptAuthority({
      taskId: "T1",
      wave: 1,
      semanticAttempt,
      reservationId,
      headSha: "a".repeat(40),
      reservedAt: `2026-08-24T00:00:0${semanticAttempt}.000Z`,
      taskScopeBaseline: scope(digest("c"), digest("d")),
      dirtySetBaseline: [],
    });
    if (!created.ok) throw new Error(created.error.errors.join("; "));
    return created.value;
  };
  const pairTask = (
    attempt: ImplementationAttemptAuthority,
    proof: PendingTaskProof | FailedTaskProof = derivePendingTaskProof({
      declaredArtifactExpectation: "changed", newTestsRequired: false, declaredArtifacts: [MANIFEST, LOCKFILE],
    }),
  ) => pendingTask(attempt, {
    file_list: [MANIFEST, LOCKFILE],
    proof,
    attempt_artifact_baseline: scope(digest("c"), digest("d")),
    artifact_baseline: scope(digest("c"), digest("d")),
    implementation_retry_protocol: 2,
    implementation_retry_history_start: 0,
  });
  /** The attempt's bytes: the manifest edited (a new script), the lockfile byte-identical. */
  const scriptOnlyEdit = observedBytes({
    attemptBaseline: scope(digest("c"), digest("d")),
    currentAttemptScope: scope(digest("e"), digest("d")),
    proofBaseline: scope(digest("c"), digest("d")),
    currentProofScope: scope(digest("e"), digest("d")),
    parserModifiedPaths: [MANIFEST],
  });
  const settle = (task: Task, attempt: ImplementationAttemptAuthority) => expectApplied(settleObservedImplementation(
    graph(task),
    attempt,
    "2026-08-24T00:05:05.000Z" as never,
    completedEvidence,
    TRUSTED_LEDGER_ONLY_POLICY,
    scriptOnlyEdit,
  ));

  it("a script-only manifest edit settles implemented, its unchanged lockfile satisfied by the manifest's change", () => {
    const attempt = pairAuthority(1, "coupled-script-only");
    const result = settle(pairTask(attempt), attempt);
    expect(result.transition.kind).toBe("implemented");
    expect(result.state.tasks[0]?.proof).toMatchObject({
      state: "satisfied",
      evidence: [
        { kind: "task-completed" },
        { kind: "declared-artifact-changed", artifact: MANIFEST },
        { kind: "declared-artifact-changed", artifact: LOCKFILE, basis: { kind: "coupled-set-changed", changed: MANIFEST } },
      ],
    });
  });

  it("the retry of an attempt that failed declared-artifact-not-changed on the lockfile settles implemented", () => {
    // Attempt 1 settled before ADR-0137: the manifest changed, the lockfile failed as not changed.
    const notChanged = { kind: "declared-artifact-not-changed" as const, artifact: LOCKFILE };
    const stored = parseTaskProof({
      state: "failed",
      obligations: [
        { kind: "task-completed" },
        { kind: "declared-artifact-changed", artifact: MANIFEST },
        { kind: "declared-artifact-changed", artifact: LOCKFILE },
      ],
      results: [
        { state: "satisfied", obligation: { kind: "task-completed" }, evidence: { kind: "task-completed" } },
        {
          state: "satisfied",
          obligation: { kind: "declared-artifact-changed", artifact: MANIFEST },
          evidence: { kind: "declared-artifact-changed", artifact: MANIFEST },
        },
        { state: "failed", obligation: { kind: "declared-artifact-changed", artifact: LOCKFILE }, failure: notChanged },
      ],
      failures: [notChanged],
    });
    if (!stored.ok || stored.value.state !== "failed") throw new Error(stored.ok ? stored.value.state : stored.errors.join("; "));
    const retry = pairAuthority(2, "coupled-retry");
    const result = settle(pairTask(retry, stored.value), retry);
    expect(result.transition.kind).toBe("implemented");
    expect(result.state.tasks[0]?.proof.state).toBe("satisfied");
  });
});

describe("isWaveComplete — the wave-completion predicate shared by engine and pi (round-16)", () => {
  const waveTask = (id: string, wave: number, status: "pending" | "failed" | "implemented" | "completed"): Task =>
    taskFixture({ id, description: "impl", agent: "code-implementer-agent", wave, status, depends_on: [] });
  const waveGraph = (tasks: readonly Task[]): TaskGraph => ({
    current_phase: "execute",
    verification_manifest: preI6DefaultVerificationManifest(),
    phase_artifacts: {},
    skipped_phases: [],
    spec_file: null,
    plan_file: null,
    current_wave: 1,
    tasks: [...tasks],
    wave_gates: {},
  });

  it("complete when every wave task is implemented or completed", () => {
    const state = waveGraph([
      waveTask("T1", 1, "implemented"),
      waveTask("T2", 1, "completed"),
      waveTask("T3", 2, "pending"), // other wave: ignored
    ]);
    expect(isWaveComplete(state, 1)).toBe(true);
  });

  it("incomplete while any wave task is pending or failed", () => {
    for (const status of ["pending", "failed"] as const) {
      expect(isWaveComplete(waveGraph([waveTask("T1", 1, "implemented"), waveTask("T2", 1, status)]), 1)).toBe(false);
    }
  });

  it("a wave with no tasks counts as complete (long-standing inlined semantics, now pinned)", () => {
    expect(isWaveComplete(waveGraph([waveTask("T1", 1, "pending")]), 7)).toBe(true);
  });
});
