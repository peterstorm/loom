import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { attemptRootAt } from "../../fixtures/attempt-code-root";
import { canonicalTempDir } from "../../fixtures/canonical-temp-dir";
import { describe, expect, it } from "vitest";
import {
  buildTaskLocalByteObservation,
  environmentBlockDetail,
  NO_ENGINE_SKELETONS,
  parseNewTestEvidence,
  unavailableTaskLocalByteObservation,
} from "../../../src/core/implementation-application";
import {
  createImplementationAttemptAuthority,
  type ImplementationAttemptAuthority,
} from "../../../src/core/implementation-completion";
import {
  PI_STRUCTURED_EVIDENCE_POLICY,
  TRUSTED_LEDGER_ONLY_POLICY,
  derivePendingTaskProof,
} from "../../../src/core/proof-obligations";
import {
  settleExactImplementation,
  type ExactNewTestCollectionArgs,
  type ExactImplementationSettlementPorts,
  type ExactImplementationTransportFacts,
} from "../../../src/handlers/helpers/exact-implementation-settlement";
import type { Task, TaskGraph, TaskTestResult } from "../../../src/types";
import { taskFixture } from "../../fixtures/task-lifecycle";
import { preI6DefaultVerificationManifest } from "../../../src/core/verification-manifest";
import { changedFileLintOf, lintFindingOf } from "../../../src/core/changed-file-lint";
import { deriveImplementationRetryDisposition } from "../../../src/core/implementation-retry";
import { environmentFault } from "../../../src/core/attempt-fault";
import { i6RunnerManifest } from "../../fixtures/i6-runner-manifest";
import { mixedManifest, runnerWriting } from "../../fixtures/second-toolchain";

// The settlement root the fake repository ports answer; nothing reads it.
const ROOT = attemptRootAt("/fixture");

function authority(reservationId = "shared-exact"): ImplementationAttemptAuthority {
  const parsed = createImplementationAttemptAuthority({
    taskId: "T1",
    wave: 1,
    semanticAttempt: 1,
    reservationId,
    headSha: "a".repeat(40),
    reservedAt: "2026-08-25T00:00:00.000Z",
    taskScopeBaseline: [],
    dirtySetBaseline: [],
  });
  if (!parsed.ok) throw new Error(parsed.error.errors.join("; "));
  return parsed.value;
}

function graph(attempt: ImplementationAttemptAuthority, newTestsRequired = false): TaskGraph {
  const task = taskFixture({
    id: "T1",
    description: "shared exact settlement",
    agent: "code-implementer-agent",
    wave: 1,
    status: "pending",
    depends_on: [],
    file_list: [],
    new_tests_required: newTestsRequired,
    proof: derivePendingTaskProof({ declaredArtifactExpectation: "changed", newTestsRequired, declaredArtifacts: [] }),
    active_implementation_attempt: attempt,
    artifact_baseline: [],
    attempt_artifact_baseline: [],
    attempt_repository_baseline: [],
    reserved_at: attempt.reservedAt,
  });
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
    wave_gates: { "1": { impl_complete: false, tests_passed: null, reviews_complete: false, blocked: false } },
  };
}

/** `graph`, with a Task whose frozen Proof owes the regression suite (new tests waived). */
function regressionGraph(attempt: ImplementationAttemptAuthority): TaskGraph {
  const verificationPolicy = {
    regression: { kind: "required" as const },
    newTests: { kind: "waived" as const, reason: "existing-tests-sufficient" as const },
  };
  const initial = graph(attempt);
  return {
    ...initial,
    tasks: initial.tasks.map((task) => taskFixture({
      ...task,
      new_tests_required: undefined,
      verification_policy: { regression: verificationPolicy.regression, new_tests: verificationPolicy.newTests },
      proof: derivePendingTaskProof({ declaredArtifactExpectation: "changed", verificationPolicy, declaredArtifacts: [] }),
    })),
  };
}

