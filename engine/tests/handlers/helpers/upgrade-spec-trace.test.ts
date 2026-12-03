import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalTempDir } from "../../fixtures/canonical-temp-dir";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import upgradeSpecTrace, { createUpgradeSpecTraceHandler } from "../../../src/handlers/helpers/upgrade-spec-trace";
import { prepareSpecTraceUpgrade } from "../../../src/core/spec-trace-migration";
import { createRunDirectory } from "../../../src/orchestration/run-directory-handle";
import { StateManager, parseTaskGraph } from "../../../src/state-manager";
import type { ActiveWaveGateTerminalOutcome, TaskGraph } from "../../../src/types";
import { terminalBlockedDiagnostic } from "../../../src/core/orchestration-contract";
import { activeWaveGateFixture, pendingTaskProof } from "../../fixtures/task-lifecycle";
import { acceptedWaveCompletionSuite } from "../../fixtures/accepted-wave-completion-suite";
import { installWaveGateRegistration } from "../../../src/core/wave-gate-registration";
import { waveGateAuthorityDigest } from "../../../src/core/wave-review-authority";
import { capturedSpecCheck } from "../../../src/core/spec-check";
import { findingId } from "../../fixtures/finding-id";
import { FAKE_HOLDERS, appearsUnderTheLock, heldActivity } from "../../fixtures/subagent-activity";
import { preI6DefaultVerificationManifest } from "../../../src/core/verification-manifest";

const cleanup: string[] = [];
let inheritedEnvironment: readonly (readonly [string, string | undefined])[] = [];
beforeEach(() => {
  inheritedEnvironment = ["LOOM_STATE_PATH", "LOOM_SUBAGENT_DIR"]
    .map((key) => [key, process.env[key]] as const);
});
afterEach(() => {
  for (const [key, value] of inheritedEnvironment) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  for (const path of cleanup.splice(0)) rmSync(path, { recursive: true, force: true });
});

const finding = {
  id: findingId("code-reviewer-1"),
  agent: "code-reviewer",
  severity: "advisory" as const,
  file: null,
  line: null,
  claim: "preserved review evidence",
};

/** A valid terminal-blocked tombstone diagnostic, built by the kernel
 *  constructor so the refusal pin exercises the exact state shape the
 *  blocked-transition writer stores. */
const terminalBlockedTombstone = (() => {
  const parsed = terminalBlockedDiagnostic({
    category: "invalid-authority",
    runId: "run.active" as never,
    message: "wave gate blocked terminally",
  });
  if (!parsed.ok) throw new Error(parsed.error.message);
  return parsed.value;
})();

function legacyGraph(): TaskGraph {
  return {
    current_phase: "execute",
    verification_manifest: preI6DefaultVerificationManifest(),
    current_wave: 1,
    phase_artifacts: {},
    skipped_phases: [],
    spec_file: "spec.md",
    plan_file: "plan.md",
    executing_tasks: [],
    wave_gates: {},
    tasks: [
      {
        id: "T1", description: "partial", agent: "code-implementer-agent", wave: 1,
        status: "pending", proof: pendingTaskProof(), depends_on: [], spec_anchors: [], review_status: "pending",
        review_generation: 3, findings: [finding], critical_findings: [],
        advisory_findings: [finding.claim], refuted_findings: [], resolved_findings: [],
      },
      {
        id: "T2", description: "complete", agent: "code-implementer-agent", wave: 1,
        status: "pending", proof: pendingTaskProof(), depends_on: [], spec_anchors: ["FR-1"], review_status: "pending",
        review_generation: 7, findings: [], critical_findings: [], advisory_findings: [],
        refuted_findings: [], resolved_findings: [],
      },
    ],
    orphaned_wave_gate_history: [{
      schemaVersion: 1,
      kind: "orphaned-wave-gate-retirement",
      runId: "run.old" as never,
      wave: 1,
      authorityDigest: "a".repeat(64) as never,
      revision: 0,
      reason: "authoritative-run-directory-missing",
      runsRoot: "/runs",
      runDirectory: "/runs/run.old",
      replacementRunId: "run.replacement" as never,
      replacementAuthorityDigest: "b".repeat(64) as never,
    }],
  };
}

