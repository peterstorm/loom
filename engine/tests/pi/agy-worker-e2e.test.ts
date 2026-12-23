/**
 * The `loom_agy_worker` Pi tool through the real extension boundary: spawn
 * admission and lifecycle reservation on `tool_call`, the isolated-worktree
 * agy worker run (fake binary, no model call), and capture on `tool_result`:
 * a decomposition, and a security verifier's ballot over the brief it was given.
 */

import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import loomPiExtension from "../../../pi/extension";
import { LOOM_AGY_WORKER_TOOL } from "../../../pi/agy-worker-tool";
import { VERIFICATION_RESULT_JSON_SCHEMA } from "../../src/core/security-verification";
import { preI6DefaultVerificationManifest } from "../../src/core/verification-manifest";
import { fsSessionRegistry } from "../../src/machine";
import { expectedPiAgentDefinition } from "../../src/utils/render-pi-agent";
import { createAgyTestEnv, type AgyTestEnv } from "../fixtures/agy-test-env";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";
import { singleTaskPayload } from "../fixtures/decompose-capture";
import { advertiseInstalledLaunchPort, SynchronousEventBus } from "../fixtures/emission-launch-port";
import { writeFakeAgy } from "../fixtures/fake-agy";
import { fixturePiAgentDirectory } from "../fixtures/fixture-pi-agent-directory";
import { committedRepository } from "../fixtures/git-repository";
import { sessionIdOf } from "../fixtures/machine-identities";
import { fixtureSession, withFixturePiSession } from "../fixtures/pi-session";
import { RUN_DIR_ENV, RUNS_ROOT_ENV } from "../../src/orchestration/harness-capture-runtime";
import { huntedRun, isolateSubagentDir, removeRuns } from "../handlers/security-audit-harness";
import { resumeVerification, startVerification, verificationPlan } from "../handlers/security-verification-harness";

const packageRoot = fileURLToPath(new URL("../../../", import.meta.url));
type Handler = (event: Record<string, unknown>, context: Record<string, unknown>) => unknown;
type RegisteredTool = Parameters<ExtensionAPI["registerTool"]>[0];

let env: AgyTestEnv | undefined;
let root: string | undefined;

