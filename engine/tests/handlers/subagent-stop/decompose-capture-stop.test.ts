/**
 * The decompose stop on either harness (ADR-0129, loom#328 B11): the agent's
 * answer is admitted where it is produced and its outcome recorded as the
 * TaskGraph's `decompose_capture`, through an in-memory store standing in for
 * the locked State File.
 */

import { afterEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  captureDecomposeStop,
  type DecomposeAnswer,
  type DecomposeCaptureStore,
} from "../../../src/handlers/subagent-stop/decompose-capture-stop";
import { DECOMPOSE_CAPTURE_ATTEMPTS, decompositionDigest, renderDecomposeRetryBlock } from "../../../src/core/decompose-capture";
import { productionModelBindingDeps } from "../../../src/handlers/helpers/validate-model-bindings";
import { preI6DefaultVerificationManifest } from "../../../src/core/verification-manifest";
import type { TaskGraph } from "../../../src/types";
import { canonicalTempDir } from "../../fixtures/canonical-temp-dir";
import { MISSING_DEPENDS_ON, singleTaskPayload } from "../../fixtures/decompose-capture";

let dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs = [];
  delete process.env.CLAUDE_PROJECT_DIR;
});

/** A Git repository with a decompose-phase TaskGraph over a model-free plan. */
function project() {
  const dir = canonicalTempDir("loom-decompose-stop-");
  dirs.push(dir);
  execFileSync("git", ["init", "--quiet"], { cwd: dir });
  const plan = join(dir, "plan.md");
  writeFileSync(plan, "# Plan\n\nNo models.\n");
  const statePath = join(dir, ".claude", "state", "active_task_graph.json");
  mkdirSync(dirname(statePath), { recursive: true });
  process.env.CLAUDE_PROJECT_DIR = dir;
  const graph: TaskGraph = {
    current_phase: "decompose",
    verification_manifest: preI6DefaultVerificationManifest(),
    phase_artifacts: {},
    skipped_phases: [],
    spec_file: null,
    plan_file: plan,
    tasks: [],
    wave_gates: {},
  };
  return { plan, statePath, graph };
}

/** An in-memory store; `leaveDecompose` moves the phase on just before the locked write. */
function memoryStore(initial: TaskGraph, options: Readonly<{ leaveDecompose?: boolean }> = {}) {
  let state = initial;
  const store: DecomposeCaptureStore = {
    load: () => state,
    updateAndReturn: async (mutate) => {
      const locked: TaskGraph = options.leaveDecompose === true ? { ...state, current_phase: "execute" } : state;
      const { state: next, value } = mutate(locked);
      state = next;
      return value;
    },
  };
  return { store, current: () => state };
}

/** The admissible one-Task answer. */
const payload = (plan: string) => singleTaskPayload(plan);

const text = (value: unknown): DecomposeAnswer => ({ ok: true, text: JSON.stringify(value) });

const stop = (store: DecomposeCaptureStore, statePath: string, answer: DecomposeAnswer, handedBack = false, agentId = "a1") =>
  captureDecomposeStop({ store, statePath, agentId, answer, handedBack, now: "2026-12-06T00:00:00.000Z" });

