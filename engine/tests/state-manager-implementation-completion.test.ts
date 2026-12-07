import { describe, expect, expectTypeOf, it } from "vitest";
import {
  createImplementationAttemptAuthority,
  parseImplementationObservation,
  observedByteScope,
  settleImplementationAttempt,
  type ImplementationAttemptAuthority,
  type TaskId,
} from "../src/core/implementation-completion";
import {
  TRUSTED_LEDGER_ONLY_POLICY,
  derivePendingTaskProof,
  evaluateProofObligations,
} from "../src/core/proof-obligations";
import { parseTaskGraph } from "../src/state-manager";
import {
  authorizeImplementationSpawn,
  createImplementationAttemptContext,
  deriveImplementationRetryDisposition,
} from "../src/core/implementation-retry";
import { preI6DefaultVerificationManifest } from "../src/core/verification-manifest";
import { value } from "./fixtures/parse-result";
import { observedEvidence } from "./fixtures/task-lifecycle";

const attemptBaseline = [{
  artifact: "engine/src/a.ts",
  snapshot: { kind: "sha256", digest: "a".repeat(64) },
}];
const repositoryBaseline = [{
  artifact: "README.md",
  snapshot: { kind: "sha256", digest: "b".repeat(64) },
}];

function authority(
  reservationId = "state-reservation-1",
  semanticAttempt: 1 | 2 = 1,
): ImplementationAttemptAuthority {
  return value(createImplementationAttemptAuthority({
    taskId: "T1",
    wave: 1,
    semanticAttempt,
    reservationId,
    headSha: "c".repeat(40),
    reservedAt: "2026-08-23T00:00:00.000Z",
    taskScopeBaseline: attemptBaseline,
    dirtySetBaseline: repositoryBaseline,
  }));
}

function initialContext(active: ImplementationAttemptAuthority, prompt = "Task ID: T1") {
  const admission = authorizeImplementationSpawn({ id: "T1" }, prompt, undefined);
  if (!admission.ok) throw new Error(admission.error);
  return createImplementationAttemptContext({ authority: active, prompt, admission });
}

const pendingProof = () => derivePendingTaskProof({
  declaredArtifactExpectation: "changed",
  newTestsRequired: false,
  declaredArtifacts: ["engine/src/a.ts"],
});

const baseTask = () => ({
  id: "T1",
  description: "implement completion",
  agent: "code-implementer-agent",
  wave: 1,
  status: "pending",
  depends_on: [],
  new_tests_required: false,
  file_list: ["engine/src/a.ts"],
});

const graph = (task: Record<string, unknown>, overrides: Record<string, unknown> = {}) => ({
  current_phase: "execute",
  phase_artifacts: {},
  skipped_phases: [],
  spec_file: null,
  plan_file: null,
  tasks: [task],
  wave_gates: {},
  verification_manifest: preI6DefaultVerificationManifest(),
  ...overrides,
});

/** The operator refusal a State File only a retired engine writes earns (ADR-0098). */
const legacyRefusal = (shape: string) => `legacy State File refused (ADR-0098): ${shape}.`;

function errorOf(raw: Record<string, unknown>): string {
  const parsed = parseTaskGraph(raw);
  expect(parsed.ok).toBe(false);
  if (parsed.ok) throw new Error("expected rejection");
  return parsed.error;
}

function receiptFor(attempt: ImplementationAttemptAuthority, taskCompleted = true) {
  const observation = value(parseImplementationObservation({
    schemaVersion: 1,
    kind: "implementation-observed",
    observedAt: "2026-08-23T00:01:00.000Z",
    evidence: observedEvidence({ taskCompleted, filesModified: ["engine/src/a.ts"] }),
    proofEvaluationPolicy: TRUSTED_LEDGER_ONLY_POLICY,
  }));
  const settled = settleImplementationAttempt(
    {
      id: "T1",
      status: "pending",
      proof: pendingProof(),
      active_implementation_attempt: attempt,
      implementation_attempt_history: [],
    },
    attempt,
    attempt,
    observation,
    observedByteScope([]),
  );
  if (!settled.ok || settled.value.kind === "ignored") throw new Error("fixture must settle");
  return settled.value.receipt;
}

