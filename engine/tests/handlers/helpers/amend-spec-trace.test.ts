import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import amendSpecTrace, { createAmendSpecTraceHandler } from "../../../src/handlers/helpers/amend-spec-trace";
import { parseSpec } from "../../../src/core/parse-spec";
import { installWaveGateRegistration } from "../../../src/core/wave-gate-registration";
import { waveGateAuthorityDigest } from "../../../src/core/wave-review-authority";
import { newWaveGate } from "../../../src/core/wave-gate-model";
import { StateManager, parseTaskGraph } from "../../../src/state-manager";
import type { TaskGraph } from "../../../src/types";
import { AMENDMENT_SPEC } from "../../fixtures/amendment-spec";
import { canonicalTempDir } from "../../fixtures/canonical-temp-dir";
import { applyEnvOverlayUntilRestored, withEnvOverlay } from "../../fixtures/env-overlay";
import { graphOfUnknownProject, repositoryElsewhere, unknownProjectOf } from "../../fixtures/graph-project";
import { appearsUnderTheLock } from "../../fixtures/subagent-activity";
import { activeWaveGateFixture, completedWaveGateFixture, taskFixture } from "../../fixtures/task-lifecycle";
import { WHITELISTED_HELPERS } from "../../../src/core/guard-state-file";
import { guardDecision } from "../../fixtures/guard-decision";
import { KNOWN_HANDLERS, piRuntimeHandshakeRequired } from "../../../src/handler-routes";
import { preI6DefaultVerificationManifest } from "../../../src/core/verification-manifest";

const parsedSpec = parseSpec(AMENDMENT_SPEC);
if (!parsedSpec.ok) throw new Error("fixture spec must parse");
const FR_002_HASH = parsedSpec.value.frs[1]!.contentHash;

const cleanup: string[] = [];
const originalCwd = process.cwd();
const restores: (() => void)[] = [];
afterEach(() => {
  process.chdir(originalCwd);
  for (const restore of restores.splice(0).reverse()) restore();
  for (const path of cleanup.splice(0)) rmSync(path, { recursive: true, force: true });
});

const task = (id: string, wave: number, anchors: readonly string[]) => taskFixture({
  id, description: id, agent: "code-implementer-agent", wave, depends_on: [], file_list: [`src/${id}.ts`],
  spec_anchors: [...anchors], spec_contributions: [],
  review_status: "pending", review_generation: 2, findings: [], critical_findings: [], advisory_findings: [],
  refuted_findings: [], resolved_findings: [],
});

type Fixture = Readonly<{ root: string; statePath: string; runsRoot: string }>;

function fixture(overrides: Partial<TaskGraph> = {}): Fixture {
  const root = canonicalTempDir("loom-amend-spec-trace-");
  cleanup.push(root);
  const specFile = join(root, "spec.md");
  writeFileSync(specFile, AMENDMENT_SPEC);
  const statePath = join(root, "active_task_graph.json");
  const runsRoot = join(root, "runs");
  writeFileSync(statePath, JSON.stringify({
    spec_trace_version: 2,
    current_phase: "execute",
    verification_manifest: preI6DefaultVerificationManifest(),
    phase_artifacts: {},
    skipped_phases: [],
    spec_file: specFile,
    plan_file: null,
    current_wave: 2,
    executing_tasks: [],
    tasks: [task("T1", 1, ["AS-001"]), task("T2", 2, ["FR-001"]), task("T3", 2, [])],
    wave_gates: { "1": newWaveGate(), "2": newWaveGate() },
    wave_gate_history: [completedWaveGateFixture({ runId: "run.wave-1", wave: 1 })],
    ...overrides,
  }));
  chmodSync(statePath, 0o444);
  const subagents = join(root, "subagents");
  mkdirSync(subagents);
  restores.push(applyEnvOverlayUntilRestored({ LOOM_STATE_PATH: statePath, LOOM_SUBAGENT_DIR: subagents }));
  return { root, statePath, runsRoot };
}

