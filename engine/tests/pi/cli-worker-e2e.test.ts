/**
 * A CLI backend under Pi's `subagent` tool, through the real extension boundary:
 * spawn admission and lifecycle reservation on `tool_call`, the run through the
 * port the launcher uses (stand-in program, no model call), and capture on
 * `tool_result`: a decomposition, and a security verifier's ballot over the
 * brief it was given.
 */

import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import loomPiExtension from "../../../pi/extension";
import type { CliWorkerPort } from "../../../pi/cli-worker-port";
import { LOOM_CLI_WORKER_CHANNEL } from "../../../pi/cli-worker-port";
import type { CliBackend } from "../../src/core/cli-backend";
import { VERIFICATION_RESULT_JSON_SCHEMA } from "../../src/core/security-verification";
import { preI6DefaultVerificationManifest } from "../../src/core/verification-manifest";
import { fsSessionRegistry } from "../../src/machine";
import { expectedPiAgentDefinition } from "../../src/utils/render-pi-agent";
import { createAgyTestEnv, type AgyTestEnv } from "../fixtures/agy-test-env";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";
import { singleTaskPayload } from "../fixtures/decompose-capture";
import { advertiseInstalledLaunchPort, SynchronousEventBus } from "../fixtures/emission-launch-port";
import { writeFakeAgy } from "../fixtures/fake-agy";
import { writeFakeClaude } from "../fixtures/fake-claude";
import { fixturePiAgentDirectory } from "../fixtures/fixture-pi-agent-directory";
import { committedRepository, headOf } from "../fixtures/git-repository";
import { sessionIdOf } from "../fixtures/machine-identities";
import { fixtureSession, withFixturePiSession } from "../fixtures/pi-session";
import { RUN_DIR_ENV, RUNS_ROOT_ENV } from "../../src/orchestration/harness-capture-runtime";
import { huntedRun, isolateSubagentDir, removeRuns } from "../handlers/security-audit-harness";
import { resumeVerification, startVerification, verificationPlan } from "../handlers/security-verification-harness";

const packageRoot = fileURLToPath(new URL("../../../", import.meta.url));
type Handler = (event: Record<string, unknown>, context: Record<string, unknown>) => unknown;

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
  /** What the launcher returns for one task it ran on `backend`. */
  launch: (backend: CliBackend, input: Readonly<{ agent: string; task: string }>, tools: readonly string[]) => Promise<Record<string, unknown>>;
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
    const events = new SynchronousEventBus();
    advertiseInstalledLaunchPort(events);
    loomPiExtension({
      on: (event: string, handler: Handler) => handlers.set(event, [...(handlers.get(event) ?? []), handler]),
      registerTool: () => undefined,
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
    const launch: LoadedExtension["launch"] = async (backend, { agent: name, task }, tools) => {
      let port: CliWorkerPort | undefined;
      events.emit(LOOM_CLI_WORKER_CHANNEL, { kind: "connect", respond: (answer: CliWorkerPort) => { port = answer; } });
      if (port === undefined) throw new Error("the extension registered no CLI worker port");
      const { answer, errorMessage, ...result } = await port.run({ backend, agent: name, task, tools, model: "a-model", thinking: "low", systemPrompt: "", cwd: repository, signal: undefined, onStep: () => undefined });
      return {
        ...result, agent: name, agentSource: "user", task,
        messages: answer === null ? [] : [{ role: "assistant", content: [{ type: "text", text: answer }] }],
        ...(errorMessage === null ? {} : { errorMessage }),
      };
    };
    try {
      await use({ emit, launch, session });
    } finally {
      await emit("session_shutdown", { reason: "quit" });
    }
  });
}

