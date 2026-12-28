import { describe, expect, it } from "vitest";
import { withAnswerFormat } from "../../src/core/answer-formats";
import type { SpawnAdmission } from "../../src/core/spawn-admission";
import { prepareSpawnBatch, type SpawnPreparationPorts } from "../../../pi/spawn-preparation";
import type { SpawnBatchGraphObservation, SpawnBatchGraphRefusal } from "../../../pi/spawn-graph";
import { writePiSpawnTask } from "../../../pi/tool-input";
import { failure, success } from "../../src/core/orchestration-contract/identity";
import { parseReviewRequestMarker, renderReviewRequestMarker } from "../../src/core/review-request-marker";
import {
  describeReviewRequestRefusal,
  type ReviewRequestRefusal,
} from "../../src/handlers/helpers/programs/review-request";
import type { RequestId } from "../../src/core/orchestration-contract";
import { catalogAuthority } from "../fixtures/reviewer-request";

type Call = Readonly<{ port: string; detail: unknown }>;

const REVIEW_REQUEST = "request:prep-reviewer:1" as RequestId;

/** Plain fakes for every port, recording the order the pipeline calls them in.
 *  The task writer rewrites the payload the pipeline observed in place, as the
 *  shell writes Pi's live argument object. */
function fakePorts(overrides: Partial<{
  observed: SpawnBatchGraphObservation;
  runtimeActive: boolean;
  admission: SpawnAdmission;
  renderFails: boolean;
  reviewRefusal: ReviewRequestRefusal;
}> = {}): { ports: SpawnPreparationPorts; calls: Call[] } {
  const calls: Call[] = [];
  let payload: Record<string, unknown> | null = null;
  const ports: SpawnPreparationPorts = {
    observeGraph: (input) => {
      payload = input as Record<string, unknown>;
      calls.push({ port: "observeGraph", detail: structuredClone(input) });
      return overrides.observed ?? success({ kind: "runtime" });
    },
    runtimeGraph: {
      active: overrides.runtimeActive ?? false,
      path: () => {
        calls.push({ port: "runtimeGraphPath", detail: null });
        return "/runtime/.claude/state/active_task_graph.json";
      },
    },
    expandReviewRequest: async (task, agent) => {
      calls.push({ port: "expandReviewRequest", detail: { task, agent } });
      const parsed = parseReviewRequestMarker(task);
      if (parsed.kind !== "marker") return { kind: "none" };
      if (overrides.reviewRefusal !== undefined) return { kind: "refused", refusal: overrides.reviewRefusal };
      const authority = catalogAuthority({ role: "code-reviewer", program: "wave-gate", requestId: parsed.requestId, runId: "run.prep" });
      const run = { runsRoot: "/runs", runDirectory: "/runs/run.prep" };
      return { kind: "expanded", run, authority, task: `issued ${parsed.requestId}` };
    },
    renderBrief: (graphPath, { taskId, operatorNotes }) => {
      calls.push({ port: "renderBrief", detail: { graphPath, taskId, operatorNotes } });
      return overrides.renderFails
        ? { ok: false, error: `Task ${taskId} is not owed a dispatch` }
        : {
            ok: true,
            value: {
              taskId,
              agent: "code-implementer-agent",
              dispatch: { kind: "initial-implementation", taskId, semanticAttempt: 1, promptAppendix: null },
              prompt: `rendered ${taskId}`,
            },
          };
    },
    rewriteTask: (address, task) => {
      calls.push({ port: "rewriteTask", detail: { address, task } });
      if (payload === null) throw new Error("the pipeline rewrote a task before observing the batch");
      writePiSpawnTask(payload, address, task);
    },
    admit: (input, graph, _enterGuard, engineBriefs) => {
      calls.push({ port: "admit", detail: { input: structuredClone(input), graph, engineBriefs: [...engineBriefs] } });
      return overrides.admission ?? { kind: "pass-through" };
    },
  };
  return { ports, calls };
}