const input = {
  spec_trace_version: 2,
  tasks: [
    { id: "T1", spec_anchors: [], spec_contributions: ["FR-1"] },
    { id: "T2", spec_anchors: ["FR-1"], spec_contributions: [] },
  ],
} as const;

describe("spec trace migration core", () => {
  it("preserves implementation/review/Finding/audit fields and is idempotent", () => {
    const before = legacyGraph();
    const upgraded = prepareSpecTraceUpgrade(before, input);
    expect(upgraded.ok).toBe(true);
    if (!upgraded.ok) return;
    expect(upgraded.value.kind).toBe("upgraded");
    const after = upgraded.value.graph;
    expect(after.spec_trace_version).toBe(2);
    expect(after.tasks[0]?.spec_contributions).toEqual(["FR-1"]);
    expect(after.tasks.map(({ spec_anchors: _a, spec_contributions: _c, ...rest }) => rest))
      .toEqual(before.tasks.map(({ spec_anchors: _a, spec_contributions: _c, ...rest }) => rest));
    expect(after.orphaned_wave_gate_history).toBe(before.orphaned_wave_gate_history);

    const replay = prepareSpecTraceUpgrade(after, input);
    expect(replay.ok).toBe(true);
    if (replay.ok) {
      expect(replay.value.kind).toBe("already-v2");
      expect(replay.value.graph).toBe(after);
    }
    const stale = prepareSpecTraceUpgrade(after, {
      ...input,
      tasks: input.tasks.map((task) => task.id === "T1"
        ? { ...task, spec_contributions: [] }
        : task),
    });
    expect(stale.ok).toBe(false);
    if (!stale.ok) expect(stale.error.message).toContain("already v2 with different trace ownership");
  });

  it.each([
    ["partial", { spec_trace_version: 2, tasks: [input.tasks[0]] }, "missing existing Tasks"],
    ["foreign", { spec_trace_version: 2, tasks: [...input.tasks, { id: "T9", spec_anchors: [], spec_contributions: [] }] }, "foreign Tasks"],
    ["reordered", { spec_trace_version: 2, tasks: [...input.tasks].reverse() }, "roster order"],
  ])("refuses a %s roster", (_label, migration, message) => {
    const result = prepareSpecTraceUpgrade(legacyGraph(), migration);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.message).toContain(message);
  });

  it("refuses protected implementation reservations even before a roster file appears", () => {
    const result = prepareSpecTraceUpgrade({ ...legacyGraph(), executing_tasks: ["T1"] }, input);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.message).toContain("protected implementation reservations are active: T1");
  });

  it("refuses active Wave Gate authority with the exact engine-owned prerequisite", () => {
    const graph = {
      ...legacyGraph(),
      active_wave_gate: {
        schemaVersion: 1 as const,
        kind: "active-wave-gate" as const,
        runId: "run.active" as never,
        wave: 1,
        authorityDigest: "c".repeat(64) as never,
        revision: 0,
        terminalOutcome: null,
      },
    };
    const result = prepareSpecTraceUpgrade(graph, input);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.message).toContain("Finish run run.active through the registered engine-owned Wave Gate");
    }
  });
});

