import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const RECORDED = fileURLToPath(new URL("./cli-streams/claude-structured.jsonl", import.meta.url));

/**
 * Write an executable stand-in for `claude` inside `dir`. `FAKE_CLAUDE_MODE`
 * chooses the run: `recorded` (a real run's lines), `judge-brief` (votes on what
 * it reads in the brief), `text`, `hang-after-result` and `exit-badly` (`text`, then wrong), `bad-model`, `crash-midway`, `no-login`, `week-spent`, `week-spent-quiet` (the same, then `quiet`), `crash`, `mute` (never answers),
 * `quiet` (answers once, then nothing). `FAKE_CLAUDE_LOG` receives
 * `{ args, cwd, env, input, systemPrompt }`, with `env` only the variable names. Like the real one it
 * refuses a schema that names its dialect.
 */
const SCRIPT = `import { readFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
const option = (name) => args[args.indexOf(name) + 1];
const input = readFileSync(0, "utf8");
if (process.env.FAKE_CLAUDE_LOG) writeFileSync(process.env.FAKE_CLAUDE_LOG, JSON.stringify({
  args, cwd: process.cwd(), env: Object.keys(process.env), input, systemPrompt: readFileSync(option("--append-system-prompt-file"), "utf8"),
}));
if (args.includes("--json-schema") && "$schema" in JSON.parse(option("--json-schema"))) {
  process.stderr.write("Error: --json-schema is not a valid JSON Schema: no schema with key or ref\\n");
  process.exit(1);
}
const emit = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
const result = (fields) => emit({ type: "result", subtype: "success", is_error: false, num_turns: 1, usage: { input_tokens: 5, output_tokens: 2 }, ...fields });
const mode = process.env.FAKE_CLAUDE_MODE ?? "text";
emit({ type: "system", subtype: "init", model: option("--model"), tools: [] });
if (mode === "recorded") process.stdout.write(readFileSync(${JSON.stringify(RECORDED)}, "utf8"));
else if (mode === "text" || mode === "hang-after-result" || mode === "exit-badly") {
  result({ result: "CLAUDE_OK\\n" });
  if (mode === "exit-badly") process.exitCode = 1;
  if (mode === "hang-after-result") setInterval(() => {}, 1000);
}
else if (mode === "bad-model") {
  emit({ type: "assistant", error: "model_not_found", message: { model: "<synthetic>", content: [{ type: "text", text: "no such model" }] } });
  result({ is_error: true, api_error_status: 404, api_error_type: "not_found_error", result: "There's an issue with the selected model" });
  process.exitCode = 1;
}
else if (mode === "judge-brief") {
  const brief = /^- section security-verification-brief: (.+)$/m.exec(input)?.[1];
  const readable = args.flatMap((arg, at) => arg === "--add-dir" ? [args[at + 1]] : []);
  const candidates = readable.some((folder) => brief?.startsWith(folder + "/")) ? JSON.parse(readFileSync(brief, "utf8")).candidates : [];
  const answer = { schemaVersion: 1, kind: "security-verification-result",
    verdicts: candidates.map(({ fingerprint }) => ({ fingerprint, vote: "critical", reason: "read from the delivered brief", missingFact: null })) };
  result({ result: "prose beside it", structured_output: answer });
} else if (mode === "no-login") {
  result({ is_error: true, api_error_status: null, api_error: "no_credential", result: "Not logged in · Please run /login" });
  process.exitCode = 1;
} else if (mode === "week-spent" || mode === "week-spent-quiet") {
  emit({ type: "rate_limit_event", rate_limit_info: { status: "allowed", unifiedWindows: { seven_day: { utilization: 0.93, resetsAt: Date.now() / 1000 + 86400 } } } });
  if (mode === "week-spent") result({ result: "CLAUDE_OK" });
  else { emit({ type: "assistant", message: { content: [] } }); setInterval(() => {}, 1000); }
} else if (mode === "crash" || mode === "crash-midway") {
  if (mode === "crash-midway") emit({ type: "assistant", message: { content: [] } });
  process.stderr.write("first\\nsegfault\\n");
  process.exitCode = 7;
} else {
  if (mode === "quiet") emit({ type: "assistant", message: { content: [] } });
  setInterval(() => {}, 1000);
}
`;

export function writeFakeClaude(dir: string): string {
  const path = join(dir, "fake-claude.mjs");
  writeFileSync(path, `#!${process.execPath}\n${SCRIPT}`);
  chmodSync(path, 0o755);
  return path;
}
