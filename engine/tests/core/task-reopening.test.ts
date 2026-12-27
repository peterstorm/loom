/**
 * Task Reopening: an implemented Task of the active Wave made dispatchable
 * again so a Wave Gate Finding on it can be fixed, without discarding the
 * Wave's other settled evidence.
 */
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import {
  parseTaskReopeningArgs,
  reopenImplementedTasks,
  type TaskReopening,
  type TaskReopeningRefusal,
  type TaskReopeningRequest,
} from "../../src/core/task-reopening";
import { deriveTaskImplementationDispatch } from "../../src/core/task-implementation-dispatch";
import { capturedSpecCheck } from "../../src/core/spec-check";
import { newWaveGate } from "../../src/core/wave-gate-model";
import { parseTaskGraph } from "../../src/state-file-wire";
import type { Task, TaskGraph } from "../../src/types";
import { disposition, fixed } from "../fixtures/advisory-disposition";
import { findingId } from "../fixtures/finding-id";
import { labelledValue, value } from "../fixtures/parse-result";
import {
  createImplementationAttemptAuthority,
  parseImplementationSettlementReceiptId,
} from "../../src/core/implementation-completion";
import { parseOrchestrationRunId } from "../../src/core/orchestration-contract";
import { reopenableWave, type WaveReopeningRefusal } from "../../src/core/task-revalidation";
import {
  activeWaveGateFixture,
  completedWaveGateFixture,
  protectedGraphFixture,
  satisfiedProof,
  taskFixture,
  executingGraphFixture,
} from "../fixtures/task-lifecycle";
import { preI6DefaultVerificationManifest } from "../../src/core/verification-manifest";

const ADVISORY = {
  id: findingId("comment-analyzer-1"),
  agent: "comment-analyzer",
  severity: "advisory" as const,
  file: "src/t1.ts",
  line: 3,
  claim: "the comment contradicts the code",
};

const task = (id: string, wave: number, status: "pending" | "implemented", extra: Partial<Task> = {}): Task => taskFixture({
  id, description: id, agent: "code-implementer-agent", wave, depends_on: [],
  file_list: [`src/${id.toLowerCase()}.ts`], spec_anchors: [], spec_contributions: [],
  status,
  ...(status === "implemented" ? { proof: satisfiedProof([`src/${id.toLowerCase()}.ts`]) } : {}),
  review_status: status === "implemented" ? "passed" : "pending",
  review_generation: 2,
  ...extra,
});

/** A genuine active implementation attempt for `taskId` in Wave 1. */
const attempt = (taskId: string) => labelledValue("implementation attempt", createImplementationAttemptAuthority({
  taskId,
  wave: 1,
  semanticAttempt: 1,
  reservationId: `reopening-${taskId}`,
  headSha: "a".repeat(40),
  reservedAt: "2026-10-25T00:00:00.000Z",
  taskScopeBaseline: [],
  dirtySetBaseline: [],
}));

/** A settlement receipt id seeded with no settlement history: an invalid lineage. */
const RECEIPT_ID = value(parseImplementationSettlementReceiptId("c".repeat(64)));

const ABANDONED = activeWaveGateFixture({
  runId: "run.wave-1-abandoned",
  wave: 1,
  authorityDigest: "a".repeat(64),
  revision: 1,
  terminalOutcome: { kind: "terminal-abandoned", reason: "fix the advisory first", supersededBy: null },
});

/** Wave 1 current with implemented T1 (carrying an advisory) and T2, an
 *  abandoned Wave Gate run over it, and pending T3 in Wave 2. */