describe("upgrade-spec-trace helper", () => {
  function fixture(): { root: string; statePath: string } {
    const root = canonicalTempDir("loom-upgrade-spec-trace-");
    cleanup.push(root);
    const statePath = join(root, "active_task_graph.json");
    writeFileSync(statePath, JSON.stringify(legacyGraph()));
    chmodSync(statePath, 0o444);
    process.env.LOOM_STATE_PATH = statePath;
    // Private empty roster dir inside the fixture's own canonical root: every
    // shell case observes THIS dir (never a shared ambient one), so the
    // fail-closed `unavailable` path stays deterministic per test.
    const subagents = join(root, "subagents");
    mkdirSync(subagents);
    process.env.LOOM_SUBAGENT_DIR = subagents;
    return { root, statePath };
  }

  async function activeFixture(options: Readonly<{
    marker?: "valid" | "foreign" | "superseded" | "superseded-missing";
    programDigest?: string;
    /** Tombstone stamp on the active registration (the terminal-outcome shape
     *  the abandon stamp / terminal transitions write). Default null = the
     *  legacy live registration the earlier fixtures exercise. */
    terminalOutcome?: ActiveWaveGateTerminalOutcome;
  }> = {}): Promise<{ root: string; statePath: string; runsRoot: string; graph: TaskGraph }> {
    const { root, statePath } = fixture();
    const runsRoot = join(root, "wave-gate-runs");
    mkdirSync(runsRoot);
    const opened = createRunDirectory(runsRoot, "run.active");
    expect(opened.ok).toBe(true);
    if (!opened.ok) throw new Error(opened.error.message);
    const authorityDigest = "c".repeat(64);
    const registered = await opened.value.registerProgram({
      schemaVersion: 1,
      kind: "wave-gate",
      input: { wave: 1 },
      taskIds: ["T1", "T2"],
      authorityDigest: options.programDigest ?? authorityDigest,
    });
    expect(registered.ok).toBe(true);
    if (options.marker === "valid") {
      const abandoned = await opened.value.abandonRun({
        supersededBy: null,
        reason: "legacy spec scope cannot reach the correct Requirement ownership",
      });
      expect(abandoned.ok).toBe(true);
    } else if (options.marker === "foreign") {
      writeFileSync(join(opened.value.runDirectory, "abandoned.json"), JSON.stringify({
        schemaVersion: 1,
        kind: "run-abandoned",
        runId: "run.foreign",
        supersededBy: null,
        reason: "wrong run",
      }));
    } else if (options.marker === "superseded" || options.marker === "superseded-missing") {
      if (options.marker === "superseded") mkdirSync(join(runsRoot, "run.replacement"));
      const abandoned = await opened.value.abandonRun({
        supersededBy: "run.replacement",
        reason: "legacy scope requires a replacement run",
      });
      expect(abandoned.ok).toBe(true);
    }

    const graph: TaskGraph = {
      ...legacyGraph(),
      active_wave_gate: {
        schemaVersion: 1,
        kind: "active-wave-gate",
        runId: "run.active" as never,
        wave: 1,
        authorityDigest: authorityDigest as never,
        revision: 4,
        runsRoot,
        terminalOutcome: options.terminalOutcome ?? null,
      },
      wave_review_epoch: {
        runId: "run.active" as never,
        wave: 1,
        batchEpoch: "d".repeat(64) as never,
      },
      spec_check: capturedSpecCheck({
        wave: 1,
        runAt: "2026-03-22T00:00:00.000Z",
        criticalFindings: [],
      }),
    };
    chmodSync(statePath, 0o644);
    writeFileSync(statePath, JSON.stringify(graph));
    chmodSync(statePath, 0o444);
    return { root, statePath, runsRoot, graph };
  }

  it("commits through StateManager and leaves the exact audit evidence intact", async () => {
    const { statePath } = fixture();
    const result = await upgradeSpecTrace(JSON.stringify(input), []);
    expect(result.kind).toBe("passthrough");
    const after = JSON.parse(readFileSync(statePath, "utf8")) as TaskGraph;
    expect(after.spec_trace_version).toBe(2);
    expect(after.tasks[0]?.findings).toEqual([finding]);
    expect(after.orphaned_wave_gate_history?.[0]?.runId).toBe("run.old");
  });

  it("refuses while a subagent is active, and re-checks under the lock without writing when one appeared", async () => {
    const { statePath } = fixture();
    const before = readFileSync(statePath, "utf8");
    expect(await createUpgradeSpecTraceHandler(heldActivity)(JSON.stringify(input), [])).toEqual({
      kind: "error",
      message: `Spec trace upgrade refused while a subagent is active for this TaskGraph (${FAKE_HOLDERS}); wait for the exact roster to settle and retry`,
    });
    const subagent = appearsUnderTheLock();
    const raced = await createUpgradeSpecTraceHandler(subagent.probe)(JSON.stringify(input), []);
    expect(raced).toMatchObject({ kind: "error", message: expect.stringContaining("became active before the spec trace upgrade could commit") });
    expect(subagent.observations()).toBe(2);
    expect(readFileSync(statePath, "utf8")).toBe(before);
  });

  it("keeps default active authority refusal when the retirement flag is absent", async () => {
    const { statePath } = await activeFixture({ marker: "valid" });
    const before = readFileSync(statePath, "utf8");
    const result = await upgradeSpecTrace(JSON.stringify(input), []);
    expect(result.kind).toBe("error");
    if (result.kind === "error") expect(result.message).toContain("Finish run run.active");
    expect(readFileSync(statePath, "utf8")).toBe(before);
  });

  it("refuses the retirement flag without an immutable abandonment marker", async () => {
    const { statePath } = await activeFixture();
    const before = readFileSync(statePath, "utf8");
    const result = await upgradeSpecTrace(JSON.stringify(input), ["--retire-abandoned-run"]);
    expect(result.kind).toBe("error");
    if (result.kind === "error") expect(result.message).toContain("is not abandoned");
    expect(readFileSync(statePath, "utf8")).toBe(before);
  });

  it.each([
    ["foreign marker", { marker: "foreign" as const }, "marker does not describe this run"],
    ["wrong program authority", { programDigest: "e".repeat(64) }, "program authority does not match"],
    ["supersession mismatch", { marker: "superseded-missing" as const }, "supersession mismatch"],
  ])("refuses %s without mutating protected state", async (_label, options, message) => {
    const { statePath } = await activeFixture(options);
    const before = readFileSync(statePath, "utf8");
    const result = await upgradeSpecTrace(JSON.stringify(input), ["--retire-abandoned-run"]);
    expect(result.kind).toBe("error");
    if (result.kind === "error") expect(result.message).toContain(message);
    expect(readFileSync(statePath, "utf8")).toBe(before);
  });

  it("retires the exact abandoned run, clears only stale scope, preserves evidence, and replays idempotently", async () => {
    const { statePath, runsRoot, graph } = await activeFixture({ marker: "valid" });
    const result = await upgradeSpecTrace(JSON.stringify(input), ["--retire-abandoned-run"]);
    expect(result.kind).toBe("passthrough");

    const stored = new StateManager(statePath).load();
    expect(stored.active_wave_gate).toBeUndefined();
    expect(stored.wave_review_epoch).toBeUndefined();
    expect(stored.spec_check).toBeUndefined();
    expect(stored.spec_trace_version).toBe(2);
    expect(stored.tasks[0]?.spec_contributions).toEqual(["FR-1"]);
    expect(stored.tasks.map(({ spec_anchors: _a, spec_contributions: _c, ...rest }) => rest))
      .toEqual(graph.tasks.map(({ spec_anchors: _a, spec_contributions: _c, ...rest }) => rest));
    expect(stored.orphaned_wave_gate_history).toEqual(graph.orphaned_wave_gate_history);
    expect(stored.wave_gates).toEqual(graph.wave_gates);
    expect(stored.spec_trace_wave_gate_retirements).toEqual([{
      schemaVersion: 1,
      kind: "spec-trace-wave-gate-retirement",
      runId: "run.active",
      wave: 1,
      authorityDigest: "c".repeat(64),
      revision: 4,
      runsRoot,
      reason: "legacy spec scope cannot reach the correct Requirement ownership",
      supersededBy: null,
    }]);
    expect(Object.isFrozen(stored.spec_trace_wave_gate_retirements)).toBe(true);
    expect(Object.isFrozen(stored.spec_trace_wave_gate_retirements?.[0])).toBe(true);
    expect(parseTaskGraph(JSON.parse(JSON.stringify(stored))).ok).toBe(true);

    const committedBytes = readFileSync(statePath, "utf8");
    const replay = await upgradeSpecTrace(JSON.stringify(input), ["--retire-abandoned-run"]);
    expect(replay.kind).toBe("passthrough");
    expect(readFileSync(statePath, "utf8")).toBe(committedBytes);
    expect(new StateManager(statePath).load().spec_trace_wave_gate_retirements).toHaveLength(1);

    const conflicting = await upgradeSpecTrace(JSON.stringify({
      ...input,
      tasks: input.tasks.map((task) => task.id === "T1" ? { ...task, spec_contributions: [] } : task),
    }), ["--retire-abandoned-run"]);
    expect(conflicting.kind).toBe("error");
    if (conflicting.kind === "error") expect(conflicting.message).toContain("already v2 with different trace ownership");
    expect(readFileSync(statePath, "utf8")).toBe(committedBytes);
  });

  it("retires the exact abandoned run through the terminal-abandoned tombstone the abandon stamp writes", async () => {
    const { statePath, runsRoot, graph } = await activeFixture({
      marker: "valid",
      terminalOutcome: {
        kind: "terminal-abandoned" as const,
        reason: "legacy spec scope cannot reach the correct Requirement ownership",
        supersededBy: null,
      } as never,
    });
    const result = await upgradeSpecTrace(JSON.stringify(input), ["--retire-abandoned-run"]);
    expect(result.kind).toBe("passthrough");

    const stored = new StateManager(statePath).load();
    expect(stored.active_wave_gate).toBeUndefined();
    expect(stored.wave_review_epoch).toBeUndefined();
    expect(stored.spec_check).toBeUndefined();
    expect(stored.spec_trace_version).toBe(2);
    expect(stored.tasks[0]?.spec_contributions).toEqual(["FR-1"]);
    expect(stored.tasks.map(({ spec_anchors: _a, spec_contributions: _c, ...rest }) => rest))
      .toEqual(graph.tasks.map(({ spec_anchors: _a, spec_contributions: _c, ...rest }) => rest));
    expect(stored.spec_trace_wave_gate_retirements).toEqual([{
      schemaVersion: 1,
      kind: "spec-trace-wave-gate-retirement",
      runId: "run.active",
      wave: 1,
      authorityDigest: "c".repeat(64),
      revision: 4,
      runsRoot,
      reason: "legacy spec scope cannot reach the correct Requirement ownership",
      supersededBy: null,
    }]);
    expect(Object.isFrozen(stored.spec_trace_wave_gate_retirements)).toBe(true);
    expect(Object.isFrozen(stored.spec_trace_wave_gate_retirements?.[0])).toBe(true);
    expect(parseTaskGraph(JSON.parse(JSON.stringify(stored))).ok).toBe(true);

    const committedBytes = readFileSync(statePath, "utf8");
    const replay = await upgradeSpecTrace(JSON.stringify(input), ["--retire-abandoned-run"]);
    expect(replay.kind).toBe("passthrough");
    expect(readFileSync(statePath, "utf8")).toBe(committedBytes);
  });

  it.each([
    ["done", {
      kind: "done" as const,
      outcome: {
        runId: "run.active",
        slot: { kind: "fixed-artifact-slot", path: "result.json" },
        digest: "a".repeat(64),
        byteLength: 11,
      },
    }],
    ["terminal-blocked", { kind: "terminal-blocked" as const, diagnostic: terminalBlockedTombstone }],
  ] as const)("refuses a %s tombstone with the nonterminal refusal and no protected-state mutation", async (_label, terminalOutcome) => {
    const { statePath } = await activeFixture({ marker: "valid", terminalOutcome: terminalOutcome as never });
    const before = readFileSync(statePath, "utf8");
    const result = await upgradeSpecTrace(JSON.stringify(input), ["--retire-abandoned-run"]);
    expect(result.kind).toBe("error");
    if (result.kind === "error") expect(result.message).toContain("requires nonterminal active run run.active");
    expect(readFileSync(statePath, "utf8")).toBe(before);
  });

  it("preserves an exact verified superseding-run pointer in the retirement audit", async () => {
    const { statePath } = await activeFixture({ marker: "superseded" });
    const result = await upgradeSpecTrace(JSON.stringify(input), ["--retire-abandoned-run"]);
    expect(result.kind).toBe("passthrough");
    expect(new StateManager(statePath).load().spec_trace_wave_gate_retirements?.[0]).toMatchObject({
      reason: "legacy scope requires a replacement run",
      supersededBy: "run.replacement",
    });
  });

  it("retires the abandoned run's packet-bound review state exactly as a successor install would, keeping its acceptances for the successor to judge", async () => {
    const { statePath, runsRoot, graph } = await activeFixture({ marker: "valid" });
    const active = graph.active_wave_gate!;
    const [t1, t2] = graph.tasks;
    const withReviewState: TaskGraph = {
      ...graph,
      tasks: [
        { ...t1!, review_run: {
          generation: 3, packet_id: "b".repeat(64), head_sha: "e".repeat(40),
          prior_finding_ids: [finding.id], expected_agents: ["code-reviewer"], evidence: [],
        } as never },
        { ...t2!, review_status: "passed", accepted_review_authority: {
          generation: 7, packet_id: "a".repeat(64), head_sha: "f".repeat(40), scope: ["src/T2.ts"],
          run_id: "run.active", authority_digest: "c".repeat(64),
        } },
      ],
      active_wave_completion_suite: acceptedWaveCompletionSuite(active),
    };
    chmodSync(statePath, 0o644);
    writeFileSync(statePath, JSON.stringify(withReviewState));
    chmodSync(statePath, 0o444);
    expect(new StateManager(statePath).load().active_wave_completion_suite).toBeDefined();

    const result = await upgradeSpecTrace(JSON.stringify(input), ["--retire-abandoned-run"]);
    expect(result.kind, result.kind === "error" ? result.message : "").toBe("passthrough");
    const stored = new StateManager(statePath).load();
    expect(stored.active_wave_completion_suite).toBeUndefined();
    expect(stored.tasks[0]?.review_run).toBeUndefined();
    expect(stored.tasks[0]?.findings).toEqual([finding]);
    // ADR-0091: the acceptance stays and the run is recorded as retired; a
    // successor carries it only while its Subject Digest is unchanged, and this
    // legacy acceptance has none, so the successor reviews T2 in full.
    expect(stored.tasks[1]).toMatchObject({ review_status: "passed", review_generation: 7,
      accepted_review_authority: { run_id: "run.active" } });
    expect(stored.retired_wave_review_runs?.map(({ runId, retirement }) => [runId, retirement])).toEqual([["run.active", "abandoned"]]);

    const successorRoster = ["T1", "T2"];
    const installed = installWaveGateRegistration(stored, activeWaveGateFixture({
      runId: "run.successor", wave: 1, runsRoot,
      authorityDigest: waveGateAuthorityDigest(1, successorRoster, stored),
    }), { taskIds: successorRoster });
    expect(installed.kind).toBe("installed");
    if (installed.kind === "installed") {
      expect(installed.state.tasks.map(({ review_run }) => review_run)).toEqual([undefined, undefined]);
      expect(parseTaskGraph(JSON.parse(JSON.stringify(installed.state))).ok).toBe(true);
    }
  });

  it("preserves a spec-check that does not belong to the retired Wave", async () => {
    const { statePath, graph } = await activeFixture({ marker: "valid" });
    const unrelatedSpecCheck = capturedSpecCheck({
      wave: 2,
      runAt: "2026-03-22T00:00:00.000Z",
      criticalFindings: [],
    });
    chmodSync(statePath, 0o644);
    writeFileSync(statePath, JSON.stringify({ ...graph, spec_check: unrelatedSpecCheck }));
    chmodSync(statePath, 0o444);

    const result = await upgradeSpecTrace(JSON.stringify(input), ["--retire-abandoned-run"]);
    expect(result.kind).toBe("passthrough");
    expect(new StateManager(statePath).load().spec_check).toEqual(unrelatedSpecCheck);
  });

  /** Ambient roster in its own owned temp dir: non-empty .active plus an
   *  empty (malformed) .task_graph pointer, so the rosters cannot be
   *  observed and observeGraphActivity holds the graph (fail closed). */
  function malformedAmbientRoster(): string {
    const ambient = canonicalTempDir("loom-upgrade-spec-trace-ambient-");
    cleanup.push(ambient);
    writeFileSync(join(ambient, "ambient.active"), "not-empty");
    writeFileSync(join(ambient, "ambient.task_graph"), "");
    return ambient;
  }

  it("fails closed when the guard deliberately observes an owned malformed ambient roster", async () => {
    const { statePath } = fixture();
    const ambient = malformedAmbientRoster();
    process.env.LOOM_SUBAGENT_DIR = ambient;

    const before = readFileSync(statePath, "utf8");
    const result = await upgradeSpecTrace(JSON.stringify(input), ["--retire-abandoned-run"]);
    expect(result.kind).toBe("error");
    if (result.kind === "error") expect(result.message).toContain("subagent is active");
    expect(readFileSync(statePath, "utf8")).toBe(before);
    expect(readFileSync(join(ambient, "ambient.task_graph"), "utf8")).toBe("");
  });

  it("isolates the helper from a malformed ambient roster so the missing-abandonment refusal still fires", async () => {
    process.env.LOOM_SUBAGENT_DIR = malformedAmbientRoster();
    const { statePath } = await activeFixture();

    const before = readFileSync(statePath, "utf8");
    const result = await upgradeSpecTrace(JSON.stringify(input), ["--retire-abandoned-run"]);
    expect(result.kind, result.kind === "error" ? result.message : "").toBe("error");
    if (result.kind === "error") expect(result.message).toContain("is not abandoned");
    expect(readFileSync(statePath, "utf8")).toBe(before);
  });

  it("isolates the helper from a malformed ambient roster so a valid abandoned run passes through unchanged", async () => {
    const ambient = malformedAmbientRoster();
    process.env.LOOM_SUBAGENT_DIR = ambient;
    const { statePath, runsRoot, graph } = await activeFixture({ marker: "valid" });

    const result = await upgradeSpecTrace(JSON.stringify(input), ["--retire-abandoned-run"]);
    expect(result.kind, result.kind === "error" ? result.message : "").toBe("passthrough");
    const stored = new StateManager(statePath).load();
    expect(stored.spec_trace_version).toBe(2);
    expect(stored.tasks.map(({ spec_anchors: _a, spec_contributions: _c, ...rest }) => rest))
      .toEqual(graph.tasks.map(({ spec_anchors: _a, spec_contributions: _c, ...rest }) => rest));
    expect(stored.spec_trace_wave_gate_retirements).toEqual([{
      schemaVersion: 1,
      kind: "spec-trace-wave-gate-retirement",
      runId: "run.active",
      wave: 1,
      authorityDigest: "c".repeat(64),
      revision: 4,
      runsRoot,
      reason: "legacy spec scope cannot reach the correct Requirement ownership",
      supersededBy: null,
    }]);
    expect(process.env.LOOM_SUBAGENT_DIR).not.toBe(ambient);
    expect(readFileSync(join(ambient, "ambient.task_graph"), "utf8")).toBe("");
  });

  it("refuses while a project-bound subagent roster is active", async () => {
    const { root, statePath } = fixture();
    const subagents = join(root, "subagents");
    writeFileSync(join(subagents, "session.active"), "agent-1\tcode-implementer-agent\n");
    writeFileSync(join(subagents, "session.task_graph"), statePath);
    process.env.LOOM_SUBAGENT_DIR = subagents;

    const before = readFileSync(statePath, "utf8");
    const result = await upgradeSpecTrace(JSON.stringify(input), ["--retire-abandoned-run"]);
    expect(result.kind).toBe("error");
    if (result.kind === "error") expect(result.message).toContain("subagent is active");
    expect(readFileSync(statePath, "utf8")).toBe(before);
  });
});
