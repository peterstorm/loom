/**
 * loom#245, part 1: a hook the State File refuses for an engine-revision
 * mismatch tells the orchestrating model on its next Agent result, naming
 * both revisions and the exact `adopt-engine-revision` recovery. Before this,
 * a refused SubagentStop reached only the operator's terminal and the
 * orchestrator saw an ordinary Agent result.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { engineRevisionOf } from "../src/core/engine-revision-pin";
import { ENGINE_REVISION_REFUSAL_HEADING } from "../src/core/engine-revision-refusal-note";
import { ENGINE_LAUNCHER_ROOT_VARIABLE, ENGINE_MATERIALIZATION_MARKER, materializationMarkerText, materializedEngineRoot } from "../src/core/engine-store";
import { preI6DefaultVerificationManifest } from "../src/core/verification-manifest";
import {
  collectEngineRevisionRefusals,
  engineRevisionRefused,
  EngineRevisionRefusedError,
} from "../src/engine-revision-refusal";
import { noteEngineRevisionRefusals, observePinnedEngine, publishEngineRevisionRefusalNotes } from "../src/engine-revision-refusal-notes";
import { graphPinAt, PRODUCTION_REFUSAL_PORTS, surfaceStopCheckNotes } from "../src/handlers/post-tool-use/surface-stop-check-notes";
import { runningEngineIdentity, StateManager } from "../src/state-manager";
import { canonicalTempDir } from "./fixtures/canonical-temp-dir";

const OTHER = engineRevisionOf(`sha256:${"0".repeat(64)}`);
const RUNNING = engineRevisionOf(runningEngineIdentity().revision);
const ADOPT = `bun '/plugins/loom/engine/src/cli.ts' helper orchestration adopt-engine-revision --reason "<why this engine>"`;
const CLI = join(__dirname, "../src/cli.ts");

const cleanup: string[] = [];
afterEach(() => {
  for (const path of cleanup.splice(0)) rmSync(path, { recursive: true, force: true });
});

const temp = (prefix: string): string => {
  const dir = canonicalTempDir(prefix);
  cleanup.push(dir);
  return dir;
};

function pinnedGraph(revision = OTHER, root = temp("loom-refusal-graph-"), phase = "execute"): string {
  mkdirSync(join(root, ".claude", "state"), { recursive: true });
  const statePath = join(root, ".claude", "state", "active_task_graph.json");
  writeFileSync(statePath, JSON.stringify({
    current_phase: phase, verification_manifest: preI6DefaultVerificationManifest(), current_wave: 1, phase_artifacts: {}, skipped_phases: [],
    spec_file: null, plan_file: null, executing_tasks: [], wave_gates: {}, tasks: [],
    engine_revision: { schemaVersion: 1, kind: "pinned", revision, adoptions: [] },
  }));
  return statePath;
}

const refuseWrite = (statePath: string) => new StateManager(statePath).update((state) => ({ ...state, plan_file: "plan.md" }));
const stopInput = (agentId?: string) => JSON.stringify({ session_id: "session-a", ...(agentId === undefined ? {} : { agent_id: agentId }) });
const agentCall = { session_id: "session-a", tool_name: "Agent", tool_input: {}, tool_response: {} };
const OFF = { ok: true as const, value: { kind: "off" as const } };

describe("the State File's write boundary", () => {
  it("throws the refusal as a typed error carrying the graph and both revisions", async () => {
    const statePath = pinnedGraph();
    const thrown = await refuseWrite(statePath).then(() => null, (error: unknown) => error);
    expect(thrown).toBeInstanceOf(EngineRevisionRefusedError);
    expect((thrown as EngineRevisionRefusedError).refusal).toEqual({ statePath, mismatch: { pinned: OTHER, running: RUNNING } });
    expect((thrown as Error).message).toContain(`pinned to Loom engine revision ${OTHER}`);
  });

  it("hands its scope every refusal, even one a handler swallowed, with the handler's own outcome", async () => {
    const statePath = pinnedGraph();
    const swallowed = await collectEngineRevisionRefusals(async () => {
      await refuseWrite(statePath).catch(() => undefined);
      return "handled";
    });
    expect(swallowed).toEqual({
      settled: { ok: true, value: "handled" },
      refusals: [{ statePath, mismatch: { pinned: OTHER, running: RUNNING } }],
    });

    const thrown = await collectEngineRevisionRefusals(async () => refuseWrite(statePath));
    expect(thrown.settled).toMatchObject({ ok: false, error: expect.any(EngineRevisionRefusedError) });
    expect(thrown.refusals).toHaveLength(1);
  });

  it("names only a graph the drain can read back: a symlinked ancestor is refused before the revision is judged", async () => {
    // The strict no-follow rule runs first, so every refusal's statePath has
    // no symlinked ancestor and the drain's graphPinAt re-reads the same pin.
    const root = temp("loom-refusal-alias-");
    const real = join(root, "real");
    const statePath = pinnedGraph(OTHER, real);
    symlinkSync(real, join(root, "alias"));

    const aliased = await collectEngineRevisionRefusals(async () =>
      refuseWrite(join(root, "alias", ".claude", "state", "active_task_graph.json")));
    expect(aliased.settled).toMatchObject({ ok: false, error: expect.objectContaining({ code: expect.stringMatching(/^(ELOOP|ENOTDIR)$/) }) });
    expect(aliased.refusals).toEqual([]);

    const [refusal] = (await collectEngineRevisionRefusals(async () => refuseWrite(statePath))).refusals;
    expect(refusal?.statePath).toBe(statePath);
    expect(graphPinAt(statePath)).toEqual({ kind: "pinned", revision: OTHER });
  });

  it("collects nothing for an admitted write, and keeps nothing outside a scope", async () => {
    expect(await collectEngineRevisionRefusals(() => refuseWrite(pinnedGraph(RUNNING))))
      .toEqual({ settled: { ok: true, value: undefined }, refusals: [] });
    engineRevisionRefused({ statePath: "/outside", mismatch: { pinned: OTHER, running: RUNNING } });
    expect((await collectEngineRevisionRefusals(async () => 1)).refusals).toEqual([]);
  });

  it("keeps concurrent scopes apart", async () => {
    const refuse = (statePath: string) => async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      engineRevisionRefused({ statePath, mismatch: { pinned: OTHER, running: RUNNING } });
    };
    const [a, b] = await Promise.all([collectEngineRevisionRefusals(refuse("/a")), collectEngineRevisionRefusals(refuse("/b"))]);
    expect(a.refusals.map(({ statePath }) => statePath)).toEqual(["/a"]);
    expect(b.refusals.map(({ statePath }) => statePath)).toEqual(["/b"]);
  });
});

describe("a refused hook's note", () => {
  it("reaches the orchestrator's next Agent result with both revisions and the recovery, then is gone", async () => {
    const statePath = pinnedGraph();
    const { refusals } = await collectEngineRevisionRefusals(() => refuseWrite(statePath));
    const directory = temp("loom-refusal-notes-");
    const store = temp("loom-refusal-store-");

    expect(publishEngineRevisionRefusalNotes({
      hook: "subagent-stop/dispatch",
      stdin: stopInput("agent-7"),
      refusals,
      store: { ok: true, value: { kind: "at", root: store } },
      directory,
    })).toEqual([]);

    const result = surfaceStopCheckNotes(agentCall, directory, { pinAt: () => ({ kind: "pinned", revision: OTHER }), adoption: () => ({ ok: true, value: ADOPT }) });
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

  it("is dropped once the graph moved off the refused pin, since the recovery is made", () => {
    const directory = temp("loom-refusal-notes-");
    publishEngineRevisionRefusalNotes({
      hook: "subagent-stop/dispatch", stdin: stopInput("agent-7"), directory,
      refusals: [{ statePath: "/g", mismatch: { pinned: OTHER, running: RUNNING } }],
      store: OFF,
    });
    expect(surfaceStopCheckNotes(agentCall, directory, { pinAt: () => ({ kind: "pinned", revision: RUNNING }), adoption: () => ({ ok: true, value: ADOPT }) }))
      .toEqual({ kind: "passthrough" });
    expect(readdirSync(directory)).toEqual([]);
  });

  it("is still surfaced when the launcher named no usable package, saying so instead of another package's command", () => {
    const directory = temp("loom-refusal-notes-");
    publishEngineRevisionRefusalNotes({
      hook: "subagent-stop/dispatch", stdin: stopInput("agent-7"), directory,
      refusals: [{ statePath: "/g", mismatch: { pinned: OTHER, running: RUNNING } }],
      store: OFF,
    });
    vi.stubEnv(ENGINE_LAUNCHER_ROOT_VARIABLE, "plugins/loom");
    try {
      const result = surfaceStopCheckNotes(agentCall, directory, { ...PRODUCTION_REFUSAL_PORTS, pinAt: () => ({ kind: "pinned", revision: OTHER }) });
      const context = result.kind === "post-tool-use-context" ? result.context : "";
      expect(context).toContain(`/g is pinned to ${OTHER}`);
      expect(context).toContain('the Loom package root "plugins/loom" must be an absolute path');
      expect(context).not.toContain("cli.ts");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("keeps one note per Agent and one for the orchestrator's own hooks, the latest of each", () => {
    const directory = temp("loom-refusal-notes-");
    const publish = (stdin: string, hook: string) => publishEngineRevisionRefusalNotes({
      hook, stdin, directory, refusals: [{ statePath: "/g", mismatch: { pinned: OTHER, running: RUNNING } }], store: OFF,
    });
    publish(stopInput("agent-7"), "subagent-stop/dispatch");
    publish(stopInput("agent-7"), "post-tool-use/record-evidence");
    publish(stopInput(), "pre-tool-use/validate-task-execution");
    publish(stopInput("orchestrator"), "subagent-stop/dispatch");
    expect(readdirSync(directory).sort()).toEqual([
      "session-a.engine-revision.agent-agent-7.stop-check-note.json",
      "session-a.engine-revision.agent-orchestrator.stop-check-note.json",
      "session-a.engine-revision.orchestrator.stop-check-note.json",
    ]);
    expect(JSON.parse(readFileSync(join(directory, "session-a.engine-revision.agent-agent-7.stop-check-note.json"), "utf8")))
      .toMatchObject({ kind: "engine-revision-refused", hook: "post-tool-use/record-evidence", agentId: "agent-7" });
  });

  it("names, as a fault, a refusal whose hook input names no session", () => {
    const directory = temp("loom-refusal-notes-");
    expect(publishEngineRevisionRefusalNotes({
      hook: "subagent-stop/dispatch", stdin: "not json", directory,
      refusals: [{ statePath: "/g", mismatch: { pinned: OTHER, running: RUNNING } }], store: OFF,
    })).toEqual([expect.stringContaining("names no session")]);
    expect(readdirSync(directory)).toEqual([]);
  });

  it("publishes nothing when nothing was refused", () => {
    const directory = temp("loom-refusal-notes-");
    expect(publishEngineRevisionRefusalNotes({ hook: "h/x", stdin: stopInput(), directory, refusals: [], store: OFF })).toEqual([]);
    expect(readdirSync(directory)).toEqual([]);
  });
});

describe("noteEngineRevisionRefusals", () => {
  it("never throws: a fault while noting is returned for stderr", () => {
    const refusals = [{ statePath: "/g", mismatch: { pinned: OTHER, running: RUNNING } }];
    expect(noteEngineRevisionRefusals("subagent-stop/dispatch", stopInput("agent-7"), refusals, () => { throw new Error("no home"); }))
      .toEqual(["[loom] subagent-stop/dispatch was refused for its engine revision, but the orchestrator could not be told: no home"]);
  });

  it("does not name the store when nothing was refused", () => {
    expect(noteEngineRevisionRefusals("h/x", stopInput(), [], () => { throw new Error("unreached"); })).toEqual([]);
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
    expect(observePinnedEngine(OFF, OTHER)).toEqual({ kind: "store-off" });
    expect(observePinnedEngine({ ok: false, error: "bad store" }, OTHER)).toEqual({ kind: "unknown", reason: "bad store" });
  });
});

describe("the CLI, end to end", () => {
  /** A repository on `brainstorm` whose graph is pinned to another engine, and a session pointing at it. */
  function refusedRun() {
    const root = temp("loom-refusal-e2e-");
    execFileSync("git", ["init", "--quiet"], { cwd: root });
    const statePath = pinnedGraph(OTHER, root, "brainstorm");
    mkdirSync(join(root, ".claude", "specs"), { recursive: true });
    writeFileSync(join(root, ".claude", "specs", "brainstorm.md"), "ideas");
    const subagents = temp("loom-refusal-e2e-subagents-");
    const session = `refusal-e2e-${process.pid}`;
    writeFileSync(join(subagents, `${session}.task_graph`), statePath);
    const run = (args: readonly string[], input: string, env: Record<string, string> = {}) => spawnSync("bun", [CLI, ...args], {
      cwd: root,
      input,
      encoding: "utf8",
      timeout: 60_000,
      env: { ...process.env, PI_CODING_AGENT: "", PI_CODING_AGENT_DIR: "", LOOM_SUBAGENT_DIR: subagents, LOOM_ENGINE_STORE: "off", ...env },
    });
    return { root, statePath, subagents, session, run };
  }

  it("a hook whose handler swallowed the refusal leaves the orchestrator's note, and the graph untouched", () => {
    const { statePath, subagents, session, run } = refusedRun();
    const before = readFileSync(statePath, "utf8");
    const result = run(["subagent-stop", "advance-phase"], JSON.stringify({
      session_id: session, agent_id: "agent-7", agent_type: "brainstorm-agent", agent_transcript_path: "",
    }));
    expect(result.stderr).toContain(`pinned to Loom engine revision ${OTHER}`);
    const note = join(subagents, `${session}.engine-revision.agent-agent-7.stop-check-note.json`);
    expect(existsSync(note), result.stderr).toBe(true);
    expect(JSON.parse(readFileSync(note, "utf8"))).toEqual({
      kind: "engine-revision-refused", hook: "subagent-stop/advance-phase", agentId: "agent-7", statePath,
      mismatch: { pinned: OTHER, running: RUNNING }, pinnedEngine: { kind: "store-off" },
    });
    expect(readFileSync(statePath, "utf8")).toBe(before);
  }, 60_000);

  it("a helper's refusal reaches its caller on stderr, and leaves no note", () => {
    const { statePath, subagents, session, run } = refusedRun();
    const result = run(["helper", "set-phase", "--phase", "specify"], "", { LOOM_STATE_PATH: statePath });
    expect(result.stderr).toContain(`pinned to Loom engine revision ${OTHER}`);
    expect(result.status).not.toBe(0);
    expect(readdirSync(subagents)).toEqual([`${session}.task_graph`]);
  }, 60_000);
});