function paused(overrides: Partial<TaskGraph> = {}): TaskGraph {
  return protectedGraphFixture({
    spec_trace_version: 2,
    current_phase: "execute",
    verification_manifest: preI6DefaultVerificationManifest(),
    phase_artifacts: {},
    skipped_phases: [],
    spec_file: null,
    plan_file: null,
    current_wave: 1,
    executing_tasks: [],
    tasks: [
      task("T1", 1, "implemented", { findings: [ADVISORY], critical_findings: [], advisory_findings: [ADVISORY.claim] }),
      task("T2", 1, "implemented"),
      task("T3", 2, "pending"),
    ],
    wave_gates: { "1": { ...newWaveGate(), impl_complete: true, tests_passed: true, reviews_complete: true }, "2": newWaveGate() },
    active_wave_gate: ABANDONED,
    ...overrides,
  });
}

const REASON = "comment-analyzer-1: fix the contradicting comment";
/** A request through the operator grammar: Wave 1, T1, `REASON`, and for no Finding of T1, unless overridden. */
const request = (overrides: Partial<{ wave: number; taskIds: readonly string[]; reason: string; grounds: readonly string[] }> = {}): TaskReopeningRequest => {
  const taskIds = overrides.taskIds ?? ["T1"];
  const parsed = parseTaskReopeningArgs([
    "--wave", String(overrides.wave ?? 1),
    ...taskIds.flatMap((id) => ["--task", id]),
    ...(overrides.grounds ?? (taskIds.includes("T1") ? ["--no-finding", "T1"] : [])),
    "--reason", overrides.reason ?? REASON,
  ]);
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.value;
};
const REQUEST = request();

const reopened = (graph: TaskGraph, req = REQUEST): TaskReopening => {
  const result = reopenImplementedTasks(graph, req);
  if (!result.ok) throw new Error(`expected a reopening, got ${result.error.kind}: ${result.error.message}`);
  return result.value;
};
const committed = (graph: TaskGraph, req = REQUEST): TaskGraph => {
  const outcome = reopened(graph, req);
  if (outcome.kind !== "reopened") throw new Error("expected a committed reopening");
  return outcome.graph;
};
const refusal = (graph: TaskGraph, req = REQUEST): TaskReopeningRefusal => {
  const result = reopenImplementedTasks(graph, req);
  if (result.ok) throw new Error(`expected a refusal, got ${result.value.kind}`);
  return result.error;
};
const byId = (graph: TaskGraph, id: string): Task => graph.tasks.find((candidate) => candidate.id === id)!;

describe("parseTaskReopeningArgs", () => {
  it("accepts one wave, repeated distinct tasks and a trimmed reason, in any order", () => {
    expect(parseTaskReopeningArgs(["--reason", "  fix it ", "--task", "T2", "--wave", "3", "--task", "T1"])).toEqual({
      ok: true,
      value: { wave: 3, taskIds: ["T2", "T1"], reason: "fix it", grounds: new Map(), needs: "implementation" },
    });
  });

  it.each([
    [["--wave", "1", "--task", "T1"], "--reason must say why"],
    [["--wave", "1", "--task", "T1", "--reason", "   "], "--reason must say why"],
    [["--wave", "1", "--task", "T1", "--reason", "x".repeat(513)], "--reason is longer than 512 characters"],
    [["--wave", "1", "--reason", "r"], "--task must name at least one implemented Task"],
    [["--task", "T1", "--reason", "r"], "--wave must name the active Wave"],
    [["--wave", "0", "--task", "T1", "--reason", "r"], "--wave must name the active Wave"],
    [["--wave", "1.5", "--task", "T1", "--reason", "r"], "--wave must name the active Wave"],
    [["--wave", "99999999999999999999", "--task", "T1", "--reason", "r"], "--wave must name the active Wave"],
    [["--wave", "1", "--wave", "1", "--task", "T1", "--reason", "r"], "--wave is given twice"],
    [["--wave", "1", "--task", "T1", "--reason", "r", "--reason", "s"], "--reason is given twice"],
    [["--wave", "1", "--task", "T1", "--task", "T1", "--reason", "r"], "--task T1 is given twice"],
    [["--wave", "1", "--task", "T1", "--task", "T2", "--task", "T2", "--reason", "r"], "--task T2 is given twice"],
    [["--wave", "1", "--task", "not a task", "--reason", "r"], "--task"],
    [["--wave", "1", "--task", "--reason", "r"], "--task needs a value"],
    [["--wave", "1", "--task", "T1", "--reason"], "--reason needs a value"],
    [["--wave", "1", "--task", "T1", "--reason", "r", "--json"], "unknown argument '--json'"],
    [["--wave", "1", "--task", "T1", "--reason", "r", "--finding"], "--finding needs a value"],
    [["--wave", "1", "--task", "T1", "--reason", "r", "--finding", "T2:code-reviewer-1"], "--finding T2:code-reviewer-1 is of a Task no --task names"],
  ] as const)("refuses %j", (args, problem) => {
    const parsed = parseTaskReopeningArgs(args);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.error).toContain(problem);
      expect(parsed.error).toContain("Usage: helper orchestration reopen-task");
    }
  });
});