const input = (t3Anchors: readonly string[]) => JSON.stringify({
  spec_trace_version: 2,
  tasks: [
    { id: "T1", spec_anchors: ["AS-001"], spec_contributions: [] },
    { id: "T2", spec_anchors: ["FR-001"], spec_contributions: [] },
    { id: "T3", spec_anchors: [...t3Anchors], spec_contributions: [] },
  ],
});

/** A fresh Wave Gate for the current Wave, as `start wave-gate` would register it. */
function successorInstall(state: TaskGraph, runsRoot: string) {
  const taskIds = state.tasks.filter(({ wave }) => wave === 2).map(({ id }) => id);
  return installWaveGateRegistration(state, activeWaveGateFixture({
    runId: "run.successor", wave: 2, authorityDigest: waveGateAuthorityDigest(2, taskIds, state), runsRoot,
  }), { taskIds });
}

describe("amend-spec-trace registration", () => {
  // The registry parity suites iterate whatever is registered, so only a
  // named pin notices this helper dropping out of one of its registrations.
  it("is routed, whitelisted past the State File guard, and handshake-gated", () => {
    expect(KNOWN_HANDLERS.helper?.has("amend-spec-trace")).toBe(true);
    expect(WHITELISTED_HELPERS).toContain("amend-spec-trace");
    expect(piRuntimeHandshakeRequired("helper", "amend-spec-trace")).toBe(true);
    expect(guardDecision('bun "$LOOM_DIR/engine/src/cli.ts" helper amend-spec-trace < /tmp/trace.json')).toBe("allow");
  });
});