const markerBatch = (): Record<string, unknown> => ({
  tasks: [
    { agent: "code-reviewer", task: "Review T4." },
    { agent: "code-implementer-agent", task: "LOOM_IMPLEMENTATION_BRIEF: T5" },
  ],
});

/** A batch carrying both markers: a review request and an implementation brief. */
const bothMarkersBatch = (): Record<string, unknown> => ({
  tasks: [
    { agent: "code-reviewer", task: renderReviewRequestMarker(REVIEW_REQUEST) },
    { agent: "code-implementer-agent", task: "LOOM_IMPLEMENTATION_BRIEF: T5" },
  ],
});

describe("prepareSpawnBatch", () => {
  it("observes, then expands against the observed graph, then admits — in that order", async () => {
    const { ports, calls } = fakePorts({ observed: success({ kind: "spawn", graphPath: "/worktree/graph.json" }) });
    const input = markerBatch();
    expect(await prepareSpawnBatch(input, ports)).toEqual({ kind: "pass-through" });
    expect(calls.map(({ port }) => port)).toEqual([
      "observeGraph", "expandReviewRequest", "expandReviewRequest", "renderBrief", "rewriteTask", "admit",
    ]);
    expect(calls[3]!.detail).toEqual({ graphPath: "/worktree/graph.json", taskId: "T5", operatorNotes: [] });
    expect(calls[4]!.detail).toEqual({ address: { mode: "parallel", index: 1 }, task: "rendered T5" });
  });

  it("expands a review request marker, then a brief marker, before admission sees the batch", async () => {
    const { ports, calls } = fakePorts();
    const input = bothMarkersBatch();
    expect(await prepareSpawnBatch(input, ports)).toEqual({ kind: "pass-through" });
    expect(calls.map(({ port }) => port)).toEqual([
      "observeGraph", "runtimeGraphPath", "expandReviewRequest", "expandReviewRequest", "renderBrief", "rewriteTask", "rewriteTask", "admit",
    ]);
    expect(calls.filter(({ port }) => port === "rewriteTask").map(({ detail }) => detail)).toEqual([
      { address: { mode: "parallel", index: 0 }, task: `issued ${REVIEW_REQUEST}` },
      { address: { mode: "parallel", index: 1 }, task: "rendered T5" },
    ]);
    // Every gate of the admission judges the expanded bytes, never a marker.
    expect(calls.find(({ port }) => port === "admit")?.detail).toMatchObject({
      input: { tasks: [{ agent: "code-reviewer", task: `issued ${REVIEW_REQUEST}` }, { agent: "code-implementer-agent", task: "rendered T5" }] },
    });
    expect(input).toEqual({
      tasks: [{ agent: "code-reviewer", task: `issued ${REVIEW_REQUEST}` }, { agent: "code-implementer-agent", task: "rendered T5" }],
    });
  });

  it("tells the admission which tasks are engine-rendered briefs, and only those", async () => {
    const { ports, calls } = fakePorts();
    await prepareSpawnBatch(bothMarkersBatch(), ports);
    expect(calls.find(({ port }) => port === "admit")?.detail).toMatchObject({ engineBriefs: ["rendered T5"] });

    const plain = fakePorts();
    await prepareSpawnBatch({ agent: "code-reviewer", task: "Review ab:outcome:{incidentId}." }, plain.ports);
    expect(plain.calls.find(({ port }) => port === "admit")?.detail).toMatchObject({ engineBriefs: [] });
  });

  it("tells a spawned role its answer format before admission, which still judges the parent's text in it", async () => {
    const { ports, calls } = fakePorts();
    const task = withAnswerFormat("security-critic-agent", "Judge the ledger.");
    const input = { agent: "security-critic-agent", task: "Judge the ledger." };
    expect(await prepareSpawnBatch(input, ports)).toEqual({ kind: "pass-through" });
    expect(task).not.toBe("Judge the ledger.");
    expect(calls.find(({ port }) => port === "admit")?.detail).toMatchObject({ input: { task }, engineBriefs: [] });

    const boom = new Error("disk gone");
    expect(await prepareSpawnBatch({ agent: "security-critic-agent", task: "Judge." }, {
      ...fakePorts().ports,
      rewriteTask: () => { throw boom; },
    })).toEqual({ kind: "crashed", guard: "answer-format", cause: boom });
  });

  it("refuses a batch whose review request cannot expand before rendering a brief, with no rewrite applied", async () => {
    const refusal: ReviewRequestRefusal = { kind: "unknown", requestId: REVIEW_REQUEST, reason: "no Pi session run binding issued it" };
    const { ports, calls } = fakePorts({ reviewRefusal: refusal });
    const input = bothMarkersBatch();
    expect(await prepareSpawnBatch(input, ports)).toEqual({
      kind: "block",
      guard: "review-request-expansion",
      reason: `BLOCKED: spawn item 1 (code-reviewer): ${describeReviewRequestRefusal(refusal)}`,
    });
    expect(calls.map(({ port }) => port)).toEqual(["observeGraph", "runtimeGraphPath", "expandReviewRequest"]);
    expect(input).toEqual(bothMarkersBatch());
  });

  it("refuses an unrenderable brief before any rewrite, the review request's included", async () => {
    const { ports, calls } = fakePorts({ renderFails: true });
    const input = bothMarkersBatch();
    expect(await prepareSpawnBatch(input, ports)).toEqual({
      kind: "block",
      guard: "implementation-brief-expansion",
      reason: "BLOCKED: spawn item 2 cannot expand its implementation brief: Task T5 is not owed a dispatch",
    });
    expect(calls.map(({ port }) => port)).not.toContain("rewriteTask");
    expect(input).toEqual(bothMarkersBatch());
  });

  it("lets a spawn-cwd graph govern the batch without resolving the runtime graph", async () => {
    const admission: SpawnAdmission = { kind: "admit", itemAdmissions: [], needsTaskGraphLifecycle: true };
    const { ports, calls } = fakePorts({ observed: success({ kind: "spawn", graphPath: "/worktree/graph.json" }), admission });
    const prepared = await prepareSpawnBatch({ agent: "code-reviewer", task: "Review." }, ports);
    expect(prepared).toEqual({
      kind: "admit",
      graph: { active: true, path: "/worktree/graph.json", spawnGraphPath: "/worktree/graph.json" },
      admission,
    });
    expect(calls.map(({ port }) => port)).not.toContain("runtimeGraphPath");
  });

  it("falls back to the runtime graph's polarity and path when no spawn graph governs", async () => {
    const admission: SpawnAdmission = { kind: "admit", itemAdmissions: [], needsTaskGraphLifecycle: false };
    for (const runtimeActive of [true, false]) {
      const { ports } = fakePorts({ runtimeActive, admission });
      expect(await prepareSpawnBatch({ agent: "code-reviewer", task: "Review." }, ports)).toEqual({
        kind: "admit",
        graph: { active: runtimeActive, path: "/runtime/.claude/state/active_task_graph.json", spawnGraphPath: null },
        admission,
      });
    }
  });

  // Every refusal the observation can return, one per kind: each blocks the
  // whole batch, by its reason, before anything is expanded or admitted.
  const refusals: readonly SpawnBatchGraphRefusal[] = [
    { kind: "diverged", reason: "items resolve to diverging graphs" },
    { kind: "unresolvable-cwd", reason: "declared working directory /gone cannot be resolved: ENOENT: no such file or directory, realpath '/gone'" },
    { kind: "git-unobservable", reason: "the repository holding /repo cannot be observed: git rev-parse failed (exit 128) for /repo" },
  ];

  it.each(refusals)("refuses a $kind batch before expanding or admitting anything", async (refusal) => {
    const { ports, calls } = fakePorts({ observed: failure(refusal) });
    expect(await prepareSpawnBatch(bothMarkersBatch(), ports)).toEqual({
      kind: "block",
      guard: "parse-pi-subagent-batch",
      reason: `BLOCKED: ${refusal.reason}.`,
    });
    expect(calls.map(({ port }) => port)).toEqual(["observeGraph"]);
  });

  it("refuses an unrenderable brief before admission, with no rewrite applied", async () => {
    const { ports, calls } = fakePorts({ renderFails: true });
    expect(await prepareSpawnBatch(markerBatch(), ports)).toEqual({
      kind: "block",
      guard: "implementation-brief-expansion",
      reason: "BLOCKED: spawn item 2 cannot expand its implementation brief: Task T5 is not owed a dispatch",
    });
    expect(calls.map(({ port }) => port)).toEqual(["observeGraph", "runtimeGraphPath", "expandReviewRequest", "expandReviewRequest", "renderBrief"]);
  });

  it("carries the admission core's own block guard and reason", async () => {
    const { ports } = fakePorts({ admission: { kind: "block", guard: "agent-scope", reason: "scope refused" } });
    expect(await prepareSpawnBatch(markerBatch(), ports)).toEqual({ kind: "block", guard: "agent-scope", reason: "scope refused" });
  });

  it("names the guard that was executing when a port crashes", async () => {
    const boom = new Error("disk gone");
    const crashingObserve = fakePorts();
    expect(await prepareSpawnBatch(markerBatch(), {
      ...crashingObserve.ports,
      observeGraph: () => { throw boom; },
    })).toEqual({ kind: "crashed", guard: "parse-pi-subagent-batch", cause: boom });

    const crashingReviewExpansion = fakePorts();
    expect(await prepareSpawnBatch(bothMarkersBatch(), {
      ...crashingReviewExpansion.ports,
      expandReviewRequest: async () => { throw boom; },
    })).toEqual({ kind: "crashed", guard: "review-request-expansion", cause: boom });

    const crashingRender = fakePorts();
    expect(await prepareSpawnBatch(bothMarkersBatch(), {
      ...crashingRender.ports,
      renderBrief: () => { throw boom; },
    })).toEqual({ kind: "crashed", guard: "implementation-brief-expansion", cause: boom });

    // A failed write is attributed to the marker kind whose rewrite it was.
    const crashingRewrite = fakePorts();
    expect(await prepareSpawnBatch(markerBatch(), {
      ...crashingRewrite.ports,
      rewriteTask: () => { throw boom; },
    })).toEqual({ kind: "crashed", guard: "implementation-brief-expansion", cause: boom });
    const crashingReviewRewrite = fakePorts();
    expect(await prepareSpawnBatch(bothMarkersBatch(), {
      ...crashingReviewRewrite.ports,
      rewriteTask: () => { throw boom; },
    })).toEqual({ kind: "crashed", guard: "review-request-expansion", cause: boom });

    // Admission work before any I/O port stamps a gate stays attributed to the
    // last marker kind, exactly like the routing-context read the shell does there,
    // whether or not the batch carried a marker.
    const crashingAdmissionSetup = fakePorts();
    expect(await prepareSpawnBatch({ agent: "code-reviewer", task: "Review." }, {
      ...crashingAdmissionSetup.ports,
      admit: () => { throw boom; },
    })).toEqual({ kind: "crashed", guard: "implementation-brief-expansion", cause: boom });
    expect(await prepareSpawnBatch(markerBatch(), {
      ...crashingAdmissionSetup.ports,
      admit: () => { throw boom; },
    })).toEqual({ kind: "crashed", guard: "implementation-brief-expansion", cause: boom });

    const crashingAdmissionPort = fakePorts();
    expect(await prepareSpawnBatch(markerBatch(), {
      ...crashingAdmissionPort.ports,
      admit: (_input, _graph, enterGuard) => {
        enterGuard("validate-phase-order");
        throw boom;
      },
    })).toEqual({ kind: "crashed", guard: "validate-phase-order", cause: boom });
  });
});