function infrastructureReceiptFor(attempt: ImplementationAttemptAuthority) {
  const settled = settleImplementationAttempt({
    id: "T1",
    status: "pending",
    proof: pendingProof(),
    active_implementation_attempt: attempt,
    implementation_attempt_history: [],
  }, attempt, attempt, {
    schemaVersion: 1,
    kind: "implementation-observation-unavailable",
    observedAt: "2026-08-23T00:02:00.000Z",
    failure: {
      kind: "observation-unavailable",
      fault: { party: "environment", kind: "agent-process-failed", detail: "legacy transport failure" },
    },
  }, observedByteScope([]));
  if (!settled.ok || settled.value.kind !== "infrastructure-blocked") {
    throw new Error("legacy infrastructure receipt fixture failed");
  }
  return settled.value.receipt;
}

describe("Task lifecycle migration", () => {
  it("derives pending Proof for a legacy pending Task and round-trips the modern arm", () => {
    const parsed = parseTaskGraph(graph(baseTask()));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expectTypeOf(parsed.value.tasks[0]!.id).toEqualTypeOf<TaskId>();
    expect(parsed.value.tasks[0]?.status).toBe("pending");
    expect(parsed.value.tasks[0]?.proof?.state).toBe("pending");
    expect(Object.isFrozen(parsed.value.tasks[0]?.proof)).toBe(true);
    expect(parseTaskGraph(JSON.parse(JSON.stringify(parsed.value))).ok).toBe(true);
  });

  it.each(["implemented", "completed"])(
    "refuses a legacy %s Task without Proof instead of inventing evidence",
    (status) => {
      expect(errorOf(graph({ ...baseTask(), status }))).toContain(
        legacyRefusal(`${status} Task "T1" without a frozen proof`),
      );
    },
  );

  it.each(["legacy_execution_reservation", "legacy_missing_proof", "new_tests_written", "new_test_evidence", "unresolved_repository_paths"])(
    "refuses a Task carrying the retired %s field, and loads the same Task without it",
    (field) => {
      expect(errorOf(graph({ ...baseTask(), proof: pendingProof(), [field]: true }))).toContain(
        legacyRefusal(`Task "T1" carrying ${field}`),
      );
      expect(parseTaskGraph(graph({ ...baseTask(), proof: pendingProof() })).ok).toBe(true);
    },
  );

  it("refuses an execute-phase TaskGraph without a frozen verification_manifest, and keeps an earlier Phase readable", () => {
    const { verification_manifest: _manifest, ...unfrozen } = graph({ ...baseTask(), proof: pendingProof() });
    const error = errorOf(unfrozen);
    expect(error).toContain(legacyRefusal("an execute-phase TaskGraph without verification_manifest"));
    expect(error).toContain("move the State File aside and run /loom again");
    expect(parseTaskGraph({ ...unfrozen, current_phase: "decompose", tasks: [] }).ok).toBe(true);
  });

  it("refuses a schema-1 wave_gate_history entry: a Wave completed without a completion suite", () => {
    expect(errorOf(graph({ ...baseTask(), proof: pendingProof() }, {
      wave_gate_history: [{ schemaVersion: 1, kind: "completed-wave-gate", wave: 1 }],
    }))).toContain(legacyRefusal("a schema-1 wave_gate_history entry (Wave 1 completed without a completion suite)"));
  });

  // The legacy check runs before any document or Task parse, and takes the
  // first shape it meets in a fixed order, so the operator is always told the
  // one diagnostic ADR-0098 names, however else the State File is wrong.
  const modern = (fields: Record<string, unknown> = {}) => ({ ...baseTask(), proof: pendingProof(), ...fields });
  it.each([
    [
      "a legacy Task field over a malformed document field",
      graph(modern({ new_tests_written: true }), { spec_file: 42 }),
      'Task "T1" carrying new_tests_written',
    ],
    [
      "a legacy Task field over a malformed field on the same Task",
      graph(modern({ new_tests_written: true, status: "bogus" })),
      'Task "T1" carrying new_tests_written',
    ],
    [
      "an earlier Task's missing Proof over a later Task's legacy field",
      graph(modern(), {
        tasks: [{ ...baseTask(), status: "completed" }, modern({ id: "T2", legacy_execution_reservation: true })],
      }),
      'completed Task "T1" without a frozen proof',
    ],
    [
      "an earlier Task's legacy field over a later Task's missing Proof",
      graph(modern(), {
        tasks: [modern({ unresolved_repository_paths: [] }), { ...baseTask(), id: "T2", status: "implemented" }],
      }),
      'Task "T1" carrying unresolved_repository_paths',
    ],
    [
      "a missing manifest over a schema-1 wave_gate_history entry",
      graph(modern(), {
        verification_manifest: undefined,
        wave_gate_history: [{ schemaVersion: 1, kind: "completed-wave-gate", wave: 1 }],
      }),
      "an execute-phase TaskGraph without verification_manifest",
    ],
  ] as const)("names %s", (_case, raw, shape) => {
    expect(errorOf(raw)).toContain(legacyRefusal(shape));
  });

  it("rejects every illegal modern status/Proof/revalidation combination", () => {
    const pending = pendingProof();
    const satisfied = evaluateProofObligations(pending.obligations, observedEvidence({
      taskCompleted: true,
      filesModified: ["engine/src/a.ts"],
    }));
    if (satisfied.state !== "satisfied") throw new Error("fixture must satisfy");
    const failed = evaluateProofObligations(pending.obligations, observedEvidence({ taskCompleted: false, filesModified: [] }));
    if (failed.state !== "failed") throw new Error("fixture must fail");

    const invalid = [
      { ...baseTask(), status: "implemented", proof: failed },
      { ...baseTask(), status: "completed", proof: pending },
      { ...baseTask(), status: "failed", proof: satisfied },
      { ...baseTask(), status: "failed" },
      { ...baseTask(), status: "pending", proof: satisfied },
      { ...baseTask(), status: "implemented", proof: satisfied, revalidation_required: true },
      { ...baseTask(), status: "implemented", proof: satisfied, legacy_missing_proof: true },
    ];
    invalid.forEach((task) => expect(parseTaskGraph(graph(task)).ok).toBe(false));
    expect(parseTaskGraph(graph({
      ...baseTask(),
      status: "pending",
      proof: satisfied,
      revalidation_required: true,
    })).ok).toBe(true);
  });
});