afterEach(() => {
  vi.unstubAllEnvs();
  removeRuns();
  env?.cleanup();
  env = undefined;
  if (root !== undefined) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

type LoadedExtension = Readonly<{
  emit: (event: string, payload: Record<string, unknown>) => Promise<readonly unknown[]>;
  tool: RegisteredTool;
  context: unknown;
  session: ReturnType<typeof fixtureSession>;
}>;

/** Run `use` against the real extension in a Pi session of `repository`, with `agent`'s rendered definition installed. */
async function withLoadedExtension(repository: string, agent: string, use: (loaded: LoadedExtension) => Promise<void>): Promise<void> {
  await withFixturePiSession(repository, async () => {
    const session = fixtureSession(repository);
    const agentDir = join(session.directory, "pi-agent");
    mkdirSync(join(agentDir, "agents"), { recursive: true });
    for (const file of ["models.json", "model-routing.json"]) {
      copyFileSync(join(fixturePiAgentDirectory(), file), join(agentDir, file));
    }
    writeFileSync(join(agentDir, "agents", `${agent}.md`), expectedPiAgentDefinition(agent, packageRoot));
    vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
    vi.stubEnv("CLAUDE_PROJECT_DIR", repository);

    const handlers = new Map<string, Handler[]>();
    const tools = new Map<string, RegisteredTool>();
    const events = new SynchronousEventBus();
    advertiseInstalledLaunchPort(events);
    loomPiExtension({
      on: (event: string, handler: Handler) => handlers.set(event, [...(handlers.get(event) ?? []), handler]),
      registerTool: (tool: RegisteredTool) => tools.set(tool.name, tool),
      registerCommand: () => undefined,
      events,
    } as never, () => []);
    const context = {
      cwd: repository,
      hasUI: false,
      sessionManager: { getSessionId: () => session.sessionId, getSessionFile: () => session.sessionFile },
    };
    const emit: LoadedExtension["emit"] = async (event, payload) => {
      const responses: unknown[] = [];
      for (const handler of handlers.get(event) ?? []) responses.push(await handler(payload, context));
      return responses;
    };
    const tool = tools.get(LOOM_AGY_WORKER_TOOL);
    if (tool === undefined) throw new Error("loom_agy_worker was not registered");
    try {
      await use({ emit, tool, context, session });
    } finally {
      await emit("session_shutdown", { reason: "quit" });
    }
  });
}

describe("loom_agy_worker end to end through the Pi extension", () => {
  it("admits a decompose spawn, runs agy in a stripped isolated worktree, captures the answer, and releases the reservation", async () => {
    env = createAgyTestEnv();
    root = canonicalTempDir("loom-agy-e2e-");
    const repository = root;
    committedRepository(repository, {
      "plan.md": "# Plan\n\nNo models.\n",
      ".agents/hooks.json": '{"hooks":{}}\n',
      ".agents/plugins/probe/plugin.json": "{}\n",
      ".agents/rules/evil.md": "rule\n",
      ".agents/skills/evil/SKILL.md": "skill\n",
      ".agents/agents/evil.md": "agent\n",
      "AGENTS.md": "prompt\n",
      "GEMINI.md": "prompt\n",
      ".gemini/config.json": "{}\n",
      "seed.txt": "seed\n",
    });
    const plan = join(repository, "plan.md");
    const answer = JSON.stringify(singleTaskPayload(plan));
    const statePath = join(repository, ".claude", "state", "active_task_graph.json");
    mkdirSync(join(repository, ".claude", "state"), { recursive: true });
    writeFileSync(statePath, JSON.stringify({
      current_phase: "decompose",
      verification_manifest: preI6DefaultVerificationManifest(),
      phase_artifacts: { architecture: plan },
      skipped_phases: ["plan-alignment"],
      spec_file: null,
      plan_file: plan,
      tasks: [],
      wave_gates: {},
    }));
    const fakeDir = env.tempDir();
    const fakeAgy = writeFakeAgy(fakeDir);
    const log = join(fakeDir, "agy.log");
    env.setEnv("HOME", env.tempDir());
    env.setEnv("AGY_BIN", fakeAgy);
    env.setEnv("FAKE_AGY_MODE", "success");
    env.setEnv("FAKE_AGY_RESPONSE", answer);
    env.setEnv("FAKE_AGY_LOG", log);

    await withLoadedExtension(repository, "decompose-agent", async ({ emit, tool, context, session }) => {
      const toolCallId = "agy-e2e-decompose";
      const input = { agent: "decompose-agent", task: "Decompose the plan at plan.md." };
      expect(await emit("tool_call", { toolName: LOOM_AGY_WORKER_TOOL, toolCallId, input })).toEqual([undefined]);
      const result = await tool.execute(toolCallId, input, undefined, () => undefined, context as never);
      const firstBlock = result.content[0];
      const responseText = firstBlock !== undefined && firstBlock.type === "text" ? firstBlock.text : "";
      expect(responseText).toBe(answer);
      expect(result.details).toMatchObject({
        mode: "single",
        results: [{ agent: "decompose-agent", backend: "agy", exitCode: 0, stopReason: "stop" }],
      });

      const settled = await emit("tool_result", {
        toolName: LOOM_AGY_WORKER_TOOL,
        toolCallId,
        input,
        content: result.content,
        details: result.details,
        isError: false,
      });
      expect(JSON.stringify(settled)).not.toContain("decompose capture failed");
      const graph = JSON.parse(readFileSync(statePath, "utf-8")) as {
        decompose_capture?: { kind?: string; agentId?: string; attempt?: number };
      };
      expect(graph.decompose_capture).toMatchObject({
        kind: "admitted",
        agentId: `pi:${toolCallId}:0`,
        attempt: 1,
      });
      expect(fsSessionRegistry.readActiveRoster(sessionIdOf(session.sessionId))).toEqual([]);

      const observed = JSON.parse(readFileSync(log, "utf-8")) as {
        args: string[];
        cwd: string;
        hasHooks: boolean;
        pluginNames: string[];
        hasAgents: boolean;
        hasRules: boolean;
        hasSkills: boolean;
        hasAgentsMd: boolean;
        hasGeminiMd: boolean;
        hasWorkerPlugin: boolean;
        hasWorkerAgent: boolean;
        hasWorkerHooks: boolean;
        hasWorkerHookScript: boolean;
        hasReceiptDir: boolean;
        hasReceiptToken: boolean;
        receiptTokenInArgs: boolean;
      };
      expect(observed.args).toContain("--sandbox");
      expect(observed.args).toContain("--settings");
      expect(observed.args).toContain("--agent");
      expect(observed.args[observed.args.indexOf("--agent") + 1]).toBe("loom-agy-readonly");
      expect(observed.args).not.toContain("--dangerously-skip-permissions");
      const settingsPath = observed.args[observed.args.indexOf("--settings") + 1];
      expect(settingsPath).toBeDefined();
      if (settingsPath !== undefined) expect(existsSync(settingsPath)).toBe(false);
      expect(observed.cwd).not.toBe(repository);
      expect(observed).toMatchObject({
        hasHooks: false,
        pluginNames: ["loom-agy-worker"],
        hasAgents: false,
        hasRules: false,
        hasSkills: false,
        hasAgentsMd: false,
        hasGeminiMd: false,
        hasWorkerPlugin: true,
        hasWorkerAgent: true,
        hasWorkerHooks: true,
        hasWorkerHookScript: true,
        hasReceiptDir: true,
        hasReceiptToken: true,
        receiptTokenInArgs: false,
      });
      expect(existsSync(observed.cwd)).toBe(false);
      expect(existsSync(join(repository, ".agents/hooks.json"))).toBe(true);
      expect(existsSync(join(repository, ".agents/plugins/probe/plugin.json"))).toBe(true);
      expect(existsSync(join(repository, ".agents/skills/evil/SKILL.md"))).toBe(true);
      expect(existsSync(join(repository, "AGENTS.md"))).toBe(true);
      expect(existsSync(join(repository, "GEMINI.md"))).toBe(true);
    });
  }, 60_000);

  it.each([
    { title: "gives a security verifier its brief, and the audit accepts the answer agy read from it", mode: "judge-brief", next: "done" },
    { title: "never captures a verifier whose action was denied, and the audit issues its second attempt", mode: "soft-denied", next: "spawn-batch" },
  ])("$title", async ({ mode, next }) => {
    env = createAgyTestEnv();
    root = canonicalTempDir("loom-agy-e2e-");
    committedRepository(root, { "seed.txt": "seed\n" });
    env.setEnv("HOME", env.tempDir());
    env.setEnv("AGY_BIN", writeFakeAgy(env.tempDir()));
    env.setEnv("FAKE_AGY_MODE", mode);
    const log = join(env.tempDir(), "agy.log");
    env.setEnv("FAKE_AGY_LOG", log);
    vi.stubEnv("LOOM_SUBAGENT_DIR", undefined);
    isolateSubagentDir();
    const plan = await verificationPlan(await huntedRun({ units: 1 }));
    if (plan === null) throw new Error("the audit owes no verification run");
    const request = (await startVerification(plan)).requests?.[0];
    if (request === undefined) throw new Error("start printed no verifier request");
    vi.stubEnv(RUNS_ROOT_ENV, plan.runsRoot);
    vi.stubEnv(RUN_DIR_ENV, join(plan.runsRoot, plan.run));

    await withLoadedExtension(root, "security-verifier-agent", async ({ emit, tool, context }) => {
      const toolCallId = "agy-e2e-verifier";
      // The caller's own schema: the role's must win, or the answer would fit nothing the run reads.
      const input = { agent: "security-verifier-agent", task: request.task, schema: "{}" };
      expect(await emit("tool_call", { toolName: LOOM_AGY_WORKER_TOOL, toolCallId, input })).toEqual([undefined]);
      const result = await tool.execute(toolCallId, input, undefined, () => undefined, context as never);
      await emit("tool_result", {
        toolName: LOOM_AGY_WORKER_TOOL, toolCallId, input, content: result.content, details: result.details, isError: false,
      });
    });

    const spawned = JSON.parse(readFileSync(log, "utf8")) as { args: string[]; workerAgentHasFinish: boolean };
    expect(spawned.args[spawned.args.indexOf("--json-schema") + 1]).toBe(VERIFICATION_RESULT_JSON_SCHEMA);
    // agy hands in a structured answer through this tool.
    expect(spawned.workerAgentHasFinish).toBe(true);

    const { action } = await resumeVerification(plan);
    expect(action?.kind).toBe(next);
    if (next === "spawn-batch") expect(action?.requests?.map(({ authority }) => authority.attempt)).toEqual([2]);
  }, 60_000);
});
