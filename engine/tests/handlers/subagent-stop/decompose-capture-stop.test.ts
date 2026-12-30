/**
 * The decompose stop on either harness (ADR-0129, loom#328 B11): the agent's
 * answer is admitted where it is produced and its outcome recorded as the
 * TaskGraph's `decompose_capture`, through an in-memory store standing in for
 * the locked State File.
 */

import { afterEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  captureDecomposeStop,
  type DecomposeAnswer,
  type DecomposeCaptureStore,
} from "../../../src/handlers/subagent-stop/decompose-capture-stop";
import {
  DECOMPOSE_CAPTURE_ATTEMPTS,
  decomposeReplyOf,
  renderDecomposeRetryBlock,
  type AgentLiveness,
  type DecomposeAgentId,
  type DecomposeCapture,
} from "../../../src/core/decompose-capture";
import { artifactDigestOfBytes } from "../../../src/core/digest";
import type { JsonValue } from "../../../src/core/review-packet";
import { modelBindingDepsAt } from "../../../src/handlers/helpers/validate-model-bindings";
import { preI6DefaultVerificationManifest } from "../../../src/core/verification-manifest";
import type { TaskGraph } from "../../../src/types";
import { canonicalTempDir } from "../../fixtures/canonical-temp-dir";
import { graphOfUnknownProject, repositoryElsewhere, unknownProjectOf } from "../../fixtures/graph-project";
import { AFFECTED_RUNNER } from "../../fixtures/stop-check-runners";
import { collectingAllBut, collectionUndetermined } from "../../fixtures/test-collection";
import { decomposeAgentId, MISSING_DEPENDS_ON, singleTaskPayload } from "../../fixtures/decompose-capture";

let dirs: string[] = [];
const originalCwd = process.cwd();

