/**
 * loom#245, part 1: a hook the State File refuses for an engine-revision
 * mismatch tells the orchestrating model on its next Agent result, naming
 * both revisions and the exact `adopt-engine-revision` recovery. Before this,
 * a refused SubagentStop reached only the operator's terminal and the
 * orchestrator saw an ordinary Agent result.
 */
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { engineRevisionOf } from "../src/core/engine-revision-pin";
import { ENGINE_REVISION_REFUSAL_HEADING } from "../src/core/engine-revision-refusal-note";
import { ENGINE_MATERIALIZATION_MARKER, materializationMarkerText, materializedEngineRoot } from "../src/core/engine-store";
import { preI6DefaultVerificationManifest } from "../src/core/verification-manifest";
import { noteRecordedEngineRevisionRefusals, observePinnedEngine, publishEngineRevisionRefusalNotes } from "../src/engine-revision-refusal-notes";
import { takeEngineRevisionRefusals } from "../src/engine-revision-refusal-record";
import { surfaceStopCheckNotes } from "../src/handlers/post-tool-use/surface-stop-check-notes";
import { runningEngineIdentity, StateManager } from "../src/state-manager";
import { canonicalTempDir } from "./fixtures/canonical-temp-dir";

const OTHER = engineRevisionOf(`sha256:${"0".repeat(64)}`);
const RUNNING = engineRevisionOf(runningEngineIdentity().revision);
const ADOPT = `bun '/plugins/loom/engine/src/cli.ts' helper orchestration adopt-engine-revision --reason "<why this engine>"`;

const cleanup: string[] = [];
afterEach(() => {
  takeEngineRevisionRefusals();
  for (const path of cleanup.splice(0)) rmSync(path, { recursive: true, force: true });
});

const temp = (prefix: string): string => {
  const dir = canonicalTempDir(prefix);
  cleanup.push(dir);
  return dir;
};

function pinnedGraph(revision = OTHER): string {
  const root = temp("loom-refusal-graph-");
  mkdirSync(join(root, ".claude", "state"), { recursive: true });
  const statePath = join(root, ".claude", "state", "active_task_graph.json");
  writeFileSync(statePath, JSON.stringify({
    current_phase: "execute", verification_manifest: preI6DefaultVerificationManifest(), current_wave: 1, phase_artifacts: {}, skipped_phases: [],
    spec_file: null, plan_file: null, executing_tasks: [], wave_gates: {}, tasks: [],
    engine_revision: { schemaVersion: 1, kind: "pinned", revision, adoptions: [] },
  }));
  return statePath;
}

const refuseWrite = (statePath: string) => new StateManager(statePath).update((state) => ({ ...state, plan_file: "plan.md" }));
const stopInput = (agentId?: string) => JSON.stringify({ session_id: "session-a", ...(agentId === undefined ? {} : { agent_id: agentId }) });
const agentCall = { session_id: "session-a", tool_name: "Agent", tool_input: {}, tool_response: {} };

describe("the State File's write boundary", () => {
  it("records each refusal as data: the graph and both revisions, taken once", async () => {
    const statePath = pinnedGraph();
    await expect(refuseWrite(statePath)).rejects.toThrow(/pinned to Loom engine revision/u);
    expect(takeEngineRevisionRefusals()).toEqual([{ statePath, mismatch: { pinned: OTHER, running: RUNNING } }]);
    expect(takeEngineRevisionRefusals()).toEqual([]);
  });

  it("records nothing for a write it admits", async () => {
    await refuseWrite(pinnedGraph(RUNNING));
    expect(takeEngineRevisionRefusals()).toEqual([]);
  });
});

