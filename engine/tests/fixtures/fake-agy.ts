import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Write an executable stand-in for `agy` inside `dir`.
 *
 * Behavior is chosen with `FAKE_AGY_MODE` (success, structured, soft-denied,
 * print-timeout, sleep, empty), with `FAKE_AGY_RESPONSE` overriding the
 * success response text; `FAKE_AGY_LOG` receives `{ args, cwd, hasHooks,
 * pluginNames, hasAgents, hasRules, hasSkills, hasAgentsMd, hasGeminiMd,
 * hasWorkerPlugin, hasWorkerAgent }` so tests can pin the spawned command and
 * stripped/installed workspace entries without a model call.
 */
const FAKE_AGY_LOG_SCRIPT = `import { existsSync, readdirSync, writeFileSync } from "node:fs";
if (process.env.FAKE_AGY_LOG) {
  const pluginNames = existsSync(".agents/plugins") ? readdirSync(".agents/plugins").sort() : [];
  writeFileSync(process.env.FAKE_AGY_LOG, JSON.stringify({
    args: process.argv.slice(2),
    cwd: process.cwd(),
    hasHooks: existsSync(".agents/hooks.json"),
    pluginNames,
    hasAgents: existsSync(".agents/agents"),
    hasRules: existsSync(".agents/rules"),
    hasSkills: existsSync(".agents/skills"),
    hasAgentsMd: existsSync("AGENTS.md"),
    hasGeminiMd: existsSync("GEMINI.md"),
    hasWorkerPlugin: existsSync(".agents/plugins/loom-agy-worker/plugin.json"),
    hasWorkerAgent: existsSync(".agents/plugins/loom-agy-worker/agents/loom-agy-readonly.md"),
  }));
}
`;

const FAKE_AGY_MODES_SCRIPT = `const mode = process.env.FAKE_AGY_MODE ?? "success";
const emit = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
if (mode === "success") {
  emit({ event: "init", conversation_id: "conv-success", init: { model: "gemini-4-hydrogen-low" } });
  emit({ event: "step_update", step_update: {
    conversation_id: "conv-success", step_index: 1, step_type: "agent_response", state: "ACTIVE", text_delta: "working"
  } });
  emit({ event: "result", result: {
    conversation_id: "conv-success", status: "SUCCESS",
    response: process.env.FAKE_AGY_RESPONSE ?? "AGY_TOOL_OK\\n", duration_seconds: 1.5,
    num_turns: 2, usage: { input_tokens: 10, output_tokens: 2, thinking_tokens: 1, cache_read_tokens: 3, total_tokens: 12 }
  } });
} else if (mode === "structured") {
  emit({ event: "result", result: {
    conversation_id: "conv-structured", status: "SUCCESS", response: "", json_schema: "{}",
    structured_output: { verdict: "OK" }
  } });
} else if (mode === "soft-denied") {
  process.stderr.write("jetski: no output produced — a tool required permission that headless mode cannot prompt for\\n");
  emit({ event: "result", result: {
    conversation_id: "conv-denied", status: "SUCCESS", response: "",
    denied_actions: [{ action: "command", display_name: "Bash" }]
  } });
} else if (mode === "print-timeout") {
  emit({ event: "init", conversation_id: "conv-timeout", init: { model: "gemini-4-hydrogen-low" } });
  emit({ event: "result", result: {
    conversation_id: "conv-timeout", status: "ERROR", error: "timed out", finished_reason: "print_timeout"
  } });
  process.exitCode = 3;
} else if (mode === "sleep") {
  emit({ event: "init", conversation_id: "conv-sleep", init: { model: "gemini-4-hydrogen-low" } });
  setInterval(() => {}, 1000);
} else if (mode === "empty") {
  // Exit 0 without producing a result event.
}
`;

export function writeFakeAgy(dir: string): string {
  const path = join(dir, "fake-agy.mjs");
  const script = `#!${process.execPath}\n${FAKE_AGY_LOG_SCRIPT}${FAKE_AGY_MODES_SCRIPT}`;
  writeFileSync(path, script, { mode: 0o755 });
  chmodSync(path, 0o755);
  return path;
}