afterEach(() => {
  process.chdir(originalCwd);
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
  return { plan, statePath, graph, planDigest: artifactDigestOfBytes(readFileSync(plan)) };
}

/**
 * An in-memory store. `underLock` rewrites the graph the locked write reads,
 * standing in for a concurrent writer between the stop's read and its lock.
 */
function memoryStore(initial: TaskGraph, underLock: (state: TaskGraph) => TaskGraph = (state) => state) {
  let state = initial;
  const store: DecomposeCaptureStore = {
    load: () => state,
    updateAndReturn: async (mutate) => {
      const { state: next, value } = mutate(underLock(state));
      state = next;
      return value;
    },
  };
  return { store, current: () => state };
}

/** The admissible one-Task answer. */
const payload = (plan: string) => singleTaskPayload(plan);

const text = (value: JsonValue): DecomposeAnswer => ({ ok: true, text: JSON.stringify(value) });

const LIVE: AgentLiveness = { kind: "live" };
const HANDED_BACK: AgentLiveness = { kind: "handed-back" };
const A1 = decomposeAgentId("a1");

const stop = (store: DecomposeCaptureStore, statePath: string, answer: DecomposeAnswer, liveness: AgentLiveness = LIVE, agentId: DecomposeAgentId = A1) =>
  captureDecomposeStop({ store, statePath, agentId, answer, liveness, now: "2026-12-06T00:00:00.000Z" });

const messageOf = (outcome: Awaited<ReturnType<typeof stop>>): string => ("message" in outcome ? outcome.message : "");

describe("captureDecomposeStop", () => {
  it("admits and records an answer that meets every obligation, bound to its digest", async () => {
    const { plan, statePath, graph } = project();
    const { store, current } = memoryStore(graph);
    const answer = payload(plan);

    const outcome = await stop(store, statePath, text(answer));

    const digest = decomposeReplyOf(answer).digest;
    expect(outcome).toEqual({
      kind: "admitted",
      message: `decompose-agent's decomposition is admitted and captured (digest ${digest}). Pipe its reply, unchanged, ` +
        "to populate-task-graph; any other payload is refused.",
    });
    expect(current().decompose_capture).toEqual({ kind: "admitted", payloadSha256: digest, agentId: "a1", attempt: 1 });
    expect(current().tasks).toEqual([]);
  });

  it("holds a live agent open with every defect, then settles refused on the last attempt, bound to the run's plan", async () => {
    const { plan, statePath, graph, planDigest } = project();
    const { store, current } = memoryStore(graph);
    const defective = singleTaskPayload(plan, { extra: true });
    const defects = [
      "Task T1: unknown field \"extra\"; a decompose Task carries exactly id, description, agent, wave, depends_on, spec_anchors, " +
        "spec_contributions, verification_policy, plan_context, file_list, judged_paths, plan_obligations, pinning_waivers, removed_symbols, reshaped_types, deleted_files, may_change_files",
      MISSING_DEPENDS_ON,
    ] as const;

    for (let attempt = 1; attempt < DECOMPOSE_CAPTURE_ATTEMPTS; attempt += 1) {
      const held = await stop(store, statePath, text(defective));
      expect(held.kind).toBe("hold-open");
      expect(messageOf(held)).toContain(renderDecomposeRetryBlock(defects));
      expect(messageOf(held)).toContain(`This was attempt ${attempt} of ${DECOMPOSE_CAPTURE_ATTEMPTS}`);
      expect(current().decompose_capture).toEqual({ kind: "refused", agentId: "a1", attempt, defects, planSha256: planDigest });
    }
    const settled = await stop(store, statePath, text(defective));
    expect(settled.kind).toBe("refused");
    expect(messageOf(settled)).toContain("Re-spawn decompose-agent with this block appended to its prompt verbatim");
    expect(current().decompose_capture).toMatchObject({ kind: "refused", attempt: DECOMPOSE_CAPTURE_ATTEMPTS });
  });

  it("settles a handed-back agent's refused answer at once, and a new agent starts at attempt 1", async () => {
    const { plan, statePath, graph, planDigest } = project();
    const { store, current } = memoryStore(graph);
    const defective = singleTaskPayload(plan, {});

    expect((await stop(store, statePath, text(defective), HANDED_BACK)).kind).toBe("refused");
    expect(current().decompose_capture)
      .toEqual({ kind: "refused", agentId: "a1", attempt: 1, defects: [MISSING_DEPENDS_ON], planSha256: planDigest });

    expect((await stop(store, statePath, text(payload(plan)), LIVE, decomposeAgentId("a2"))).kind).toBe("admitted");
    expect(current().decompose_capture).toMatchObject({ kind: "admitted", agentId: "a2", attempt: 1 });
  });

  it("binds a refusal to no plan when the run records none", async () => {
    const { plan, statePath, graph } = project();
    const { store, current } = memoryStore({ ...graph, plan_file: null });
    await stop(store, statePath, text(singleTaskPayload(plan, {})), HANDED_BACK);
    expect(current().decompose_capture).toMatchObject({ kind: "refused", planSha256: null });
  });

  it("refuses prose and a missing final message as defects the agent can fix", async () => {
    const { statePath, graph } = project();
    const { store, current } = memoryStore(graph);

    const prose = await stop(store, statePath, { ok: true, text: "Here is the graph: {}" });
    expect(prose.kind).toBe("hold-open");
    expect(messageOf(prose)).toContain("the final message is not one JSON value");
    expect(current().decompose_capture).toMatchObject({ kind: "refused", attempt: 1 });

    const silent = await stop(store, statePath, { ok: false, defect: "no final message" });
    expect(messageOf(silent)).toContain("no final message");
    expect(current().decompose_capture).toMatchObject({ kind: "refused", attempt: 2, defects: ["no final message"] });
  });

  it("says the run is not in decompose, recording nothing, so the harness settles it as a phase result", async () => {
    const { plan, statePath, graph } = project();
    const outside = memoryStore({ ...graph, current_phase: "execute" });
    expect(await stop(outside.store, statePath, text(payload(plan)))).toEqual({ kind: "not-in-decompose", phase: "execute" });
    expect(outside.current().decompose_capture).toBeUndefined();
  });

  it("records nothing when the run leaves decompose before the locked write", async () => {
    const { plan, statePath, graph } = project();
    const racing = memoryStore(graph, (state) => ({ ...state, current_phase: "execute" }));
    expect(messageOf(await stop(racing.store, statePath, text(payload(plan)))))
      .toContain("the phase left decompose (now execute) before the capture was recorded");
    expect(racing.current().decompose_capture).toBeUndefined();
  });

  it("counts the attempt from the record read under the lock, so a concurrent refusal of the same agent is not lost", async () => {
    const { plan, statePath, graph, planDigest } = project();
    const concurrent: DecomposeCapture = { kind: "refused", agentId: A1, attempt: 1, defects: [MISSING_DEPENDS_ON], planSha256: planDigest };
    const { store, current } = memoryStore(graph, (state) => ({ ...state, decompose_capture: concurrent }));

    const outcome = await stop(store, statePath, text(singleTaskPayload(plan, {})));

    expect(outcome.kind).toBe("hold-open");
    expect(messageOf(outcome)).toContain(`This was attempt 2 of ${DECOMPOSE_CAPTURE_ATTEMPTS}`);
    expect(current().decompose_capture).toMatchObject({ kind: "refused", attempt: 2 });
  });

  it("records nothing when admission cannot observe the plan: unavailability is not the agent's defect", async () => {
    const { plan, statePath, graph } = project();
    const { store, current } = memoryStore(graph);
    const outcome = await captureDecomposeStop({
      store, statePath, agentId: A1, answer: text(payload(plan)), liveness: LIVE, now: "2026-12-06T00:00:00.000Z",
      bindingDepsOf: ({ root }) => ({ ...modelBindingDepsAt(root), readPlan: () => ({ ok: false, error: "EACCES" }) }),
    });
    expect(outcome).toEqual({
      kind: "failed",
      message: `decompose capture failed: cannot read the run's plan '${plan}': EACCES; nothing was recorded, so populate-task-graph will refuse`,
    });
    expect(current().decompose_capture).toBeUndefined();
  });

  it("reads the plan, manifest and files of the graph's project when it runs in another repository with files at the same paths (loom#484)", async () => {
    const { plan, statePath, graph, planDigest } = project();
    const { store, current } = memoryStore({ ...graph, plan_file: "plan.md" });
    const elsewhere = repositoryElsewhere("plan.md");
    dirs.push(elsewhere);
    process.chdir(elsewhere);
    process.env.CLAUDE_PROJECT_DIR = elsewhere;

    await stop(store, statePath, text({ ...singleTaskPayload(plan, {}), plan_file: "plan.md" }));
    expect(current().decompose_capture).toMatchObject({ kind: "refused", planSha256: planDigest });

    expect((await stop(store, statePath, text({ ...payload(plan), plan_file: "plan.md" }))).kind).toBe("admitted");
  });

  it("records nothing, naming the cause, when the graph's project cannot be known (loom#484)", async () => {
    const { plan, graph } = project();
    const { store, current } = memoryStore(graph);
    const unknown = graphOfUnknownProject(graph);
    dirs.push(unknown.dir);

    const outcome = await stop(store, unknown.statePath, text(payload(plan)));

    expect(outcome.kind).toBe("failed");
    expect(messageOf(outcome)).toContain(`decompose capture failed: ${unknownProjectOf(unknown.statePath)}`);
    expect(current().decompose_capture).toBeUndefined();
  });
});

describe("captureDecomposeStop asks whether the affected runner collects the declared test files (ADR-0175)", () => {
  const TEST = "src/t1.test.ts";
  const NEW_TESTS = { depends_on: [], file_list: ["src/t1.ts", TEST], verification_policy: { regression: { kind: "required" }, new_tests: { kind: "required" } } };

  function runnerProject() {
    const made = project();
    const root = dirname(made.plan);
    writeFileSync(join(root, ".gitignore"), ".loom/completion-reports/\n");
    mkdirSync(join(root, ".loom"));
    writeFileSync(join(root, ".loom", "verification-manifest.json"), JSON.stringify({
      schemaVersion: 2, kind: "loom-verification-manifest", checks: [], affectedRunner: AFFECTED_RUNNER, taskMutationCheck: "off",
    }));
    return made;
  }
  const capture = (made: ReturnType<typeof project>, probe: ReturnType<typeof collectingAllBut>["probe"], value: JsonValue) => {
    const { store, current } = memoryStore(made.graph);
    const outcome = captureDecomposeStop({
      store, statePath: made.statePath, agentId: A1, answer: text(value), liveness: LIVE, now: "2026-12-06T00:00:00.000Z", probe,
    });
    return outcome.then((settled) => ({ outcome: settled, record: current().decompose_capture }));
  };

  it("holds the agent open with the uncollected file as its defect", async () => {
    const made = runnerProject();
    const { probe, asked } = collectingAllBut(TEST);
    const { outcome, record } = await capture(made, probe, singleTaskPayload(made.plan, NEW_TESTS));
    expect(outcome.kind).toBe("hold-open");
    expect(messageOf(outcome)).toContain(`Task T1 (Wave 1) declares the test file \`${TEST}\`, which the project's affectedRunner does not collect`);
    expect(record).toMatchObject({ kind: "refused", defects: [expect.stringContaining(TEST)] });
    expect(asked).toEqual([[TEST]]);
  });

  it("asks it in the graph's project, wherever the process runs (loom#484)", async () => {
    const made = runnerProject();
    const elsewhere = repositoryElsewhere("plan.md");
    dirs.push(elsewhere);
    process.chdir(elsewhere);
    const { probe } = collectingAllBut();
    const roots: string[] = [];

    await capture(made, (root, collecting, files) => {
      roots.push(root);
      return probe(root, collecting, files);
    }, singleTaskPayload(made.plan, NEW_TESTS));

    expect(roots).toEqual([dirname(made.plan)]);
  });

  it("records nothing, naming the cause, when the project's manifest cannot be frozen", async () => {
    const made = runnerProject();
    writeFileSync(join(dirname(made.plan), ".loom", "verification-manifest.json"), "{not-json");

    const { outcome, record } = await capture(made, collectingAllBut().probe, singleTaskPayload(made.plan, NEW_TESTS));

    expect(outcome.kind).toBe("failed");
    expect(messageOf(outcome)).toContain("decompose capture failed: Verification manifest authority unavailable: ");
    expect(record).toBeUndefined();
  });

  it("admits what the runner collects, and carries a notice when that could not be told", async () => {
    const made = runnerProject();
    const answer = singleTaskPayload(made.plan, NEW_TESTS);
    const collected = await capture(made, collectingAllBut().probe, answer);
    expect(collected.outcome.kind).toBe("admitted");
    expect(messageOf(collected.outcome)).not.toContain("Test collection:");
    const untold = await capture(made, collectionUndetermined("the runner wrote no report").probe, answer);
    expect(untold.outcome.kind).toBe("admitted");
    expect(messageOf(untold.outcome)).toContain(`. Test collection: Loom could not tell whether the affectedRunner collects \`${TEST}\`: the runner wrote no report`);
  });

  it("carries that notice beside the one of the imports it could not resolve", async () => {
    const made = runnerProject();
    const root = dirname(made.plan);
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "tsconfig.json"), "{ broken");
    writeFileSync(join(root, "src", "other.test.ts"), "import { x } from \"@app/x\";\n");
    const { outcome } = await capture(made, collectionUndetermined("the runner wrote no report").probe, singleTaskPayload(made.plan, NEW_TESTS));
    expect(outcome.kind).toBe("admitted");
    expect(messageOf(outcome)).toMatch(/Imports not resolved: .*`@app\/x` in src\/other\.test\.ts names\..*Test collection: Loom could not tell/su);
  });

  it("asks nothing of a refused answer, of one with no test file, or without an affected runner", async () => {
    const { probe, asked } = collectingAllBut();
    const made = runnerProject();
    expect((await capture(made, probe, singleTaskPayload(made.plan, {}))).outcome.kind).toBe("hold-open");
    expect((await capture(made, probe, payload(made.plan))).outcome.kind).toBe("admitted");
    const runnerless = project();
    await capture(runnerless, probe, singleTaskPayload(runnerless.plan, NEW_TESTS));
    expect(asked).toEqual([]);
  });
});