describe("reopenImplementedTasks", () => {
  it("returns the named Task to revalidation, keeps its Findings, and leaves the Wave's other Tasks implemented", () => {
    const outcome = reopened(paused());
    expect(outcome.kind).toBe("reopened");
    if (outcome.kind !== "reopened") return;
    const t1 = byId(outcome.graph, "T1");
    expect(t1).toMatchObject({ status: "pending", revalidation_required: true, review_status: "pending", review_generation: 3 });
    expect(t1.findings).toEqual([ADVISORY]);
    expect(t1.advisory_findings).toEqual([ADVISORY.claim]);
    expect(byId(outcome.graph, "T2").status).toBe("implemented");
    expect(byId(outcome.graph, "T3")).toEqual(byId(paused(), "T3"));
    expect(deriveTaskImplementationDispatch(t1, outcome.graph)).toMatchObject({
      kind: "dispatch",
      dispatch: { kind: "initial-implementation", taskId: "T1", semanticAttempt: 1 },
    });
  });

  it("retires the abandoned run's authority, clears the Wave's gate bits, and audits the reopening", () => {
    const outcome = reopened(paused());
    if (outcome.kind !== "reopened") throw new Error("expected a committed reopening");
    expect(outcome.graph.active_wave_gate).toBeUndefined();
    expect(outcome.graph.active_wave_completion_suite).toBeUndefined();
    expect(outcome.graph.wave_gates["1"]).toMatchObject({ impl_complete: false, tests_passed: null, reviews_complete: false });
    expect(outcome.audit).toEqual({
      schemaVersion: 1,
      kind: "implemented-tasks-reopened",
      wave: 1,
      reopenedTaskIds: ["T1"],
      reason: REQUEST.reason,
      abandonedRunId: ABANDONED.runId,
    });
    expect(outcome.graph.task_reopening_history).toEqual([outcome.audit]);
  });

  it("records no abandoned run when no Wave Gate had registered, and audits Tasks in graph order", () => {
    const outcome = reopened(paused({ active_wave_gate: undefined }), request({ taskIds: ["T2", "T1"] }));
    expect(outcome).toMatchObject({ kind: "reopened", audit: { reopenedTaskIds: ["T1", "T2"], abandonedRunId: null } });
  });

  it("round-trips the reopened graph and its audit through the State File parser", () => {
    const graph = committed(paused());
    const parsed = parseTaskGraph(JSON.parse(JSON.stringify(graph)));
    expect(parsed.ok, parsed.ok ? "" : parsed.error).toBe(true);
    if (parsed.ok) expect(parsed.value.task_reopening_history).toEqual(graph.task_reopening_history);
  });

  it("is idempotent: replaying the committed request while its Tasks await re-implementation changes nothing", () => {
    const graph = committed(paused());
    const replay = reopened(graph);
    expect(replay).toEqual({ kind: "already-reopened", audit: graph.task_reopening_history![0] });
    expect(refusal(graph, request({ reason: "a different reason" })).kind).toBe("not-implemented");
  });

  it("stays idempotent once the reopened Task is re-dispatched and holds a reservation", () => {
    const graph = committed(paused());
    const redispatched: TaskGraph = { ...graph, executing_tasks: ["T1"] };
    expect(reopened(redispatched)).toEqual({ kind: "already-reopened", audit: graph.task_reopening_history![0] });
    expect(refusal(redispatched, request({ taskIds: ["T2"] }))).toMatchObject({ kind: "implementation-active" });
  });

  it("reopens again, with a fresh audit, once the reopened Task was re-implemented", () => {
    const first = committed(paused());
    const reimplemented: TaskGraph = {
      ...first,
      tasks: first.tasks.map((entry) => entry.id === "T1" ? task("T1", 1, "implemented", { review_generation: 3 }) : entry),
    };
    const second = committed(reimplemented);
    expect(second.task_reopening_history).toHaveLength(2);
    expect(second.task_reopening_history![1]).toMatchObject({ reopenedTaskIds: ["T1"], abandonedRunId: null });
  });

  it.each<[string, () => TaskGraph, TaskReopeningRequest, TaskReopeningRefusal["kind"], string]>([
    ["outside execute", () => ({ ...paused(), current_phase: "decompose" }), REQUEST, "not-executing", "execute Phase"],
    ["another Wave", () => paused(), request({ wave: 2, taskIds: ["T3"] }), "wrong-wave", "not the active Wave 1"],
    ["a completed Wave", () => ({
      ...paused({ active_wave_gate: undefined }),
      wave_gate_history: [completedWaveGateFixture({ runId: "run.wave-1", wave: 1 })],
    }), REQUEST, "wave-completed", "reopen-completed-wave"],
    ["a live Wave Gate", () => paused({
      active_wave_gate: activeWaveGateFixture({ runId: "run.live", wave: 1, authorityDigest: "b".repeat(64) }),
    }), REQUEST, "live-wave-gate", "helper orchestration abandon"],
    ["an abandoned run naming a successor", () => paused({
      active_wave_gate: activeWaveGateFixture({
        runId: "run.abandoned", wave: 1, authorityDigest: "b".repeat(64), revision: 1,
        terminalOutcome: { kind: "terminal-abandoned", reason: "replaced", supersededBy: "run.successor" },
      }),
    }), REQUEST, "successor-named", "run.successor"],
    ["an executing Task", () => ({ ...paused(), executing_tasks: ["T2"] }), REQUEST, "implementation-active", "T2"],
    ["a Task holding an active implementation attempt", () => ({
      ...paused(),
      tasks: paused().tasks.map((entry) => entry.id === "T2" ? { ...entry, active_implementation_attempt: attempt("T2") } : entry),
    }), REQUEST, "implementation-active", "T2"],
    ["an abandoned run of another Wave", () => paused({
      active_wave_gate: { ...ABANDONED, runId: value(parseOrchestrationRunId("run.wave-0-abandoned")), wave: 2 },
    }), REQUEST, "live-wave-gate", "run.wave-0-abandoned owns Wave 2"],
    ["an unknown Task", () => paused(), request({ taskIds: ["T9"] }), "unknown-task", "T9"],
    ["a Task of another Wave", () => paused(), request({ taskIds: ["T3"] }), "foreign-task", "Wave 2"],
    ["a pending Task", () => ({
      ...paused(),
      tasks: paused().tasks.map((entry) => entry.id === "T1" ? task("T1", 1, "pending") : entry),
    }), REQUEST, "not-implemented", "T1 is pending"],
    ["a lineage that cannot derive a dispatch", () => ({
      ...paused(),
      tasks: paused().tasks.map((entry) => entry.id === "T1"
        ? task("T1", 1, "implemented", { implementation_retry_predecessor_receipt_id: RECEIPT_ID })
        : entry),
    }), REQUEST, "lineage-not-dispatchable", "invalid-retry"],
  ])("refuses %s", (_name, graph, req, kind, detail) => {
    const before = graph();
    const refused = refusal(before, req);
    expect(refused.kind).toBe(kind);
    expect(refused.message).toContain(detail);
  });

  it("reopens exactly the named implemented Tasks of the Wave, for any choice of them", () => {
    const ids = ["T1", "T2", "T4", "T5"] as const;
    const graph = paused({
      tasks: [...ids.map((id) => task(id, 1, "implemented")), task("T3", 2, "pending")],
    });
    fc.assert(fc.property(fc.subarray([...ids], { minLength: 1 }), (chosen) => {
      const outcome = reopened(graph, request({ taskIds: chosen }));
      if (outcome.kind !== "reopened") throw new Error("expected a committed reopening");
      for (const entry of outcome.graph.tasks) {
        const expected = chosen.includes(entry.id as typeof ids[number]) ? "pending" : byId(graph, entry.id).status;
        expect(entry.status).toBe(expected);
      }
      expect(outcome.audit.reopenedTaskIds).toEqual(ids.filter((id) => chosen.includes(id)));
      expect(reopened(outcome.graph, request({ taskIds: chosen })).kind).toBe("already-reopened");
    }));
  });
});