function facts(
  transport: "Claude" | "Pi",
  attempt: ImplementationAttemptAuthority,
  testResult: TaskTestResult = { verdict: "trusted-pass" },
): ExactImplementationTransportFacts {
  return {
    transport,
    authority: attempt,
    observedAt: "2026-08-25T00:01:00.000Z" as never,
    parserModifiedPaths: [],
    parserPathLabel: `${transport} fixture paths`,
    taskCompleted: true,
    test: { result: testResult, evidence: `${transport} evidence` },
    proofEvaluationPolicy: transport === "Claude"
      ? TRUSTED_LEDGER_ONLY_POLICY
      : PI_STRUCTURED_EVIDENCE_POLICY,
    // These fixtures' Tasks owe no red-then-green, so the epoch is never judged.
    ledger: { kind: "read", events: [] },
  };
}

function ports(
  newTests = parseNewTestEvidence(false, "verification waived"),
): ExactImplementationSettlementPorts {
  return {
    repository: {
      root: ROOT,
      authoritativeStatePath: "/fixture/.claude/state/active_task_graph.json",
      observeTaskLocal: () => buildTaskLocalByteObservation({
        attemptBaseline: [],
        currentAttemptScope: [],
        proofBaseline: [],
        currentProofScope: [],
        parserModifiedPaths: [],
        priorAttributedPaths: [],
        repositoryChangedPaths: [],
        siblingOwnedPaths: [],
        engineSkeletons: NO_ENGINE_SKELETONS,
      }),
    },
    lint: () => ({ ok: true, value: { kind: "clean" } }),
    install: () => ({ ok: true, value: null }),
    newTests: { collect: () => ({ ok: true, value: newTests }) },
  };
}

/** Ports that fail the settlement if it observes anything: a superseded delivery must be ignored first. */
function unobservablePorts(): ExactImplementationSettlementPorts {
  const observed = (): never => { throw new Error("a superseded delivery was observed"); };
  return {
    repository: { root: ROOT, authoritativeStatePath: "/fixture/.claude/state/active_task_graph.json", observeTaskLocal: observed },
    lint: () => ({ ok: true, value: { kind: "clean" } }),
    install: observed,
    newTests: { collect: observed },
  };
}

const TRANSPORTS = ["Claude", "Pi"] as const;

