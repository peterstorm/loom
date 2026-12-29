/**
 * The order refusal in the real Pi extension (ADR-0124): `tool_call` answers a
 * granted child's out-of-order implementation write with the refusal
 * `write-order-feedback` decides, and lets its other writes through. What is
 * decided, and why, is pinned in `write-order-feedback.test.ts`.
 */
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";
import { withEnvOverlay } from "../fixtures/env-overlay";
import { piProcess } from "../fixtures/fake-pi";
import { fixturePiAgentDirectory } from "../fixtures/fixture-pi-agent-directory";
import { committedRepository, write } from "../fixtures/git-repository";
import { OWED_ERA, i6Graph, requiredTask } from "../fixtures/red-then-green-status-fixtures";

const PACKAGE = fileURLToPath(new URL("../../../", import.meta.url));
const temp = canonicalTempDir("loom-pi-order-refusal-");
afterAll(() => rmSync(temp, { recursive: true, force: true }));

const session = (id: string, cwd: string) => ({ cwd, sessionManager: { getSessionId: () => id }, hasUI: false });

describe("the Pi extension's tool_call", () => {
  it("refuses a child's first implementation write before any red, and admits its test file's", async () => {
    const root = join(temp, "project");
    const agents = join(temp, "pi-agent");
    const home = join(temp, "home");
    const planFile = join(temp, "plan.md");
    for (const directory of [root, home]) mkdirSync(directory);
    execFileSync("bash", [join(PACKAGE, "scripts/sync-pi-agents.sh")], {
      cwd: PACKAGE, env: { ...process.env, PI_CODING_AGENT_DIR: agents, HOME: home, PI_PROVIDER: "", PI_MODEL: "" },
    });
    cpSync(join(fixturePiAgentDirectory(), "models.json"), join(agents, "models.json"));
    writeFileSync(planFile, "# Plan\n");
    committedRepository(root, { ".gitignore": ".pi/\n", "src/one.ts": "one\n" });
    write(root, ".pi/state/active_task_graph.json", JSON.stringify({
      ...i6Graph([requiredTask("T1", OWED_ERA, ["src/one.ts", "src/one.test.ts"])]),
      spec_trace_version: 2, plan_file: planFile, phase_artifacts: { architecture: planFile }, skipped_phases: ["plan-alignment"],
    }));

    await withEnvOverlay({
      LOOM_STATE_PATH: undefined, LOOM_ORCHESTRATION_RUNS_ROOT: undefined, LOOM_ORCHESTRATION_RUN_DIR: undefined,
      PI_CODING_AGENT_DIR: agents, LOOM_SUBAGENT_DIR: join(temp, "subagents"),
    }, async () => {
      const pi = piProcess();
      const spawn = { agent: "code-implementer-agent", task: "Task ID: T1\nUse the code-implementer skill. Implement and test." };
      const parent = session("019fca39-f989-7510-8e62-50dadbcae011", root);
      expect(await pi.emit("tool_call", { toolName: "subagent", toolCallId: "call-1", input: { tasks: [spawn], agentScope: "user" } }, parent)).toEqual([undefined]);
      const child = session("019fca39-f989-7510-8e62-50dadbcae012", root);
      const systemPrompt = "<!-- LOOM_PI_AGENT_ID:code-implementer-agent -->";
      // A run that an extension's own message starts has no prompt: it takes no grant and refuses none, so the prompt after it still can.
      const [answered] = await pi.emit("before_agent_start", {
        messageType: "custom", message: { role: "custom", customType: "other", content: `Task: ${spawn.task}`, display: true }, systemPrompt,
      }, child);
      expect(answered).toBeUndefined();
      await pi.emit("before_agent_start", { messageType: "user", prompt: `Task: ${spawn.task}`, systemPrompt }, child);
      const writes = (path: string) => pi.emit("tool_call", { toolName: "write", toolCallId: "w", input: { path, content: "x" } }, child);

      expect(await writes("src/one.test.ts")).toEqual([undefined]);
      expect(await writes("src/one.ts")).toEqual([{ block: true, reason: expect.stringContaining("proof:red-then-green-unproven:red-missing") }]);
      await pi.emit("session_shutdown", {}, child);
    });
  });
});