describe("a CLI backend end to end through the Pi extension", () => {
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

    await withLoadedExtension(repository, "decompose-agent", async ({ emit, launch, session }) => {
      const toolCallId = "agy-e2e-decompose";
      const input = { agent: "decompose-agent", task: "Decompose the plan at plan.md." };
      expect(await emit("tool_call", { toolName: "subagent", toolCallId, input })).toEqual([undefined]);
      const result = await launch("agy", input, ["read", "grep", "find"]);
      expect(result).toMatchObject({ backend: "agy", exitCode: 0, stopReason: "stop", messages: [{ content: [{ text: answer }] }] });

      const settled = await emit("tool_result", {
        toolName: "subagent",
        toolCallId,
        input,
        content: [],
        details: { mode: "single", results: [result] },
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
    { title: "gives a security verifier its brief, and the audit accepts the answer agy read from it", backend: "agy", mode: "judge-brief", next: "done" },
    { title: "gives a security verifier its brief, and the audit accepts the answer claude read from it", backend: "claude", mode: "judge-brief", next: "done" },
    { title: "never captures a verifier whose action was denied, and the audit issues its second attempt", backend: "agy", mode: "soft-denied", next: "spawn-batch" },
    { title: "never captures a verifier whose run failed, and the audit issues its second attempt", backend: "claude", mode: "crash", next: "spawn-batch" },
  ] as const)("$title", async ({ backend, mode, next }) => {
    env = createAgyTestEnv();
    root = canonicalTempDir("loom-agy-e2e-");
    // The file the audit's finding is about: a worker that could not see it would be refused the brief.
    committedRepository(root, { "src/api/login.ts": "export {};\n" });
    env.setEnv("HOME", env.tempDir());
    env.setEnv("AGY_BIN", writeFakeAgy(env.tempDir()));
    env.setEnv("CLAUDE_BIN", writeFakeClaude(env.tempDir()));
    env.setEnv("FAKE_AGY_MODE", mode);
    env.setEnv("FAKE_CLAUDE_MODE", mode);
    const log = join(env.tempDir(), "cli.log");
    env.setEnv("FAKE_AGY_LOG", log);
    env.setEnv("FAKE_CLAUDE_LOG", log);
    vi.stubEnv("LOOM_SUBAGENT_DIR", undefined);
    isolateSubagentDir();
    const plan = await verificationPlan(await huntedRun({ units: 1, audited: { repo: root, source: headOf(root) } }));
    if (plan === null) throw new Error("the audit owes no verification run");
    const request = (await startVerification(plan)).requests?.[0];
    if (request === undefined) throw new Error("start printed no verifier request");
    vi.stubEnv(RUNS_ROOT_ENV, plan.runsRoot);
    vi.stubEnv(RUN_DIR_ENV, join(plan.runsRoot, plan.run));

    await withLoadedExtension(root, "security-verifier-agent", async ({ emit, launch }) => {
      const toolCallId = "agy-e2e-verifier";
      const input = { agent: "security-verifier-agent", task: request.task };
      expect(await emit("tool_call", { toolName: "subagent", toolCallId, input })).toEqual([undefined]);
      // Admission replaced the run's marker with the task the child receives.
      const result = await launch(backend, input, ["read", "bash"]);
      await emit("tool_result", {
        toolName: "subagent", toolCallId, input, content: [], details: { mode: "single", results: [result] }, isError: false,
      });
    });

    const spawned = JSON.parse(readFileSync(log, "utf8")) as { args: string[]; workerAgentHasFinish?: boolean };
    // claude refuses to start on a schema that names its dialect.
    const { $schema, ...rules } = JSON.parse(VERIFICATION_RESULT_JSON_SCHEMA);
    expect(JSON.parse(spawned.args[spawned.args.indexOf("--json-schema") + 1]!)).toEqual(backend === "claude" ? rules : { $schema, ...rules });
    // agy hands in a structured answer through this tool.
    if (backend === "agy") expect(spawned.workerAgentHasFinish).toBe(true);

    const { action } = await resumeVerification(plan);
    expect(action?.kind).toBe(next);
    if (next === "spawn-batch") expect(action?.requests?.map(({ authority }) => authority.attempt)).toEqual([2]);
  }, 60_000);
});