describe("amend-spec-trace helper", () => {
  it("commits the amendment through StateManager, minting the new claim's hash from the observed spec", async () => {
    const { statePath } = fixture();
    const result = await amendSpecTrace(input(["FR-002"]), []);
    expect(result.kind, result.kind === "error" ? result.message : "").toBe("passthrough");

    const stored = new StateManager(statePath).load();
    expect(stored.tasks[2]).toMatchObject({ spec_anchors: ["FR-002"], spec_anchor_hashes: { "FR-002": FR_002_HASH } });
    expect(stored.spec_trace_amendments?.[0]).toMatchObject({ wave: 2, retiredRunId: null });
    expect(parseTaskGraph(JSON.parse(readFileSync(statePath, "utf8"))).ok).toBe(true);

    const committed = readFileSync(statePath, "utf8");
    expect((await amendSpecTrace(input(["FR-002"]), [])).kind).toBe("passthrough");
    expect(readFileSync(statePath, "utf8")).toBe(committed);
  });

  it("reads a relative spec in the graph's project when run in another repository that holds one of the same name (loom#484)", async () => {
    const { statePath } = fixture({ spec_file: "spec.md" });
    const elsewhere = repositoryElsewhere("plan.md");
    cleanup.push(elsewhere);
    process.chdir(elsewhere);

    const result = await withEnvOverlay({ CLAUDE_PROJECT_DIR: elsewhere }, () => amendSpecTrace(input(["FR-002"]), []));

    expect(result.kind, result.kind === "error" ? result.message : "").toBe("passthrough");
    expect(new StateManager(statePath).load().tasks[2]).toMatchObject({ spec_anchor_hashes: { "FR-002": FR_002_HASH } });
  });

  it("refuses, naming the cause, when the graph's project cannot be known (loom#484)", async () => {
    const { statePath } = fixture();
    const unknown = graphOfUnknownProject(JSON.parse(readFileSync(statePath, "utf8")));
    cleanup.push(unknown.dir);

    expect(await withEnvOverlay({ LOOM_STATE_PATH: unknown.statePath }, () => amendSpecTrace(input(["FR-002"]), [])))
      .toEqual({ kind: "error", message: expect.stringContaining(unknownProjectOf(unknown.statePath)) });
  });

  it("refuses without writing while a project-bound subagent is active", async () => {
    const { root, statePath } = fixture();
    const subagents = join(root, "subagents");
    writeFileSync(join(subagents, "session.active"), "agent-1\tcode-implementer-agent\n");
    writeFileSync(join(subagents, "session.task_graph"), statePath);
    const before = readFileSync(statePath, "utf8");

    const result = await amendSpecTrace(input(["FR-002"]), []);
    expect(result.kind).toBe("error");
    if (result.kind === "error") expect(result.message).toContain("subagent is active");
    expect(readFileSync(statePath, "utf8")).toBe(before);
  });

  it("re-checks for a subagent under the lock and refuses without writing when one appeared", async () => {
    const { statePath } = fixture();
    const before = readFileSync(statePath, "utf8");
    const subagent = appearsUnderTheLock();

    const result = await createAmendSpecTraceHandler(subagent.probe)(input(["FR-002"]), []);
    expect(result.kind).toBe("error");
    if (result.kind === "error") expect(result.message).toContain("became active before the spec trace amendment could commit");
    expect(subagent.observations()).toBe(2);
    expect(readFileSync(statePath, "utf8")).toBe(before);
  });

  it("refuses under a live Wave Gate through StateManager, naming the abandon recovery, without writing", async () => {
    const { statePath, runsRoot } = fixture();
    const installed = successorInstall(new StateManager(statePath).load(), runsRoot);
    if (installed.kind !== "installed") throw new Error("fixture successor must install");
    chmodSync(statePath, 0o644);
    writeFileSync(statePath, JSON.stringify(installed.state));
    chmodSync(statePath, 0o444);
    const before = readFileSync(statePath, "utf8");

    const result = await amendSpecTrace(input(["FR-002"]), []);
    expect(result.kind).toBe("error");
    if (result.kind === "error") {
      expect(result.message).toContain("run.successor is live");
      expect(result.message).toContain("helper orchestration abandon");
    }
    expect(readFileSync(statePath, "utf8")).toBe(before);
  });

  it("refuses a core precondition without writing", async () => {
    const { statePath } = fixture();
    const before = readFileSync(statePath, "utf8");
    const result = await amendSpecTrace(input(["FR-999"]), []);
    expect(result.kind).toBe("error");
    if (result.kind === "error") expect(result.message).toContain("FR-999");
    expect(readFileSync(statePath, "utf8")).toBe(before);
  });

  it("refuses arguments and malformed JSON", async () => {
    fixture();
    expect((await amendSpecTrace(input([]), ["--force"])).kind).toBe("error");
    expect((await amendSpecTrace("{", [])).kind).toBe("error");
  });

  it("retires an abandoned tombstone so a fresh successor installs cleanly over the amended trace", async () => {
    const runsRoot = "/runs";
    const { statePath } = fixture({
      active_wave_gate: activeWaveGateFixture({
        runId: "run.abandoned", wave: 2, authorityDigest: "d".repeat(64), revision: 2, runsRoot,
        terminalOutcome: { kind: "terminal-abandoned", reason: "trace was wrong", supersededBy: null },
      }),
      wave_review_epoch: { runId: "run.abandoned" as never, wave: 2, batchEpoch: "e".repeat(64) as never },
    });
    expect((await amendSpecTrace(input(["FR-002"]), [])).kind).toBe("passthrough");

    const stored = new StateManager(statePath).load();
    expect(stored.active_wave_gate).toBeUndefined();
    expect(stored.wave_review_epoch).toBeUndefined();
    expect(stored.spec_trace_amendments?.[0]?.retiredRunId).toBe("run.abandoned");
    const installed = successorInstall(stored, runsRoot);
    expect(installed.kind).toBe("installed");
    if (installed.kind === "installed") expect(parseTaskGraph(JSON.parse(JSON.stringify(installed.state))).ok).toBe(true);
  });

  it("leaves a never-gated Wave ready for a fresh start", async () => {
    const { statePath, runsRoot } = fixture();
    expect((await amendSpecTrace(input(["FR-002"]), [])).kind).toBe("passthrough");
    const installed = successorInstall(new StateManager(statePath).load(), runsRoot);
    expect(installed.kind).toBe("installed");
    if (installed.kind === "installed") expect(parseTaskGraph(JSON.parse(JSON.stringify(installed.state))).ok).toBe(true);
  });
});