describe("reopenImplementedTasks names the Findings it is for (ADR-0176)", () => {
  const NAMED = request({ grounds: ["--finding", "T1:comment-analyzer-1"] });
  const FINDINGS = [{ taskId: "T1", findingId: "comment-analyzer-1" }];

  it("records the named Finding in the audit, and reads it back through the State File", () => {
    const graph = committed(paused(), NAMED);
    expect(graph.task_reopening_history).toMatchObject([{ reopenedTaskIds: ["T1"], findings: FINDINGS }]);
    const parsed = parseTaskGraph(JSON.parse(JSON.stringify(graph)));
    expect(parsed.ok, parsed.ok ? "" : parsed.error).toBe(true);
    if (parsed.ok) expect(parsed.value.task_reopening_history).toEqual(graph.task_reopening_history);
  });

  it("refuses to pass over an open Finding, or to name one that is not open", () => {
    expect(refusal(paused(), request({ grounds: [] }))).toMatchObject({ kind: "findings-unnamed", message: expect.stringContaining("T1:comment-analyzer-1") });
    expect(refusal(paused(), request({ grounds: ["--finding", "T1:code-reviewer-1"] })).kind).toBe("finding-not-open");
  });

  it("asks only about the Tasks it reopens", () => {
    expect(reopened(paused(), request({ taskIds: ["T2"] })).audit).not.toHaveProperty("findings");
  });

  it("replays a repeat that names the same Findings, and refuses one that names others, saying which stand", () => {
    const graph = committed(paused(), NAMED);
    expect(reopened(graph, NAMED)).toEqual({ kind: "already-reopened", audit: graph.task_reopening_history?.[0] });
    expect(refusal(graph, REQUEST)).toMatchObject({
      kind: "findings-conflict",
      message: expect.stringContaining("T1 already await the reopening for T1:comment-analyzer-1, and this request is for no named Finding"),
    });
    expect(refusal(committed(paused()), NAMED)).toMatchObject({
      kind: "findings-conflict",
      message: expect.stringContaining("for no named Finding, and this request is for T1:comment-analyzer-1"),
    });
    expect(refusal(graph, request({ reason: "another", grounds: ["--finding", "T1:comment-analyzer-1"] })).kind).toBe("not-implemented");
  });

  it("records how many advisory decisions stood, only when some did and a Finding was named", () => {
    const records = [disposition(), disposition()];
    const graph = committed(paused({ advisory_dispositions: records }), NAMED);
    expect(graph.task_reopening_history).toMatchObject([{ findings: FINDINGS, dispositionsSeen: 2 }]);
    expect(value(parseTaskGraph(JSON.parse(JSON.stringify(graph)))).task_reopening_history).toEqual(graph.task_reopening_history);
    expect(committed(paused(), NAMED).task_reopening_history?.[0]).not.toHaveProperty("dispositionsSeen");
    expect(committed(paused({ advisory_dispositions: records })).task_reopening_history?.[0]).not.toHaveProperty("dispositionsSeen");
  });
});

