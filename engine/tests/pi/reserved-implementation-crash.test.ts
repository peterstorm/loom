/**
 * A reserved Pi implementation slot whose result processing crashes (ADR-0130):
 * the engine's own crash is the environment's fault, so it settles the
 * attempt as `infrastructure-blocked` with `environment-fault:result-processing-crashed`,
 * consumes no semantic attempt, and logs the settlement with its remedy; the
 * third crash running reaches the Environment Block Cap and escalates the
 * Task with the fix and the exact remediation command.
 *
 * Driven through the real extension (`pi/extension.ts`): `tool_call` reserves
 * the slot, `tool_result` processes it, and the second locked update (the
 * result application) is made to throw.
 */

import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ENVIRONMENT_BLOCK_CAP } from "../../src/core/environment-block-cap";
import { deriveImplementationRetryDisposition } from "../../src/core/implementation-retry";
import { preI6DefaultVerificationManifest } from "../../src/core/verification-manifest";
import { StateManager } from "../../src/state-manager";
import { fixturePiAgentDirectory } from "../fixtures/fixture-pi-agent-directory";
import { piProcess, type FakePi } from "../fixtures/fake-pi";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const fixtureBase = join(ROOT, ".loom", "completion-reports");
mkdirSync(fixtureBase, { recursive: true });
const temp = realpathSync.native(mkdtempSync(join(fixtureBase, "loom-pi-reserved-crash-")));
const statePath = join(temp, "active_task_graph.json");
const subagentDir = join(temp, "subagents");
const piAgentDir = join(temp, "pi-agent");
const planPath = join(temp, "plan.md");
const ENV_KEYS = [
  "LOOM_STATE_PATH",
  "PI_CODING_AGENT_DIR",
  "LOOM_SUBAGENT_DIR",
  "LOOM_ORCHESTRATION_RUNS_ROOT",
  "LOOM_ORCHESTRATION_RUN_DIR",
] as const;
const previous = ENV_KEYS.map((key) => [key, process.env[key]] as const);

// Hermetic agent sync: no ambient parent model and no machine routing config;
// the spawn's route answers from the fixture's fake local route.
const isolatedHome = join(temp, "routing-home");
mkdirSync(isolatedHome, { recursive: true });
execFileSync("bash", [join(ROOT, "scripts/sync-pi-agents.sh")], {
  cwd: ROOT,
  env: { ...process.env, PI_CODING_AGENT_DIR: piAgentDir, HOME: isolatedHome, PI_PROVIDER: "", PI_MODEL: "" },
});
cpSync(join(fixturePiAgentDirectory(), "models.json"), join(piAgentDir, "models.json"));
writeFileSync(planPath, "# Plan\n");

const graph = () => ({
  current_phase: "execute",
  verification_manifest: preI6DefaultVerificationManifest(),
  phase_artifacts: { architecture: planPath },
  skipped_phases: ["plan-alignment"],
  spec_file: null,
  plan_file: planPath,
  current_wave: 1,
  executing_tasks: [],
  wave_gates: {},
  tasks: [{
    id: "T1",
    description: "settle a crashed result",
    agent: "code-implementer-agent",
    wave: 1,
    status: "pending",
    depends_on: [],
    review_status: "pending",
    file_list: ["pi/extension.ts"],
  }],
});