describe("Task attempt authority StateManager lockstep", () => {
  it("parses and freezes exact active authority, context, baselines, and history", () => {
    const active = authority();
    const context = initialContext(active);
    const receipt = receiptFor(authority("settled-reservation"));
    const parsed = parseTaskGraph(graph({
      ...baseTask(),
      proof: pendingProof(),
      active_implementation_attempt: active,
      active_implementation_context: context,
      attempt_artifact_baseline: attemptBaseline,
      attempt_repository_baseline: repositoryBaseline,
      reserved_at: active.reservedAt,
      implementation_attempt_history: [receipt],
      implementation_retry_protocol: 2,
      implementation_retry_history_start: 0,
    }, { executing_tasks: ["T1"] }));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const task = parsed.value.tasks[0];
    expect(task?.active_implementation_attempt).toEqual(active);
    expect(task?.active_implementation_context).toEqual(context);
    expect(task?.implementation_attempt_history).toEqual([receipt]);
    expect(Object.isFrozen(task?.active_implementation_attempt)).toBe(true);
    expect(Object.isFrozen(task?.active_implementation_context)).toBe(true);
    expect(Object.isFrozen(task?.implementation_attempt_history)).toBe(true);
  });

  it("rejects orphaned and digest-tampered active attempt context", () => {
    const active = authority();
    const context = initialContext(active);
    expect(errorOf(graph({
      ...baseTask(),
      proof: pendingProof(),
      active_implementation_context: context,
    }))).toContain("requires active_implementation_attempt");

    const valid = {
      ...baseTask(),
      proof: pendingProof(),
      active_implementation_attempt: active,
      active_implementation_context: context,
      attempt_artifact_baseline: attemptBaseline,
      attempt_repository_baseline: repositoryBaseline,
      reserved_at: active.reservedAt,
    };
    expect(errorOf(graph({
      ...valid,
      active_implementation_context: { ...context, authorityDigest: "f".repeat(64) },
    }, { executing_tasks: ["T1"] }))).toContain("contextDigest does not match");
    expect(errorOf(graph({
      ...valid,
      active_implementation_context: { ...context, contextDigest: "f".repeat(64) },
    }, { executing_tasks: ["T1"] }))).toContain("contextDigest does not match");
    const foreign = authority("foreign-context-authority");
    expect(errorOf(graph({
      ...valid,
      active_implementation_context: initialContext(foreign),
    }, { executing_tasks: ["T1"] }))).toContain("must match active_implementation_attempt");
  });

  it("rejects a digest-valid attempt-2 context bound to a stale predecessor receipt", () => {
    const staleRetry = receiptFor(authority("stale-retry-source"), false);
    const currentRetry = receiptFor(authority("current-retry-source"), false);
    const active = authority("retry-active-stale-context", 2);
    const retry = deriveImplementationRetryDisposition({
      id: "T1",
      implementation_attempt_history: [staleRetry],
      implementation_retry_protocol: 2,
      implementation_retry_history_start: 0,
    }, undefined);
    if (retry.kind !== "retry") throw new Error("retry fixture failed");
    const prompt = `Task ID: T1\n${retry.promptAppendix}`;
    const staleAdmission = authorizeImplementationSpawn({
      id: "T1",
      implementation_attempt_history: [staleRetry],
      implementation_retry_protocol: 2,
      implementation_retry_history_start: 0,
    }, prompt, undefined);
    if (!staleAdmission.ok) throw new Error(staleAdmission.error);
    const staleContext = createImplementationAttemptContext({ authority: active, prompt, admission: staleAdmission });

    expect(errorOf(graph({
      ...baseTask(),
      proof: pendingProof(),
      active_implementation_attempt: active,
      active_implementation_context: staleContext,
      attempt_artifact_baseline: attemptBaseline,
      attempt_repository_baseline: repositoryBaseline,
      reserved_at: active.reservedAt,
      implementation_attempt_history: [currentRetry],
      implementation_retry_protocol: 2,
      implementation_retry_history_start: 0,
    }, { executing_tasks: ["T1"] }))).toContain("active retry context must match the current retry-required receipt");
  });

  it("requires exact protocol-2 lineage and active context for semantic attempt 2", () => {
    const retry = receiptFor(authority("retry-source"), false);
    const active = authority("retry-active", 2);
    expect(errorOf(graph({
      ...baseTask(),
      proof: pendingProof(),
      active_implementation_attempt: active,
      attempt_artifact_baseline: attemptBaseline,
      attempt_repository_baseline: repositoryBaseline,
      reserved_at: active.reservedAt,
    }, { executing_tasks: ["T1"] }))).toContain("semantic attempt 2 requires protocol-2 retry lineage");

    expect(errorOf(graph({
      ...baseTask(),
      proof: pendingProof(),
      active_implementation_attempt: active,
      attempt_artifact_baseline: attemptBaseline,
      attempt_repository_baseline: repositoryBaseline,
      reserved_at: active.reservedAt,
      implementation_attempt_history: [retry],
      implementation_retry_protocol: 2,
      implementation_retry_history_start: 0,
    }, { executing_tasks: ["T1"] }))).toContain("protocol-2 active implementation requires active_implementation_context");

    const initial = authority("protocol-two-initial", 1);
    expect(errorOf(graph({
      ...baseTask(),
      proof: pendingProof(),
      active_implementation_attempt: initial,
      attempt_artifact_baseline: attemptBaseline,
      attempt_repository_baseline: repositoryBaseline,
      reserved_at: initial.reservedAt,
      implementation_retry_protocol: 2,
      implementation_retry_history_start: 0,
    }, { executing_tasks: ["T1"] }))).toContain(
      "protocol-2 active implementation requires active_implementation_context",
    );
  });

  it("refuses attempt history without protocol-2 retry lineage", () => {
    const retry = receiptFor(authority("legacy-retry"), false);
    const implemented = receiptFor(authority("legacy-implemented"), true);
    const infrastructure = infrastructureReceiptFor(authority("legacy-infrastructure"));
    const repeatedRetry = receiptFor(authority("legacy-repeated-retry"), false);

    for (const history of [
      [retry, implemented],
      [retry, infrastructure],
      [retry, repeatedRetry],
      [retry],
    ]) {
      expect(errorOf(graph({
        ...baseTask(),
        proof: pendingProof(),
        implementation_attempt_history: history,
      }))).toContain("attempt history requires protocol-2 retry lineage");
    }
    // With the protocol-2 fields the SAME receipts parse when wire order is
    // legal: attempt-1 retry authorization followed only by attempt-2 work.
    const attempt2Implemented = receiptFor(authority("legacy-impl-2", 2), true);
    const attempt2Infrastructure = infrastructureReceiptFor(authority("legacy-infra-2", 2));
    const attempt2Escalation = receiptFor(authority("legacy-esc-2", 2), false);
    for (const history of [
      [retry],
      [retry, attempt2Implemented],
      [retry, attempt2Infrastructure],
      [retry, attempt2Escalation],
    ]) {
      const parsed = parseTaskGraph(graph({
        ...baseTask(),
        proof: pendingProof(),
        implementation_attempt_history: history,
        implementation_retry_protocol: 2,
        implementation_retry_history_start: 0,
      }));
      expect(parsed.ok).toBe(true);
      if (parsed.ok) {
        expect(parsed.value.tasks[0]?.implementation_attempt_history).toEqual(history);
      }
    }
    // An empty history is a fresh lineage with or without protocol metadata.
    expect(parseTaskGraph(graph({ ...baseTask(), proof: pendingProof() })).ok).toBe(true);
  });

  it("refuses active authority on a proof-less implemented Task", () => {
    const active = authority();
    expect(errorOf(graph({
      ...baseTask(),
      status: "implemented",
      active_implementation_attempt: active,
      attempt_artifact_baseline: attemptBaseline,
      attempt_repository_baseline: repositoryBaseline,
      reserved_at: active.reservedAt,
    }, { executing_tasks: ["T1"] }))).toContain(legacyRefusal('implemented Task "T1" without a frozen proof'));
  });

  // The shape settlement used to refuse by name as `proof-unfrozen`: the load
  // boundary now refuses it, so no settlement can be handed one.
  it("refuses active authority on a proof-less pending Task, the shape settlement used to refuse as proof-unfrozen", () => {
    const active = authority();
    expect(errorOf(graph({
      ...baseTask(),
      active_implementation_attempt: active,
      attempt_artifact_baseline: attemptBaseline,
      attempt_repository_baseline: repositoryBaseline,
      reserved_at: active.reservedAt,
    }, { executing_tasks: ["T1"] }))).toContain('tasks[0] ("T1"): active_implementation_attempt requires modern authored Proof');
  });

  it("rejects missing executing membership, baseline/digest drift, reservation-time drift, and receipt Task drift", () => {
    const active = authority();
    const valid = {
      ...baseTask(),
      proof: pendingProof(),
      active_implementation_attempt: active,
      attempt_artifact_baseline: attemptBaseline,
      attempt_repository_baseline: repositoryBaseline,
      reserved_at: active.reservedAt,
    };
    expect(errorOf(graph(valid))).toContain("requires executing_tasks membership");
    expect(errorOf(graph({
      ...valid,
      attempt_repository_baseline: [{
        artifact: "README.md",
        snapshot: { kind: "sha256", digest: "d".repeat(64) },
      }],
    }, { executing_tasks: ["T1"] }))).toContain("baseline digests do not match");
    expect(errorOf(graph({
      ...valid,
      reserved_at: "2026-08-23T00:00:01.000Z",
    }, { executing_tasks: ["T1"] }))).toContain("reserved_at must equal");
    const receipt = receiptFor(authority("drifted-receipt"));
    expect(errorOf(graph({
      ...valid,
      implementation_attempt_history: [{ ...receipt, taskId: "T2" }],
    }, { executing_tasks: ["T1"] }))).toContain("receiptId does not match");
  });

  it("pins the three previously unpinned Task-attempt load guards", () => {
    // pr-test-analyzer-1: the chain's sibling refusals each carry a dedicated
    // pin; these three rows close the same gap for the identity, escalation,
    // and semantic-attempt guards so dropping one fails a suite.
    const activeGraph = (active: ImplementationAttemptAuthority, overrides: Record<string, unknown> = {}) => graph({
      ...baseTask(),
      proof: pendingProof(),
      active_implementation_attempt: active,
      attempt_artifact_baseline: attemptBaseline,
      attempt_repository_baseline: repositoryBaseline,
      reserved_at: active.reservedAt,
      ...overrides,
    }, { executing_tasks: ["T1"] });
    const foreign = value(createImplementationAttemptAuthority({
      taskId: "T2",
      wave: 1,
      semanticAttempt: 1,
      reservationId: "foreign-identity",
      headSha: "c".repeat(40),
      reservedAt: "2026-08-23T00:00:00.000Z",
      taskScopeBaseline: attemptBaseline,
      dirtySetBaseline: repositoryBaseline,
    }));
    expect(errorOf(activeGraph(foreign))).toContain("active_implementation_attempt must match Task id and Wave");

    const escalatedHistory = [
      receiptFor(authority("pin-esc-retry"), false),
      receiptFor(authority("pin-esc-2", 2), false),
    ];
    const escalatedDisposition = deriveImplementationRetryDisposition({
      id: "T1",
      implementation_attempt_history: escalatedHistory,
      implementation_retry_protocol: 2,
      implementation_retry_history_start: 0,
    }, undefined);
    if (escalatedDisposition.kind !== "escalated") throw new Error("escalation fixture failed");
    const activeOnEscalated = authority("pin-esc-active");
    expect(errorOf(activeGraph(activeOnEscalated, {
      implementation_attempt_history: escalatedHistory,
      implementation_retry_protocol: 2,
      implementation_retry_history_start: 0,
    }))).toContain("escalated implementation lineage cannot carry an active attempt");

    const retryHistory = [receiptFor(authority("pin-contradiction-retry"), false)];
    const retryDisposition = deriveImplementationRetryDisposition({
      id: "T1",
      implementation_attempt_history: retryHistory,
      implementation_retry_protocol: 2,
      implementation_retry_history_start: 0,
    }, undefined);
    if (retryDisposition.kind !== "retry") throw new Error("retry fixture failed");
    const staleSemantic = authority("pin-contradiction-active");
    expect(errorOf(activeGraph(staleSemantic, {
      implementation_attempt_history: retryHistory,
      implementation_retry_protocol: 2,
      implementation_retry_history_start: 0,
    }))).toContain("active_implementation_attempt semantic attempt contradicts settlement history");
  });

  it("rejects an active authority whose digest or reservation already appears in history", () => {
    const active = authority("reused-reservation");
    const valid = {
      ...baseTask(),
      proof: pendingProof(),
      active_implementation_attempt: active,
      active_implementation_context: initialContext(active),
      attempt_artifact_baseline: attemptBaseline,
      attempt_repository_baseline: repositoryBaseline,
      reserved_at: active.reservedAt,
    };
    expect(errorOf(graph({
      ...valid,
      implementation_attempt_history: [receiptFor(active)],
      implementation_retry_protocol: 2,
      implementation_retry_history_start: 0,
    }, { executing_tasks: ["T1"] }))).toContain("must be absent from implementation_attempt_history");

    const differentDigestSameReservation = value(createImplementationAttemptAuthority({
      taskId: "T1",
      wave: 1,
      semanticAttempt: 1,
      reservationId: active.reservationId,
      headSha: "d".repeat(40),
      reservedAt: "2026-08-23T00:00:01.000Z",
      taskScopeBaseline: attemptBaseline,
      dirtySetBaseline: repositoryBaseline,
    }));
    expect(differentDigestSameReservation.authorityDigest).not.toBe(active.authorityDigest);
    expect(errorOf(graph({
      ...valid,
      implementation_attempt_history: [receiptFor(differentDigestSameReservation)],
      implementation_retry_protocol: 2,
      implementation_retry_history_start: 0,
    }, { executing_tasks: ["T1"] }))).toContain("must be absent from implementation_attempt_history");
  });

  it("requires the active attempt baseline path set to equal unique(file_list + files_modified)", () => {
    const scopedBaseline = [
      ...attemptBaseline,
      { artifact: "engine/src/prior.ts", snapshot: { kind: "missing" as const } },
    ];
    const active = value(createImplementationAttemptAuthority({
      taskId: "T1", wave: 1, semanticAttempt: 1, reservationId: "scope-reservation",
      headSha: "c".repeat(40), reservedAt: "2026-08-23T00:00:00.000Z",
      taskScopeBaseline: scopedBaseline, dirtySetBaseline: repositoryBaseline,
    }));
    const valid = {
      ...baseTask(),
      files_modified: ["engine/src/prior.ts", "engine/src/a.ts"],
      proof: pendingProof(),
      active_implementation_attempt: active,
      attempt_artifact_baseline: scopedBaseline,
      attempt_repository_baseline: repositoryBaseline,
      reserved_at: active.reservedAt,
    };
    expect(parseTaskGraph(graph(valid, { executing_tasks: ["T1"] })).ok).toBe(true);
    expect(errorOf(graph({
      ...valid,
      attempt_artifact_baseline: attemptBaseline,
    }, { executing_tasks: ["T1"] }))).toContain("unique(file_list + files_modified)");
    expect(errorOf(graph({
      ...valid,
      attempt_artifact_baseline: [
        ...scopedBaseline,
        { artifact: "engine/src/surplus.ts", snapshot: { kind: "missing" } },
      ],
    }, { executing_tasks: ["T1"] }))).toContain("unique(file_list + files_modified)");
  });

  it("refuses an executing Task without attempt authority: a reservation that predates it", () => {
    expect(errorOf(graph({ ...baseTask(), proof: pendingProof() }, { executing_tasks: ["T1"] }))).toContain(
      legacyRefusal('Task "T1" in executing_tasks without active_implementation_attempt'),
    );
  });

  it("rejects orphan reservations with repair guidance, and rejects duplicate receipts", () => {
    expect(errorOf(graph(baseTask(), { executing_tasks: ["T99"] }))).toContain(
      "orphan execution reservation T99",
    );
    const active = authority();
    const receipt = receiptFor(active);
    expect(errorOf(graph({
      ...baseTask(),
      proof: pendingProof(),
      implementation_attempt_history: [receipt, receipt],
    }))).toContain("duplicate receipt IDs");
  });

  it("carries the active attempt's repository baseline as the Task's persistent carry", () => {
    const active = authority("carry-parser");
    const activeTask = {
      ...baseTask(),
      proof: pendingProof(),
      active_implementation_attempt: active,
      attempt_artifact_baseline: attemptBaseline,
      attempt_repository_baseline: repositoryBaseline,
      reserved_at: active.reservedAt,
    };
    const migrated = parseTaskGraph(graph(activeTask, { executing_tasks: ["T1"] }));
    expect(migrated.ok).toBe(true);
    if (migrated.ok) expect(migrated.value.tasks[0]?.repository_baseline).toEqual(repositoryBaseline);
  });

  it("refuses a legacy unresolved-path carry, well-formed or not", () => {
    for (const unresolved of [["foreign.ts"], ["foreign.ts", "foreign.ts"]]) {
      expect(errorOf(graph({
        ...baseTask(),
        proof: pendingProof(),
        repository_baseline: repositoryBaseline,
        unresolved_repository_paths: unresolved,
      }))).toContain(legacyRefusal('Task "T1" carrying unresolved_repository_paths'));
    }
  });
});