describe("reopenImplementedTasks in a later review round (ADR-0190)", () => {
  const NAMED = request({ grounds: ["--finding", "T1:comment-analyzer-1"] });
  const FINDING = { kind: "finding", taskId: "T1", findingId: "comment-analyzer-1" } as const;
  const EARLIER_RUN = value(parseOrchestrationRunId("run.wave-1-first"));
  const ORDERED = disposition({ advisory: FINDING, decision: "fixed", target: null, anchor: null, instruction: "yes, fix it" });
  /** Paused again after a first round that reopened T1 for its advisory, over `seen` decisions. */
  const again = (overrides: Partial<TaskGraph> = {}, seen: number = 0): TaskGraph => {
    const [first] = committed(paused({ advisory_dispositions: Array.from({ length: seen }, () => fixed(FINDING)) }), NAMED).task_reopening_history ?? [];
    return paused({ task_reopening_history: first === undefined ? [] : [{ ...first, abandonedRunId: EARLIER_RUN }], ...overrides });
  };

  it("refuses to fix an advisory the round defers by default, and takes it once a fix is recorded in this round", () => {
    const refused = refusal(again(), NAMED);
    expect(refused.kind).toBe("advisory-fix-unrecorded");
    expect(refused.message).toContain("this is review round 2 of Wave 1");
    expect(refused.message).toContain("T1:comment-analyzer-1 has no fixed decision of this round that quotes the operator");
    expect(refusal(again({ advisory_dispositions: [fixed(FINDING)] }), NAMED).kind).toBe("advisory-fix-unrecorded");
    expect(reopened(again({ advisory_dispositions: [ORDERED] }), NAMED).kind).toBe("reopened");
  });

  it("does not take the fix an earlier round recorded", () => {
    expect(refusal(again({ advisory_dispositions: [ORDERED] }, 1), NAMED).kind).toBe("advisory-fix-unrecorded");
    expect(reopened(again({ advisory_dispositions: [ORDERED, ORDERED] }, 1), NAMED).kind).toBe("reopened");
  });

  it("stays free to fix an advisory after the round's first reopening cleared a critical spec-check", () => {
    const critical = again({ spec_check: capturedSpecCheck({ wave: 1, runAt: "t", criticalFindings: ["FR-1 is missing"], highFindings: [] }) });
    const first = committed(critical, request({ taskIds: ["T2"] }));
    expect(first.spec_check).toBeUndefined();
    expect(first.task_reopening_history?.at(-1)).toMatchObject({ specCheckCritical: true });
    expect(value(parseTaskGraph(JSON.parse(JSON.stringify(first)))).task_reopening_history).toEqual(first.task_reopening_history);
    expect(reopened(first, NAMED).kind).toBe("reopened");
    expect(committed(again(), request({ taskIds: ["T2"] })).task_reopening_history?.at(-1)).not.toHaveProperty("specCheckCritical");
  });

  it("names every unrecorded advisory", () => {
    const other = { ...ADVISORY, id: findingId("comment-analyzer-2"), claim: "another" };
    const graph = again({ tasks: [
      task("T1", 1, "implemented", { findings: [ADVISORY, other], critical_findings: [], advisory_findings: [ADVISORY.claim, other.claim] }),
      task("T2", 1, "implemented"),
    ] });
    expect(refusal(graph, request({ grounds: ["--finding", "T1:comment-analyzer-1", "--finding", "T1:comment-analyzer-2"] })).message)
      .toContain("T1:comment-analyzer-1, T1:comment-analyzer-2 have no fixed decision");
  });

  it("asks nothing where a critical is open, in the first round, or of a reopening for no Finding", () => {
    const critical = { ...ADVISORY, id: findingId("code-reviewer-1"), severity: "critical" as const, claim: "broken" };
    const open = again({ tasks: [
      task("T1", 1, "implemented", { findings: [ADVISORY, critical], critical_findings: ["broken"], advisory_findings: [ADVISORY.claim] }),
      task("T2", 1, "implemented"),
    ] });
    expect(reopened(open, NAMED).kind).toBe("reopened");
    expect(reopened(paused(), NAMED).kind).toBe("reopened");
    expect(reopened(again(), REQUEST).kind).toBe("reopened");
  });
});

