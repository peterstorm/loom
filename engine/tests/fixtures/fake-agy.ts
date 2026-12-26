import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Write an executable stand-in for `agy` inside `dir`.
 *
 * Behavior is chosen with `FAKE_AGY_MODE` (success, judge-brief, structured, soft-denied,
 * print-timeout, sleep, empty, error, and the ones below), with `FAKE_AGY_RESPONSE` overriding the
 * success response text and `FAKE_AGY_ANSWER_CWD` making it a path in the worker's folder; `agy usage --json`
 * prints `FAKE_AGY_USAGE`, or a quota with plenty left, or never ends with `FAKE_AGY_USAGE_HANGS`; `FAKE_AGY_RECEIPT_MODE` chooses the simulated hook
 * receipt (`valid`, `missing`, `bad-json`, `bad-token`, `missing-start`,
 * `missing-stop`, `hook-error`, `denied-tool`, `disallowed-tool`).
 * `bad-model` and `bad-flag` refuse to start as 1.6.1 does, `broken` reports its `error` before the model began, `crash` ends after the model began,
 * `hang-after-result` and `exit-badly` go wrong after the answer, and `unrecorded-tool` streams a
 * call its receipt lacks.
 * `FAKE_AGY_LOG` receives `{ args, cwd, hasHooks, pluginNames, hasAgents,
 * hasRules, hasSkills, hasAgentsMd, hasGeminiMd, hasWorkerPlugin,
 * hasWorkerAgent, workerAgentHasFinish, hasWorkerHooks, hasWorkerHookScript, hasWorkerSearch,
 * receiptDir, hasReceiptDir, hasReceiptToken, receiptTokenInArgs }` so tests can pin the spawned command
 * and stripped/installed workspace entries without a model call.
 */
const FAKE_AGY_LOG_SCRIPT = `import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const receiptDir = process.env.LOOM_AGY_WORKER_RECEIPT_DIR ?? "";
const receiptToken = process.env.LOOM_AGY_WORKER_RECEIPT_TOKEN ?? "";
const args = process.argv.slice(2);
if (args[0] === "usage") {
  if (process.env.FAKE_AGY_USAGE_ASKED) writeFileSync(process.env.FAKE_AGY_USAGE_ASKED, "");
  if (process.env.FAKE_AGY_USAGE_HANGS) await new Promise(() => { setInterval(() => {}, 1000); });
  process.stdout.write(process.env.FAKE_AGY_USAGE ??
    '{"status":"SUCCESS","command":{"data":{"groups":[{"name":"Gemini Models","buckets":[{"window":"weekly","remaining_fraction":0.9}]}]}}}');
  process.exit(0);
}
if (process.env.FAKE_AGY_LOG) {
  const pluginNames = existsSync(".agents/plugins") ? readdirSync(".agents/plugins").sort() : [];
  writeFileSync(process.env.FAKE_AGY_LOG, JSON.stringify({
    args,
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
    workerAgentHasFinish: existsSync(".agents/plugins/loom-agy-worker/agents/loom-agy-readonly.md") &&
      readFileSync(".agents/plugins/loom-agy-worker/agents/loom-agy-readonly.md", "utf8").includes("  - finish"),
    hasWorkerHooks: existsSync(".agents/plugins/loom-agy-worker/hooks.json"),
    hasWorkerHookScript: existsSync(".agents/plugins/loom-agy-worker/scripts/worker-hook.mjs"),
    hasWorkerSearch: existsSync(".agents/plugins/loom-agy-worker/scripts/worker-search.mjs") &&
      readFileSync(".agents/plugins/loom-agy-worker/mcp_config.json", "utf8").includes("worker-search.mjs"),
    receiptDir: receiptDir.length > 0 ? receiptDir : null,
    hasReceiptDir: receiptDir.length > 0,
    hasReceiptToken: receiptToken.length > 0,
    receiptTokenInArgs: receiptToken.length > 0 && args.some((arg) => arg.includes(receiptToken)),
  }));
}
function writeReceipt(conversationId) {
  if (receiptDir.length === 0 || receiptToken.length === 0) return;
  const mode = process.env.FAKE_AGY_RECEIPT_MODE ?? "valid";
  if (mode === "missing") return;
  if (mode === "bad-json") {
    writeFileSync(join(receiptDir, "receipt.jsonl"), "not-json\\n");
    return;
  }
  const token = mode === "bad-token" ? "wrong-token" : receiptToken;
  const base = { version: 1, token, conversationId };
  const records = [];
  if (mode !== "missing-start") records.push({ ...base, event: "SessionStart" });
  records.push({ ...base, event: "PreToolUse", toolName: "read_file", policy: "allow", reason: null });
  records.push({ ...base, event: "PostToolUse", toolName: "read_file", error: null });
  if (args.includes("--json-schema")) {
    records.push({ ...base, event: "PreToolUse", toolName: "finish", policy: "allow", reason: null });
    records.push({ ...base, event: "PostToolUse", toolName: "finish", error: null });
  }
  if (mode === "denied-tool") {
    records.push({
      ...base,
      event: "PreToolUse",
      toolName: "write_file",
      policy: "deny",
      reason: "LOOM_AGY_WORKER_POLICY_DENY: write_file is not in the read-only worker tool allowlist",
    });
  }
  if (mode === "disallowed-tool") {
    records.push({ ...base, event: "PreToolUse", toolName: "write_file", policy: "allow", reason: null });
  }
  if (mode === "hook-error") {
    records.push({ ...base, event: "HookError", message: "simulated worker hook failure" });
  }
  if (mode !== "missing-stop") records.push({ ...base, event: "Stop" });
  writeFileSync(join(receiptDir, "receipt.jsonl"), records.map((record) => JSON.stringify(record)).join("\\n") + "\\n");
}
`;

