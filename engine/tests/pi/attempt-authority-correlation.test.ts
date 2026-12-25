import { describe, expect, it } from "vitest";
import { applyFailedPiResult, type TaskGraphStore } from "../../../pi/subagent-result";
import {
  createImplementationAttemptAuthority,
  parseIsoInstant,
  parseReservationId,
} from "../../src/core/implementation-completion";
import { taskFixture } from "../fixtures/task-lifecycle";
import { slot } from "../fixtures/pi-reserved-slot";
import { EMPTY_EPOCH } from "../fixtures/problem-report";
import type { TaskGraph } from "../../src/types";
import { parseTaskGraph, type ParsedTaskGraph } from "../../src/state-manager";
import {
  authorizeImplementationSpawn,
  createImplementationAttemptContext,
} from "../../src/core/implementation-retry";
import { preI6DefaultVerificationManifest } from "../../src/core/verification-manifest";

function authority(reservation: string) {
  const instant = parseIsoInstant("2026-08-24T00:00:00.000Z");
  const reservationId = parseReservationId(reservation);
  if (!instant.ok || !reservationId.ok) throw new Error("fixture identity failed");
  const created = createImplementationAttemptAuthority({
    taskId: "T1", wave: 1, semanticAttempt: 1, reservationId: reservationId.value,
    headSha: "1".repeat(40), reservedAt: instant.value,
    taskScopeBaseline: [], dirtySetBaseline: [],
  });
  if (!created.ok) throw new Error(created.error.errors.join("; "));
  return created.value;
}

function initialContext(attempt: ReturnType<typeof authority>, prompt: string) {
  const admission = authorizeImplementationSpawn({ id: "T1" }, prompt, undefined);
  if (!admission.ok) throw new Error(admission.error);
  return createImplementationAttemptContext({ authority: attempt, prompt, admission });
}

function parsedGraph(graph: TaskGraph): ParsedTaskGraph {
  const parsed = parseTaskGraph(graph);
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.value;
}

function store(initial: TaskGraph): TaskGraphStore & { current(): TaskGraph } {
  let state = parsedGraph(initial);
  const updateAndReturn = async <T>(
    mutate: (current: ParsedTaskGraph) => Readonly<{ state: TaskGraph; value: T }>,
  ): Promise<T> => {
    const applied = mutate(state);
    state = parsedGraph(applied.state);
    return applied.value;
  };
  return {
    load: () => state,
    update: async (mutate) => { state = parsedGraph(mutate(state)); },
    updateAndReturn,
    current: () => state,
  };
}

describe("Pi exact implementation authority correlation", () => {
  it("settles an exact failed result with a non-consuming infrastructure receipt", async () => {
    const attempt = authority("pi-failed-attempt");
    const context = initialContext(attempt, "Task ID: T1");
    const graph: TaskGraph = {
      current_phase: "execute",
      verification_manifest: preI6DefaultVerificationManifest(),
      phase_artifacts: {},
      skipped_phases: [],
      spec_file: null,
      plan_file: null,
      current_wave: 1,
      executing_tasks: ["T1"],
      tasks: [taskFixture({
        id: "T1", description: "implementation", agent: "code-implementer-agent",
        wave: 1, status: "pending", depends_on: [], file_list: [],
        active_implementation_attempt: attempt,
        active_implementation_context: context,
        implementation_retry_protocol: 2,
        implementation_retry_history_start: 0,
        artifact_baseline: [],
        attempt_artifact_baseline: [],
        attempt_repository_baseline: [],
        reserved_at: attempt.reservedAt,
      })],
      wave_gates: {},
    };
    const fake = store(graph);

    const result = await applyFailedPiResult({
      store: fake,
      agentType: "code-implementer-agent",
      result: {
        agent: "code-implementer-agent",
        task: "Task ID: T1",
        exitCode: 1,
        stopReason: "error",
        messages: [],
      },
      reservedSlot: slot({
        agentType: "code-implementer-agent",
        taskId: "T1",
        implementationAuthority: attempt,
      }),
      now: "2026-08-24T00:01:00.000Z",
      readLedger: () => EMPTY_EPOCH,
      projectBoundary: { kind: "state-layout", root: process.cwd() },
    });

    expect(result.processingErrors).toEqual([]);
    expect(fake.current().executing_tasks).toEqual([]);
    expect(fake.current().tasks[0]).toMatchObject({
      status: "pending",
      revalidation_required: true,
      implementation_attempt_history: [{
        authorityDigest: attempt.authorityDigest,
        transition: "infrastructure-blocked",
        consumesSemanticAttempt: false,
      }],
    });
    expect(fake.current().tasks[0]?.active_implementation_attempt).toBeUndefined();
    expect(fake.current().tasks[0]?.active_implementation_context).toBeUndefined();
  });

  it("a late failed result cannot release a newer active attempt sharing the Task id", async () => {
    const oldAttempt = authority("pi-old-attempt");
    const replacement = authority("pi-replacement-attempt");
    const replacementContext = initialContext(replacement, "Task ID: T1 replacement");
    const graph: TaskGraph = {
      current_phase: "execute",
      verification_manifest: preI6DefaultVerificationManifest(),
      phase_artifacts: {},
      skipped_phases: [],
      spec_file: null,
      plan_file: null,
      current_wave: 1,
      executing_tasks: ["T1"],
      tasks: [taskFixture({
        id: "T1", description: "implementation", agent: "code-implementer-agent",
        wave: 1, status: "pending", depends_on: [], file_list: [],
        active_implementation_attempt: replacement,
        active_implementation_context: replacementContext,
        attempt_artifact_baseline: [],
        attempt_repository_baseline: [],
        reserved_at: replacement.reservedAt,
      })],
      wave_gates: {},
    };
    const fake = store(graph);

    const result = await applyFailedPiResult({
      store: fake,
      agentType: "code-implementer-agent",
      result: {
        agent: "code-implementer-agent",
        task: "Task ID: T1",
        exitCode: 1,
        stopReason: "error",
        messages: [],
      },
      reservedSlot: slot({
        agentType: "code-implementer-agent",
        taskId: "T1",
        implementationAuthority: oldAttempt,
      }),
      now: "2026-08-24T00:01:00.000Z",
      readLedger: () => EMPTY_EPOCH,
      projectBoundary: { kind: "state-layout", root: process.cwd() },
    });

    expect(result.processingErrors).toEqual([]);
    expect(result.log.join("\n")).toContain("stale");
    expect(fake.current()).toEqual(parsedGraph(graph));
    expect(fake.current().executing_tasks).toEqual(["T1"]);
    expect(fake.current().tasks[0]?.active_implementation_attempt).toEqual(replacement);
    expect(fake.current().tasks[0]?.active_implementation_context).toEqual(replacementContext);
  });
});