beforeEach(() => {
  // The engine leaves the State File read-only between its own writes.
  try {
    chmodSync(statePath, 0o644);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  writeFileSync(statePath, JSON.stringify(graph(), null, 2));
  process.env.LOOM_STATE_PATH = statePath;
  process.env.PI_CODING_AGENT_DIR = piAgentDir;
  process.env.LOOM_SUBAGENT_DIR = subagentDir;
  delete process.env.LOOM_ORCHESTRATION_RUNS_ROOT;
  delete process.env.LOOM_ORCHESTRATION_RUN_DIR;
});

afterAll(() => {
  for (const [key, value] of previous) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(temp, { recursive: true, force: true });
});

const PROMPT = "Task ID: T1\nUse the code-implementer skill. Implement and test.";

/** Reserve T1 under `toolCallId`, then deliver its result while the result application throws. */
async function crashOnce(pi: FakePi, context: Record<string, unknown>, toolCallId: string): Promise<unknown[]> {
  expect(await pi.emit("tool_call", {
    toolName: "subagent", toolCallId,
    input: { agent: "code-implementer-agent", task: PROMPT, agentScope: "user" },
  }, context)).toEqual([undefined]);
  const originalUpdateAndReturn = StateManager.prototype.updateAndReturn;
  let calls = 0;
  const updateAndReturn = vi.spyOn(StateManager.prototype, "updateAndReturn")
    .mockImplementation(async function (this: typeof StateManager.prototype, mutate) {
      calls += 1;
      if (calls === 2) throw new Error(`injected result application failure (${toolCallId})`);
      return originalUpdateAndReturn.call(this, mutate);
    });
  try {
    return await pi.emit("tool_result", {
      toolName: "subagent", toolCallId, content: [],
      details: { results: [{ agent: "code-implementer-agent", task: PROMPT, exitCode: 0, messages: [] }] },
    }, context);
  } finally {
    updateAndReturn.mockRestore();
  }
}

const persistedT1 = () => JSON.parse(readFileSync(statePath, "utf8")).tasks[0];

describe("a reserved Pi implementation whose result processing crashes (ADR-0130)", () => {
  it("settles an environment block that consumes no attempt and logs the settlement with its remedy", async () => {
    const pi = piProcess();
    const context = { cwd: ROOT, sessionManager: { getSessionId: () => "019fca39-f989-7510-8e62-50dadbcad5c1" } };
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const responses = await crashOnce(pi, context, "call-reserved-crash-once");

      expect(responses).toContainEqual(expect.objectContaining({
        isError: true,
        content: [expect.objectContaining({ text: expect.stringContaining("injected result application failure") })],
      }));
      const task = persistedT1();
      expect(task).toMatchObject({
        status: "pending",
        revalidation_required: true,
        implementation_attempt_history: [{
          transition: "infrastructure-blocked",
          semanticAttempt: 1,
          consumesSemanticAttempt: false,
          failureKinds: expect.arrayContaining(["environment-fault:result-processing-crashed"]),
        }],
      });
      expect(task.retry_count ?? 0).toBe(0);
      const logged = stderr.mock.calls.map(([text]) => String(text)).join("");
      expect(logged).toContain("loom(pi): T1 settlement: infrastructure-blocked");
      expect(logged).toContain(
        "T1 may be dispatched again; 2 more consecutive environment block(s) escalate it. " +
        "If the block persists, fix result-processing-crashed: the engine crashed while processing the result",
      );
    } finally {
      stderr.mockRestore();
    }
  });

  it("escalates at the Environment Block Cap on the third crash running, naming the fix and the remediation command", async () => {
    const pi = piProcess();
    const context = { cwd: ROOT, sessionManager: { getSessionId: () => "019fca39-f989-7510-8e62-50dadbcad5c2" } };
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      for (let block = 1; block <= ENVIRONMENT_BLOCK_CAP; block += 1) {
        await crashOnce(pi, context, `call-reserved-crash-cap-${block}`);
      }

      const task = persistedT1();
      const history = task.implementation_attempt_history;
      expect(history).toHaveLength(ENVIRONMENT_BLOCK_CAP);
      for (const receipt of history) {
        expect(receipt).toMatchObject({ transition: "infrastructure-blocked", semanticAttempt: 1, consumesSemanticAttempt: false });
        expect(receipt.failureKinds).toContain("environment-fault:result-processing-crashed");
      }
      expect(task.retry_count ?? 0).toBe(0);
      const terminal = history[ENVIRONMENT_BLOCK_CAP - 1].receiptId;
      expect(deriveImplementationRetryDisposition(task, undefined))
        .toMatchObject({ kind: "escalated", cause: "environment-blocks-exhausted", receiptId: terminal });
      const logged = stderr.mock.calls.map(([text]) => String(text)).join("");
      expect(logged).toContain(
        "T1 is escalated: after fixing each environment fault (result-processing-crashed: " +
        "the engine crashed while processing the result",
      );
      expect(logged).toContain(
        `remediate it: helper orchestration remediate --task 'T1' --receipt '${terminal}' ` +
        "--reason '<why a fresh attempt is now sanctioned>'",
      );
    } finally {
      stderr.mockRestore();
    }
  });
});