describe("reopenableWave: the one Wave precondition Contract Revision and Task Reopening share", () => {
  const refused = (graph: TaskGraph): WaveReopeningRefusal => {
    const result = reopenableWave(graph);
    if (result.ok) throw new Error("expected a refusal");
    return result.error;
  };

  it("proves the current Wave, naming the abandoned tombstone the transition retires, or none", () => {
    expect(reopenableWave(paused())).toMatchObject({ ok: true, value: { wave: 1, abandonedRunId: ABANDONED.runId } });
    expect(reopenableWave(paused({ active_wave_gate: undefined }))).toMatchObject({ ok: true, value: { wave: 1, abandonedRunId: null } });
  });

  it("refuses outside the execute Phase before anything else", () => {
    expect(refused({ ...executingGraphFixture(paused(), ["T2"]), current_phase: "decompose" }))
      .toEqual({ kind: "not-executing", phase: "decompose" });
    expect(refused({ ...paused(), current_wave: undefined })).toMatchObject({ kind: "not-executing" });
  });

  it("refuses a live gate, or an abandoned tombstone of another Wave, before reservations", () => {
    const live = activeWaveGateFixture({ runId: "run.live", wave: 1, authorityDigest: "b".repeat(64) });
    expect(refused(executingGraphFixture(paused({ active_wave_gate: live }), ["T2"])))
      .toEqual({ kind: "live-wave-gate", runId: "run.live", wave: 1 });
    expect(refused(paused({ active_wave_gate: { ...ABANDONED, wave: 2 } })))
      .toEqual({ kind: "live-wave-gate", runId: ABANDONED.runId, wave: 2 });
  });

  it("refuses executing Tasks, then current-Wave active attempts, each holder once; another Wave's attempt is not its concern", () => {
    // Built unparsed: a parsed graph names every attempting Task in executing_tasks too.
    const withAttempts = (ids: readonly string[], executing: readonly string[] = []): TaskGraph => ({
      ...paused(),
      executing_tasks: [...executing],
      tasks: paused().tasks.map((entry) => ids.includes(entry.id) ? { ...entry, active_implementation_attempt: attempt(entry.id) } : entry),
    });
    expect(refused(withAttempts(["T1", "T2"], ["T2"]))).toEqual({ kind: "implementation-active", holders: ["T2", "T1"] });
    expect(reopenableWave(withAttempts(["T3"])).ok).toBe(true);
  });
});