describe("shared exact implementation settlement shell", () => {
  it("derives canonical current-Wave sibling ownership from locked declared and modified paths", () => {
    const attempt = authority("sibling-ownership");
    const initial = graph(attempt);
    const sibling = taskFixture({
      id: "T2",
      description: "parallel sibling",
      agent: "code-implementer-agent",
      wave: 1,
      status: "pending",
      depends_on: [],
      file_list: ["src/../sibling.ts"],
      files_modified: ["other.ts"],
    });
    let observedSiblingPaths: readonly string[] = [];
    const observingPorts: ExactImplementationSettlementPorts = {
      ...ports(),
      repository: {
        root: ROOT,
        authoritativeStatePath: "/fixture/.claude/state/active_task_graph.json",
        observeTaskLocal: (args) => {
          observedSiblingPaths = args.siblingOwnedPaths;
          return buildTaskLocalByteObservation({
            attemptBaseline: [],
            currentAttemptScope: [],
            proofBaseline: [],
            currentProofScope: [],
            parserModifiedPaths: [],
            priorAttributedPaths: [],
            repositoryChangedPaths: ["sibling.ts", "other.ts"],
            siblingOwnedPaths: args.siblingOwnedPaths,
            engineSkeletons: NO_ENGINE_SKELETONS,
          });
        },
      },
    };
    const settled = settleExactImplementation(
      { ...initial, tasks: [...initial.tasks, sibling] },
      facts("Claude", attempt),
      observingPorts,
    );
    expect(observedSiblingPaths).toEqual(["other.ts", "sibling.ts"]);
    expect(settled.application).toMatchObject({ kind: "applied", transition: { kind: "implemented" } });
  });

  it.each(TRANSPORTS)("carries the failing files a %s Task may not change, by the path each has in the repository, and moves nothing else (ADR-0178)", (transport) => {
    const root = canonicalTempDir("loom-outside-tests-");
    try {
      mkdirSync(join(root, "engine", "tests"), { recursive: true });
      writeFileSync(join(root, "engine", "tests", "scan.test.ts"), "");
      const attempt = authority(`outside-${transport}`);
      const initial = regressionGraph(attempt);
      const state: TaskGraph = {
        ...initial,
        verification_manifest: mixedManifest({ affectedRunner: runnerWriting("bun", "affected.xml", "engine"), testFileSuffixes: undefined, toolchains: undefined }),
        tasks: initial.tasks.map((task) => ({ ...task, file_list: ["src/ledger.ts", "engine/tests/ledger.test.ts"] })),
      };
      const rooted: ExactImplementationSettlementPorts = { ...ports(), repository: { ...ports().repository, root: attemptRootAt(root) } };
      const settled = (failingFiles?: readonly [string, ...string[]]) => settleExactImplementation(state, {
        ...facts(transport, attempt, { verdict: "trusted-fail" }), proofEvaluationPolicy: TRUSTED_LEDGER_ONLY_POLICY,
        test: { result: { verdict: "trusted-fail" }, evidence: "red", ...(failingFiles === undefined ? {} : { failingFiles }) },
      }, rooted).application;

      const unknown = settled();
      expect(unknown).toMatchObject({ kind: "applied", transition: { kind: "retry-required" } });
      expect(unknown).not.toHaveProperty("outsideTests");
      const known = settled(["tests/scan.test.ts", "engine/tests/scan.test.ts", "tests/ledger.test.ts", "tests/gone.test.ts"]);
      expect(known).toEqual({ ...unknown, outsideTests: [
        { kind: "placed", path: "engine/tests/scan.test.ts", names: ["tests/scan.test.ts", "engine/tests/scan.test.ts"], unfinishedOwners: [] },
        { kind: "unplaced", names: ["tests/gone.test.ts"], unfinishedOwners: [] },
      ] });
      expect(settled(["tests/ledger.test.ts", "../engine/tests/ledger.test.ts"])).not.toHaveProperty("outsideTests");
      // A path whose presence cannot be observed (a link loop) may exist, so the name fits two files.
      symlinkSync("tests", join(root, "tests"));
      expect(settled(["tests/scan.test.ts"])).toMatchObject({ outsideTests: [{ kind: "unplaced", names: ["tests/scan.test.ts"] }] });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(TRANSPORTS)("hands back a %s settlement the Oracle refused as it is, whatever files its tests failed in", (transport) => {
    const attempt = authority(`outside-refused-${transport}`);
    const initial = regressionGraph(attempt);
    // Failed, with a Proof that is not: the type refuses this Task, and so does the Oracle.
    const failedWithoutFailedProof = (task: Task): Task => ({ ...task, status: "failed", file_list: ["src/ledger.ts"] }) as unknown as Task;
    const state: TaskGraph = { ...initial, tasks: initial.tasks.map(failedWithoutFailedProof) };
    const settled = settleExactImplementation(state, {
      ...facts(transport, attempt),
      test: { result: { verdict: "trusted-fail" }, evidence: "red", failingFiles: ["tests/scan.test.ts"] },
    }, ports()).application;
    expect(settled).toEqual({ kind: "error", state, error: { kind: "invalid-task", errors: ["failed Task must carry failed Proof"] } });
    expect(settled).not.toHaveProperty("outsideTests");
  });

  it.each(TRANSPORTS)("hands %s's attempt-epoch ledger to new-test observation, and no runs when it is unreadable (ADR-0112)", (transport) => {
    const attempt = authority(`new-test-runs-${transport}`);
    const observed: ExactNewTestCollectionArgs[] = [];
    const recordingPorts: ExactImplementationSettlementPorts = {
      ...ports(),
      newTests: {
        collect: (args) => {
          observed.push(args);
          return { ok: true, value: parseNewTestEvidence(false, "verification waived") };
        },
      },
    };
    const write = { kind: "FileWrite" as const, path: "/fixture/src/window.test.ts", via: "tool" as const };
    settleExactImplementation(graph(attempt), { ...facts(transport, attempt), ledger: { kind: "read", events: [write] } }, recordingPorts);
    settleExactImplementation(
      graph(authority(`new-test-no-runs-${transport}`)),
      { ...facts(transport, authority(`new-test-no-runs-${transport}`)), ledger: { kind: "unreadable", reason: "ledger gone" } },
      recordingPorts,
    );
    expect(observed.map(({ runs }) => runs)).toEqual([
      { events: [write], repositoryRoot: "/fixture", policy: { kind: "agent-command" } },
      null,
    ]);
  });

  it.each(TRANSPORTS)("names one fault for every ledger judgment a %s Task owes over an unreadable ledger, and none for a Task that owes none", (transport) => {
    const waived = {
      regression: { kind: "waived" as const, reason: "acceptance-red-window" as const },
      newTests: { kind: "required" as const },
    };
    const required = { regression: { kind: "required" as const }, newTests: { kind: "required" as const } };
    const scope = { testFiles: ["src/a.test.ts"], implementationFiles: ["src/a.ts"], reopening: 0 } as const;
    const settledUnder = (proof: Task["proof"] | undefined) => {
      const attempt = authority(`unreadable-${transport}`);
      const state = graph(attempt);
      return settleExactImplementation(
        proof === undefined ? state : { ...state, tasks: state.tasks.map((task) => taskFixture({ ...task, proof })) },
        { ...facts(transport, attempt), ledger: { kind: "unreadable", reason: "ledger torn" } },
        ports(),
      ).application;
    };
    const owing = [
      derivePendingTaskProof({ verificationPolicy: waived, declaredArtifacts: [], proofScope: { kind: "tests-only", ...scope } }),
      derivePendingTaskProof({ verificationPolicy: required, declaredArtifacts: [], proofScope: { kind: "refactor", ...scope } }),
    ];
    for (const proof of owing) {
      const application = settledUnder(proof);
      expect(application).toMatchObject({ kind: "applied", transition: { kind: "infrastructure-blocked" } });
      expect(environmentBlockDetail(application)).toBe(`${transport} evidence ledger unreadable for T1: ledger torn`);
    }
    expect(settledUnder(undefined)).toMatchObject({ kind: "applied", transition: { kind: "implemented" } });
  });

  it.each(TRANSPORTS)("judges red-then-green over a %s attempt's ledger, and blocks on a TaskGraph that freezes no classification to judge it by", (transport) => {
    const attempt = authority(`red-then-green-${transport}`);
    const initial = graph(attempt, true);
    const proof = derivePendingTaskProof({
      declaredArtifactExpectation: "changed", newTestsRequired: true, declaredArtifacts: [], redThenGreen: "owed-if-new-tests",
    });
    const owing: TaskGraph = { ...initial, tasks: initial.tasks.map((task) => taskFixture({ ...task, file_list: ["src/a.ts", "src/a.test.ts"], proof })) };
    const write = { kind: "FileWrite" as const, path: "/fixture/src/a.ts", via: "tool" as const };
    const settled = (state: TaskGraph) => settleExactImplementation(
      state, { ...facts(transport, attempt), ledger: { kind: "read", events: [write] } }, ports(parseNewTestEvidence(true, "a new test")),
    ).application;

    const unfrozen = settled(owing);
    expect(unfrozen).toMatchObject({ kind: "applied", transition: { kind: "infrastructure-blocked" } });
    expect(environmentBlockDetail(unfrozen)).toBe("T1 owes red-then-green but its TaskGraph freezes no test-file classification");

    const judged = settled({ ...owing, verification_manifest: i6RunnerManifest() });
    expect(judged).toMatchObject({ kind: "applied", transition: { kind: "retry-required" } });
    if (judged.kind !== "applied") return;
    expect(judged.state.tasks[0]?.proof).toMatchObject({
      state: "failed", failures: [{ kind: "red-then-green-unproven", gap: { kind: "red-missing" } }],
    });
  });

  it.each(TRANSPORTS)("settles accepted %s facts through the same operation", (transport) => {
    const attempt = authority(`accepted-${transport}`);
    const settled = settleExactImplementation(graph(attempt), facts(transport, attempt), ports());
    expect(settled.application).toMatchObject({ kind: "applied", transition: { kind: "implemented" } });
  });

  it.each(TRANSPORTS)("refuses a completed %s attempt whose changed files fail lint, and hands attempt 2 the findings (ADR-0164)", (transport) => {
    const finding = lintFindingOf({ path: "src/order.ts", line: 9, rule: "no-nested-ternary", text: ": b", fixHint: "use match" });
    const attempt = authority(`lint-failing-${transport}`);
    const settled = settleExactImplementation(graph(attempt), facts(transport, attempt), {
      ...ports(), lint: () => ({ ok: true, value: changedFileLintOf([finding], null) }),
    });
    expect(settled.application).toMatchObject({ kind: "applied", transition: { kind: "retry-required" } });
    if (settled.application.kind !== "applied") return;
    const [task] = settled.application.state.tasks;
    if (task === undefined) throw new Error("the settled graph keeps its Task");
    expect(task.proof).toMatchObject({ state: "failed", failures: [{ kind: "changed-files-fail-lint", findings: [finding] }] });
    expect(deriveImplementationRetryDisposition({ ...task, implementation_retry_protocol: 2, implementation_retry_history_start: 0 }, undefined)).toMatchObject({ kind: "retry", promptAppendix: expect.stringContaining(finding) });
  });

  it.each(TRANSPORTS)("lints what every %s attempt of the Task changed, not only the last one (ADR-0164)", (transport) => {
    const attempt = authority(`lint-scope-${transport}`);
    const at = (first: string, second: string) => [
      { artifact: "src/first.ts", snapshot: { kind: "sha256" as const, digest: first.repeat(64) } },
      { artifact: "src/second.ts", snapshot: { kind: "sha256" as const, digest: second.repeat(64) } },
    ];
    const asked: (readonly string[])[] = [];
    const initial = ports();
    settleExactImplementation(graph(attempt), facts(transport, attempt), {
      ...initial,
      repository: {
        ...initial.repository,
        // The first attempt changed src/first.ts; this one starts from its bytes and changes src/second.ts.
        observeTaskLocal: () => buildTaskLocalByteObservation({
          attemptBaseline: at("b", "a"),
          currentAttemptScope: at("b", "b"),
          proofBaseline: at("a", "a"),
          currentProofScope: at("b", "b"),
          parserModifiedPaths: ["src/second.ts"],
          priorAttributedPaths: ["src/first.ts"],
          repositoryChangedPaths: [],
          siblingOwnedPaths: [],
          engineSkeletons: NO_ENGINE_SKELETONS,
        }),
      },
      lint: (_root, _task, paths) => { asked.push(paths); return { ok: true, value: { kind: "clean" } }; },
    });
    expect(asked).toEqual([["src/first.ts", "src/second.ts"]]);
  });

  it.each(TRANSPORTS)("spends no %s attempt when the changed files cannot be linted (ADR-0164)", (transport) => {
    const attempt = authority(`lint-unavailable-${transport}`);
    const settled = settleExactImplementation(graph(attempt), facts(transport, attempt), {
      ...ports(), lint: () => ({ ok: false, error: "rules directory unreadable" }),
    });
    expect(settled.application).toMatchObject({ kind: "applied", transition: { kind: "infrastructure-blocked" } });
    expect(environmentBlockDetail(settled.application)).toContain("rules directory unreadable");
  });

  it.each(TRANSPORTS)("settles %s facts that observed no test result as retry-required with test-result-missing", (transport) => {
    const attempt = authority(`no-test-result-${transport}`);
    const settled = settleExactImplementation(regressionGraph(attempt), { ...facts(transport, attempt), test: null }, ports());
    expect(settled.application).toMatchObject({ kind: "applied", transition: { kind: "retry-required" } });
    if (settled.application.kind !== "applied") return;
    const task = settled.application.state.tasks[0];
    expect(task?.proof).toMatchObject({ state: "failed", failures: expect.arrayContaining([{ kind: "test-result-missing" }]) });
    expect(task?.test_result).toBeUndefined();
    expect(environmentBlockDetail(settled.application)).toBeNull();
  });

  it.each(TRANSPORTS)("keeps a stored trusted verdict when %s observed no test result", (transport) => {
    const attempt = authority(`trusted-kept-${transport}`);
    const initial = regressionGraph(attempt);
    const trustedGraph: TaskGraph = {
      ...initial,
      tasks: initial.tasks.map((task) => taskFixture({
        ...task, test_result: { verdict: "trusted-pass" }, test_evidence: "earlier trusted run",
      })),
    };
    const settled = settleExactImplementation(trustedGraph, { ...facts(transport, attempt), test: null }, ports());
    expect(settled.application).toMatchObject({ kind: "applied", transition: { kind: "implemented" } });
    if (settled.application.kind !== "applied") return;
    expect(settled.application.state.tasks[0]?.test_result).toEqual({ verdict: "trusted-pass" });
    expect(settled.application.state.tasks[0]?.test_evidence).toBe("earlier trusted run");
  });

  it.each(TRANSPORTS)("settles semantic %s failures without infrastructure relabeling", (transport) => {
    const attempt = authority(`semantic-${transport}`);
    const settled = settleExactImplementation(
      graph(attempt, true),
      facts(transport, attempt),
      ports(parseNewTestEvidence(false, "no attributed tests")),
    );
    expect(settled.application).toMatchObject({ kind: "applied", transition: { kind: "retry-required" } });
    expect(environmentBlockDetail(settled.application)).toBeNull();
  });

  it.each(TRANSPORTS)("settles %s repository uncertainty as infrastructure", (transport) => {
    const attempt = authority(`infrastructure-${transport}`);
    const unavailablePorts: ExactImplementationSettlementPorts = {
      ...ports(),
      repository: {
        root: ROOT,
        authoritativeStatePath: "/fixture/.claude/state/active_task_graph.json",
        observeTaskLocal: () => unavailableTaskLocalByteObservation(environmentFault("byte-observation-unavailable", "HEAD drift")),
      },
    };
    const settled = settleExactImplementation(graph(attempt), facts(transport, attempt), unavailablePorts);
    expect(settled.application).toMatchObject({
      kind: "applied",
      transition: { kind: "infrastructure-blocked", environmentBlocks: { kind: "below-cap", blocks: 1 } },
    });
    expect(environmentBlockDetail(settled.application)).toContain("HEAD drift");
    if (settled.application.kind === "applied") {
      expect(settled.application.transition.receipt.failureKinds).toContain("environment-fault:byte-observation-unavailable");
    }
  });

  it.each(TRANSPORTS)("archives thrown %s task-local observation failures as infrastructure", (transport) => {
    const attempt = authority(`task-local-defect-${transport}`);
    const defectPorts: ExactImplementationSettlementPorts = {
      ...ports(),
      repository: {
        root: ROOT,
        authoritativeStatePath: "/fixture/.claude/state/active_task_graph.json",
        observeTaskLocal: () => { throw new Error("worktree unreadable"); },
      },
    };
    const settled = settleExactImplementation(graph(attempt), facts(transport, attempt), defectPorts);
    expect(settled.application).toMatchObject({
      kind: "applied",
      transition: { kind: "infrastructure-blocked" },
    });
    expect(environmentBlockDetail(settled.application)).toBe(
      `${transport} task-local observation unavailable: worktree unreadable`,
    );
  });

  // A superseded delivery is not an Attempt Fault (ADR-0130): it is ignored
  // before anything is observed, so it can never mint an environment block.
  it.each(TRANSPORTS)("keeps stale %s authority non-positive, observing nothing", (transport) => {
    const attempt = authority(`stale-${transport}`);
    const replacement = authority(`replacement-${transport}`);
    const settled = settleExactImplementation(graph(replacement), facts(transport, attempt), unobservablePorts());
    expect(settled.application).toMatchObject({ kind: "ignored", reason: "stale" });
  });

  it.each(TRANSPORTS)("keeps duplicate %s delivery idempotent, observing nothing", (transport) => {
    const attempt = authority(`duplicate-${transport}`);
    const first = settleExactImplementation(graph(attempt), facts(transport, attempt), ports());
    if (first.application.kind !== "applied") throw new Error("fixture must settle once");
    const duplicate = settleExactImplementation(first.application.state, facts(transport, attempt), unobservablePorts());
    expect(duplicate.application).toMatchObject({ kind: "ignored", reason: "duplicate" });
  });

  it.each(TRANSPORTS)("settles typed unavailable %s new-test observations as infrastructure", (transport) => {
    const attempt = authority(`new-test-unavailable-${transport}`);
    const failingPorts: ExactImplementationSettlementPorts = {
      ...ports(),
      newTests: { collect: () => ({
        ok: false,
        error: { kind: "git-observation-failed", operation: "diff-worktree", message: "index unreadable" },
      }) },
    };
    const settled = settleExactImplementation(graph(attempt), facts(transport, attempt), failingPorts);
    expect(settled.application).toMatchObject({ kind: "applied", transition: { kind: "infrastructure-blocked" } });
    expect(environmentBlockDetail(settled.application)).toContain(`${transport} new-test observation unavailable`);
    expect(environmentBlockDetail(settled.application)).toContain("index unreadable");
  });

  it.each(TRANSPORTS)("archives thrown %s new-test observation failures as infrastructure", (transport) => {
    const attempt = authority(`new-test-defect-${transport}`);
    const defectPorts: ExactImplementationSettlementPorts = {
      ...ports(),
      newTests: { collect: () => { throw new TypeError("collector invariant broke"); } },
    };
    const settled = settleExactImplementation(graph(attempt), facts(transport, attempt), defectPorts);
    expect(settled.application).toMatchObject({
      kind: "applied",
      transition: {
        kind: "infrastructure-blocked",
        failures: [expect.objectContaining({ kind: "implementation-observation-unavailable" })],
      },
    });
    expect(environmentBlockDetail(settled.application)).toBe(
      `${transport} new-test observation unavailable: collector invariant broke`,
    );
    if (settled.application.kind !== "applied") return;
    expect(settled.application.state.tasks[0]?.implementation_attempt_history).toContainEqual(
      expect.objectContaining({
        authorityDigest: attempt.authorityDigest,
        transition: "infrastructure-blocked",
        consumesSemanticAttempt: false,
      }),
    );
  });

  it("preserves Pi structured provenance rather than flattening it to ledger trust", () => {
    const attempt = authority("pi-provenance");
    const untrusted: TaskTestResult = {
      verdict: "untrusted",
      passed: true,
      label: "pi-structured",
      provenance: "pi-structured",
    };
    const settled = settleExactImplementation(regressionGraph(attempt), facts("Pi", attempt, untrusted), ports());
    expect(settled.application.kind).toBe("applied");
    if (settled.application.kind !== "applied") return;
    expect(settled.application.state.tasks[0]?.proof).toMatchObject({
      state: "satisfied",
      results: expect.arrayContaining([
        expect.objectContaining({
          evidence: expect.objectContaining({ provenance: "pi-structured", verdict: "untrusted-pass" }),
        }),
      ]),
    });
    expect(settled.application.state.tasks[0]?.test_result).toEqual(untrusted);
  });
});
