/**
 * The `loom_agy_worker` Pi tool through the real extension boundary: spawn
 * admission and lifecycle reservation on `tool_call`, the isolated-worktree
 * agy worker run (fake binary, no model call), and decompose capture on
 * `tool_result`.
 */

import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import loomPiExtension from "../../../pi/extension";
import { LOOM_AGY_WORKER_TOOL } from "../../../pi/agy-worker-tool";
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

const packageRoot = fileURLToPath(new URL("../../../", import.meta.url));
type Handler = (event: Record<string, unknown>, context: Record<string, unknown>) => unknown;
type RegisteredTool = Parameters<ExtensionAPI["registerTool"]>[0];

let env: AgyTestEnv | undefined;
let root: string | undefined;

afterEach(() => {
  env?.cleanup();
  env = undefined;
  if (root !== undefined) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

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

    await withFixturePiSession(repository, async () => {
      const session = fixtureSession(repository);
      const agentDir = join(session.directory, "pi-agent");
      mkdirSync(join(agentDir, "agents"), { recursive: true });
      for (const file of ["models.json", "model-routing.json"]) {
        copyFileSync(join(fixturePiAgentDirectory(), file), join(agentDir, file));
      }
      writeFileSync(join(agentDir, "agents", "decompose-agent.md"), expectedPiAgentDefinition("decompose-agent", packageRoot));
      process.env.PI_CODING_AGENT_DIR = agentDir;
      const previousProjectDir = process.env.CLAUDE_PROJECT_DIR;
      process.env.CLAUDE_PROJECT_DIR = repository;

      const handlers = new Map<string, Handler[]>();
      const tools = new Map<string, RegisteredTool>();
      const events = new SynchronousEventBus();
      advertiseInstalledLaunchPort(events);
      const api = {
        on: (event: string, handler: Handler) => handlers.set(event, [...(handlers.get(event) ?? []), handler]),
        registerTool: (tool: RegisteredTool) => tools.set(tool.name, tool),
        registerCommand: () => undefined,
        events,
      };
      loomPiExtension(api as never, () => []);
      const context = {
        cwd: repository,
        hasUI: false,
        sessionManager: {
          getSessionId: () => session.sessionId,
          getSessionFile: () => session.sessionFile,
        },
      };
      const emit = async (event: string, payload: Record<string, unknown>): Promise<readonly unknown[]> => {
        const responses: unknown[] = [];
        for (const handler of handlers.get(event) ?? []) responses.push(await handler(payload, context));
        return responses;
      };

      try {
        const toolCallId = "agy-e2e-decompose";
        const input = { agent: "decompose-agent", task: "Decompose the plan at plan.md." };
        expect(await emit("tool_call", { toolName: LOOM_AGY_WORKER_TOOL, toolCallId, input })).toEqual([undefined]);
        const tool = tools.get(LOOM_AGY_WORKER_TOOL);
        if (tool === undefined) throw new Error("loom_agy_worker was not registered");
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
      } finally {
        await emit("session_shutdown", { reason: "quit" });
        if (previousProjectDir === undefined) delete process.env.CLAUDE_PROJECT_DIR;
        else process.env.CLAUDE_PROJECT_DIR = previousProjectDir;
      }
    });
  }, 60_000);
});