describe("task_reopening_history on the State File boundary", () => {
  const audit = {
    schemaVersion: 1,
    kind: "implemented-tasks-reopened",
    wave: 1,
    reopenedTaskIds: ["T1"],
    reason: "fix the advisory",
    abandonedRunId: "run.wave-1-abandoned",
  };
  const named = { ...audit, findings: [{ taskId: "T1", findingId: "code-reviewer-1" }] };
  /** `history` on a graph that holds one advisory disposition. */
  const withHistory = (history: unknown) => parseTaskGraph(JSON.parse(JSON.stringify({
    ...paused({ active_wave_gate: undefined, advisory_dispositions: [disposition()] }),
    task_reopening_history: history,
  })));

  it("parses exact audits", () => {
    const history = [audit, { ...audit, abandonedRunId: null }, { ...named, abandonedRunId: null }, { ...named, abandonedRunId: null, dispositionsSeen: 1 }];
    const parsed = withHistory(history);
    expect(parsed.ok, parsed.ok ? "" : parsed.error).toBe(true);
    if (parsed.ok) expect(parsed.value.task_reopening_history).toEqual(history);
  });

  it.each([
    ["not an array", { ...audit }, "must be an array"],
    ["an unknown field", [{ ...audit, extra: true }], "unknown field(s): extra"],
    ["a wrong kind", [{ ...audit, kind: "completed-wave-reopened-for-review-integrity" }], "invalid schema or kind"],
    ["no reopened Task", [{ ...audit, reopenedTaskIds: [] }], "non-empty array"],
    ["a repeated Task", [{ ...audit, reopenedTaskIds: ["T1", "T1"] }], "more than once"],
    ["a Task of another Wave", [{ ...audit, reopenedTaskIds: ["T3"] }], "T3 is not a Task of Wave 1"],
    ["an untrimmed reason", [{ ...audit, reason: " fix " }], "trimmed non-blank"],
    ["an over-long reason", [{ ...audit, reason: "x".repeat(513) }], "at most 512"],
    ["a malformed run id", [{ ...audit, abandonedRunId: "" }], "abandonedRunId"],
    ["Findings that are no list", [{ ...audit, findings: {} }], "findings must be an array"],
    ["an empty list of Findings", [{ ...audit, findings: [] }], "findings must be a non-empty array"],
    ["a Finding that is no object", [{ ...audit, findings: ["T1:code-reviewer-1"] }], "must be an object"],
    ["a Finding with another field", [{ ...audit, findings: [{ taskId: "T1", findingId: "code-reviewer-1", claim: "c" }] }], "unknown field(s): claim"],
    ["a Finding of a malformed Task id", [{ ...audit, findings: [{ taskId: "one", findingId: "code-reviewer-1" }] }], "taskId"],
    ["a malformed Finding id", [{ ...audit, findings: [{ taskId: "T1", findingId: "code reviewer" }] }], "must be a task-local Finding id"],
    ["a Finding named twice", [{ ...audit, findings: [{ taskId: "T1", findingId: "code-reviewer-1" }, { taskId: "T1", findingId: "code-reviewer-1" }] }], "names a Finding more than once"],
    ["a Finding of a Task not reopened", [{ ...audit, findings: [{ taskId: "T2", findingId: "code-reviewer-1" }] }], "T2 is not among"],
    ["a disposition count without Findings", [{ ...audit, dispositionsSeen: 1 }], "task_reopening_history[0].dispositionsSeen is recorded only beside findings"],
    ["a spec-check critical that is not true", [{ ...audit, specCheckCritical: false }], "task_reopening_history[0].specCheckCritical must be true when present"],
    ["a disposition count of zero", [{ ...named, dispositionsSeen: 0 }], "task_reopening_history[0].dispositionsSeen must be a positive integer when present"],
    ["a fractional disposition count", [{ ...named, dispositionsSeen: 1.5 }], "dispositionsSeen must be a positive integer when present"],
    ["a disposition count that is no number", [{ ...named, dispositionsSeen: "1" }], "dispositionsSeen must be a positive integer when present"],
    ["a disposition count above the records held", [audit, { ...named, abandonedRunId: null, dispositionsSeen: 2 }], "task_reopening_history[1].dispositionsSeen is 2, but advisory_dispositions holds 1 records"],
    ["one run in two audits", [audit, audit], "one abandoned Wave Gate run in two audits"],
  ])("refuses %s", (_name, history, problem) => {
    const parsed = withHistory(history);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.error).toContain(problem);
  });
});