describe("a refused hook's note", () => {
  it("reaches the orchestrator's next Agent result with both revisions and the recovery, then is gone", async () => {
    const statePath = pinnedGraph();
    await expect(refuseWrite(statePath)).rejects.toThrow();
    const directory = temp("loom-refusal-notes-");
    const store = temp("loom-refusal-store-");

    expect(publishEngineRevisionRefusalNotes({
      hook: "subagent-stop/dispatch",
      stdin: stopInput("agent-7"),
      refusals: takeEngineRevisionRefusals(),
      store: { ok: true, value: { kind: "at", root: store } },
      directory,
    })).toEqual([]);

    const result = surfaceStopCheckNotes(agentCall, directory, { pinAt: () => ({ kind: "pinned", revision: OTHER }), adoptCommand: () => ADOPT });
    expect(result.kind).toBe("post-tool-use-context");
    const context = result.kind === "post-tool-use-context" ? result.context : "";
    expect(context.split("\n")[0]).toBe(ENGINE_REVISION_REFUSAL_HEADING);
    for (const fragment of [
      `subagent-stop/dispatch (agent agent-7): ${statePath} is pinned to ${OTHER}; the hook ran ${RUNNING}.`,
      `No materialized copy of the pinned engine exists (${materializedEngineRoot(store, OTHER)})`,
      `  ${ADOPT}`,
    ]) expect(context).toContain(fragment);
    expect(readdirSync(directory)).toEqual([]);
  });

  it("is published from the refusals the hook's process recorded, into the subagent directory, taking them", async () => {
    const statePath = pinnedGraph();
    await expect(refuseWrite(statePath)).rejects.toThrow();
    const directory = temp("loom-refusal-notes-");
    const previous = process.env.LOOM_SUBAGENT_DIR;
    process.env.LOOM_SUBAGENT_DIR = directory;
    try {
      expect(noteRecordedEngineRevisionRefusals("subagent-stop/dispatch", stopInput("agent-7"))).toEqual([]);
    } finally {
      if (previous === undefined) delete process.env.LOOM_SUBAGENT_DIR;
      else process.env.LOOM_SUBAGENT_DIR = previous;
    }
    expect(takeEngineRevisionRefusals()).toEqual([]);
    expect(JSON.parse(readFileSync(join(directory, "session-a.engine-revision-agent-7.stop-check-note.json"), "utf8"))).toEqual({
      kind: "engine-revision-refused", hook: "subagent-stop/dispatch", agentId: "agent-7", statePath,
      mismatch: { pinned: OTHER, running: RUNNING }, pinnedEngine: { kind: "store-off" },
    });
  });

  it("is dropped once the graph moved off the refused pin, since the recovery is made", () => {
    const directory = temp("loom-refusal-notes-");
    publishEngineRevisionRefusalNotes({
      hook: "subagent-stop/dispatch", stdin: stopInput("agent-7"), directory,
      refusals: [{ statePath: "/g", mismatch: { pinned: OTHER, running: RUNNING } }],
      store: { ok: true, value: { kind: "off" } },
    });
    expect(surfaceStopCheckNotes(agentCall, directory, { pinAt: () => ({ kind: "pinned", revision: RUNNING }), adoptCommand: () => ADOPT }))
      .toEqual({ kind: "passthrough" });
    expect(readdirSync(directory)).toEqual([]);
  });

  it("keeps one note per Agent and one for the orchestrator's own hooks, the latest of each", () => {
    const directory = temp("loom-refusal-notes-");
    const publish = (stdin: string, hook: string) => publishEngineRevisionRefusalNotes({
      hook, stdin, directory, refusals: [{ statePath: "/g", mismatch: { pinned: OTHER, running: RUNNING } }], store: { ok: true, value: { kind: "off" } },
    });
    publish(stopInput("agent-7"), "subagent-stop/dispatch");
    publish(stopInput("agent-7"), "post-tool-use/record-evidence");
    publish(stopInput(), "pre-tool-use/validate-task-execution");
    expect(readdirSync(directory).sort()).toEqual([
      "session-a.engine-revision-agent-7.stop-check-note.json",
      "session-a.engine-revision-orchestrator.stop-check-note.json",
    ]);
    expect(JSON.parse(readFileSync(join(directory, "session-a.engine-revision-agent-7.stop-check-note.json"), "utf8")))
      .toMatchObject({ hook: "post-tool-use/record-evidence", agentId: "agent-7" });
  });

  it("names, as a fault, a refusal whose hook input names no session", () => {
    const directory = temp("loom-refusal-notes-");
    expect(publishEngineRevisionRefusalNotes({
      hook: "subagent-stop/dispatch", stdin: "not json", directory,
      refusals: [{ statePath: "/g", mismatch: { pinned: OTHER, running: RUNNING } }], store: { ok: true, value: { kind: "off" } },
    })).toEqual([expect.stringContaining("names no session")]);
    expect(readdirSync(directory)).toEqual([]);
  });

  it("publishes nothing when nothing was refused", () => {
    const directory = temp("loom-refusal-notes-");
    expect(publishEngineRevisionRefusalNotes({ hook: "h/x", stdin: stopInput(), directory, refusals: [], store: { ok: true, value: { kind: "off" } } })).toEqual([]);
    expect(readdirSync(directory)).toEqual([]);
  });
});

describe("observePinnedEngine", () => {
  it("says whether the store holds a complete copy of the pinned revision", () => {
    const store = temp("loom-refusal-store-");
    const at = { ok: true as const, value: { kind: "at" as const, root: store } };
    const root = materializedEngineRoot(store, OTHER);
    expect(observePinnedEngine(at, OTHER)).toEqual({ kind: "absent", root });
    mkdirSync(root);
    writeFileSync(join(root, ENGINE_MATERIALIZATION_MARKER), materializationMarkerText(OTHER));
    expect(observePinnedEngine(at, OTHER)).toEqual({ kind: "present", root });
    expect(observePinnedEngine({ ok: true, value: { kind: "off" } }, OTHER)).toEqual({ kind: "store-off" });
    expect(observePinnedEngine({ ok: false, error: "bad store" }, OTHER)).toEqual({ kind: "unknown", reason: "bad store" });
  });
});