describe("captureDecomposeStop", () => {
  it("admits and records an answer that meets every obligation, bound to its digest", async () => {
    const { plan, statePath, graph } = project();
    const { store, current } = memoryStore(graph);
    const answer = payload(plan);

    const outcome = await stop(store, statePath, text(answer));

    const digest = decompositionDigest(answer);
    expect(outcome).toEqual({
      kind: "admitted",
      message: `decompose-agent's decomposition is admitted and captured (digest ${digest}). Pipe its reply, unchanged, ` +
        "to populate-task-graph; any other payload is refused",
    });
    expect(current().decompose_capture).toEqual({ kind: "admitted", payloadSha256: digest, agentId: "a1", attempt: 1 });
    expect(current().tasks).toEqual([]);
  });

  it("holds a live agent open with every defect, then settles refused on the last attempt", async () => {
    const { plan, statePath, graph } = project();
    const { store, current } = memoryStore(graph);
    const defective = singleTaskPayload(plan, { extra: true });
    const defects = [
      "Task T1: unknown field \"extra\"; a decompose Task carries exactly id, description, agent, wave, depends_on, spec_anchors, " +
        "spec_contributions, verification_policy, plan_context, file_list, judged_paths, plan_obligations, pinning_waivers",
      MISSING_DEPENDS_ON,
    ] as const;

    for (let attempt = 1; attempt < DECOMPOSE_CAPTURE_ATTEMPTS; attempt += 1) {
      const held = await stop(store, statePath, text(defective));
      expect(held.kind).toBe("hold-open");
      expect(held.message).toContain(renderDecomposeRetryBlock(defects));
      expect(held.message).toContain(`This was attempt ${attempt} of ${DECOMPOSE_CAPTURE_ATTEMPTS}`);
      expect(current().decompose_capture).toEqual({ kind: "refused", agentId: "a1", attempt, defects });
    }
    const settled = await stop(store, statePath, text(defective));
    expect(settled.kind).toBe("refused");
    expect(settled.message).toContain("Re-spawn decompose-agent with this block appended to its prompt verbatim");
    expect(current().decompose_capture).toMatchObject({ kind: "refused", attempt: DECOMPOSE_CAPTURE_ATTEMPTS });
  });

  it("settles a handed-back agent's refused answer at once, and a new agent starts at attempt 1", async () => {
    const { plan, statePath, graph } = project();
    const { store, current } = memoryStore(graph);
    const defective = singleTaskPayload(plan, {});

    expect((await stop(store, statePath, text(defective), true)).kind).toBe("refused");
    expect(current().decompose_capture).toEqual({ kind: "refused", agentId: "a1", attempt: 1, defects: [MISSING_DEPENDS_ON] });

    expect((await stop(store, statePath, text(payload(plan)), false, "a2")).kind).toBe("admitted");
    expect(current().decompose_capture).toMatchObject({ kind: "admitted", agentId: "a2", attempt: 1 });
  });

  it("refuses prose and a missing final message as defects the agent can fix", async () => {
    const { statePath, graph } = project();
    const { store, current } = memoryStore(graph);

    const prose = await stop(store, statePath, { ok: true, text: "Here is the graph: {}" });
    expect(prose.kind).toBe("hold-open");
    expect(prose.message).toContain("the final message is not one JSON value");
    expect(current().decompose_capture).toMatchObject({ kind: "refused", attempt: 1 });

    const silent = await stop(store, statePath, { ok: false, defect: "no final message" });
    expect(silent.message).toContain("no final message");
    expect(current().decompose_capture).toMatchObject({ kind: "refused", attempt: 2, defects: ["no final message"] });
  });

  it("records nothing when the run is not in decompose, or leaves it before the locked write", async () => {
    const { plan, statePath, graph } = project();
    const outside = memoryStore({ ...graph, current_phase: "execute" });
    expect(await stop(outside.store, statePath, text(payload(plan)))).toEqual({
      kind: "failed",
      message: "decompose capture failed: the run is in phase execute, not decompose; nothing was recorded, so populate-task-graph will refuse",
    });
    expect(outside.current().decompose_capture).toBeUndefined();

    const racing = memoryStore(graph, { leaveDecompose: true });
    expect((await stop(racing.store, statePath, text(payload(plan)))).message)
      .toContain("the phase left decompose before the capture was recorded");
    expect(racing.current().decompose_capture).toBeUndefined();
  });

  it("records nothing when admission cannot observe the plan: unavailability is not the agent's defect", async () => {
    const { plan, statePath, graph } = project();
    const { store, current } = memoryStore(graph);
    const outcome = await captureDecomposeStop({
      store, statePath, agentId: "a1", answer: text(payload(plan)), handedBack: false, now: "2026-12-06T00:00:00.000Z",
      bindingDeps: { ...productionModelBindingDeps, readPlan: () => ({ ok: false, error: "EACCES" }) },
    });
    expect(outcome.kind).toBe("failed");
    expect(outcome.message).toContain("EACCES");
    expect(current().decompose_capture).toBeUndefined();
  });
});