const FAKE_AGY_MODES_SCRIPT = `const mode = process.env.FAKE_AGY_MODE ?? "success";
const emit = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
const ANSWERING = ["success", "hang-after-result", "exit-badly", "unrecorded-tool"];
if (ANSWERING.includes(mode)) {
  if (mode === "unrecorded-tool") for (const state of ["ACTIVE", "DONE"]) emit({ event: "step_update", step_update: { step_index: 7, step_type: "tool", state, tool_name: "run_command" } });
  emit({ event: "init", conversation_id: "conv-success", init: { model: "gemini-4-hydrogen-low" } });
  emit({ event: "step_update", step_update: {
    conversation_id: "conv-success", step_index: 1, step_type: "agent_response", state: "ACTIVE", text_delta: "working"
  } });
  emit({ event: "result", result: {
    conversation_id: "conv-success", status: "SUCCESS",
    response: process.env.FAKE_AGY_ANSWER_CWD ? process.cwd() + "/file.ts" : process.env.FAKE_AGY_RESPONSE ?? "AGY_TOOL_OK\\n", duration_seconds: 1.5,
    num_turns: 2, usage: { input_tokens: 10, output_tokens: 2, thinking_tokens: 1, cache_read_tokens: 3, total_tokens: 12 }
  } });
  writeReceipt("conv-success");
  if (mode === "exit-badly") process.exitCode = 1;
  if (mode === "hang-after-result") setInterval(() => {}, 1000);
} else if (mode === "judge-brief") {
  // A verifier that knows only what its prompt and its own worktree hold: it votes on the fingerprints it reads there.
  const prompt = args[args.indexOf("-p") + 1] ?? "";
  const brief = /^- section security-verification-brief: (.+)$/m.exec(prompt)?.[1];
  const readable = brief !== undefined && brief.startsWith(process.cwd() + "/");
  const candidates = readable ? JSON.parse(readFileSync(brief, "utf8")).candidates : [];
  const answer = {
    schemaVersion: 1, kind: "security-verification-result",
    verdicts: candidates.map(({ fingerprint }) => ({ fingerprint, vote: "critical", reason: "read from the delivered brief", missingFact: null })),
  };
  // As agy 1.6.1 did: a code fence around the answer, and the bare answer only where a schema asks for it.
  emit({ event: "result", result: {
    conversation_id: "conv-judge", status: "SUCCESS", response: "\`\`\`json\\n" + JSON.stringify(answer) + "\\n\`\`\`\\n",
    ...(args.includes("--json-schema") ? { structured_output: answer } : {}),
  } });
  writeReceipt("conv-judge");
} else if (mode === "structured") {
  emit({ event: "result", result: {
    // As agy 1.6.1 did: a first try the schema refused stays in the response, before the answer.
    conversation_id: "conv-structured", status: "SUCCESS", response: '{"verdit":"OK"}\\n{"verdict":"OK"}\\n', json_schema: "{}",
    structured_output: { verdict: "OK" }
  } });
  writeReceipt("conv-structured");
} else if (mode === "soft-denied") {
  process.stderr.write("jetski: no output produced — a tool required permission that headless mode cannot prompt for\\n");
  emit({ event: "result", result: {
    conversation_id: "conv-denied", status: "SUCCESS", response: "",
    denied_actions: [{ action: "command", display_name: "Bash" }]
  } });
  writeReceipt("conv-denied");
} else if (mode === "print-timeout") {
  emit({ event: "init", conversation_id: "conv-timeout", init: { model: "gemini-4-hydrogen-low" } });
  emit({ event: "result", result: {
    conversation_id: "conv-timeout", status: "ERROR", error: "timed out", finished_reason: "print_timeout"
  } });
  process.exitCode = 3;
} else if (mode === "error" || mode === "broken") {
  if (mode === "error") emit({ event: "step_update", step_update: { step_index: 1, step_type: "agent_response", state: "ACTIVE", text_delta: "working" } });
  emit({ event: "result", result: { conversation_id: "conv-error", status: "ERROR", error: "agent failed" } });
  process.exitCode = 1;
} else if (mode === "bad-model") {
  emit({ event: "result", result: { conversation_id: "", status: "ERROR", error: 'invalid model selection (--model "x"): no such model' } });
  process.exitCode = 1;
} else if (mode === "bad-flag") {
  process.stderr.write("flags provided but not defined: -x\\nUsage of agy:\\n  -p string\\n");
  process.exitCode = 2;
} else if (mode === "crash") {
  emit({ event: "step_update", step_update: { step_index: 1, step_type: "agent_response", state: "ACTIVE", text_delta: "working" } });
  process.stderr.write("panic: index out of range\\ngoroutine 1\\n");
  process.exitCode = 2;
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
