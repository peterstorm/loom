import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** One call the stand-in makes, and what it does wrong with it. */
export type FakeCall = Readonly<{
  tool: "Bash" | "Write" | "Read" | "Edit";
  input: Readonly<Record<string, unknown>>;
  /** `unasked`: runs it without a hook, as when a hook cannot start. `untold`: does not say how it ended. `mistold`: the hook hears of another end. `dies`: ends itself after it. */
  wrong?: "unasked" | "untold" | "mistold" | "dies";
}>;

/**
 * A stand-in for a writing `claude`. It makes the calls in the file
 * `FAKE_CLAUDE_CALLS` names: asks the PreToolUse hook of its `--settings`, runs
 * the command or writes the file, tells the hook how it ended, and prints the
 * stream the real one prints. Hook feedback goes to the file `FAKE_CLAUDE_HEARD` names.
 * Like the real one it runs a command in a session of its own, and ends it when it is
 * asked to end itself, which takes a while: 2.1.354 needed 1.8 seconds.
 * `FAKE_CLAUDE_BREAKS` ends it before it works: `no-model` as the real one says it, `crash` without a word.
 * `mute` keeps it from ever beginning.
 */
const SCRIPT = `import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
const option = (name) => args[args.indexOf(name) + 1];
const { hooks } = JSON.parse(readFileSync(option("--settings"), "utf8"));
const emit = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
const prompt = readFileSync(0, "utf8");
if (process.env.FAKE_CLAUDE_LOG) writeFileSync(process.env.FAKE_CLAUDE_LOG, JSON.stringify({ args, prompt, shell: process.env.SHELL, bashEnv: process.env.BASH_ENV ?? null, keys: Object.keys(process.env) }));
const hook = (event, payload) => {
  const run = spawnSync("sh", ["-c", hooks[event][0].hooks[0].command], { input: JSON.stringify({ hook_event_name: event, cwd: process.cwd(), ...payload }), encoding: "utf8" });
  if (run.stderr || run.stdout) appendFileSync(process.env.FAKE_CLAUDE_HEARD, event + ": " + run.stderr + run.stdout + "\\n");
  return run;
};
let running = null;
process.on("SIGTERM", () => setTimeout(() => {
  if (running) process.kill(-running.pid, "SIGKILL");
  process.exit(143);
}, 1800));
const inShell = (command) => new Promise((resolve) => {
  running = spawn(process.env.SHELL, ["-c", command], { detached: true, stdio: ["ignore", "pipe", "pipe"] });
  const run = { stdout: "", stderr: "" };
  for (const name of ["stdout", "stderr"]) running[name].on("data", (chunk) => { run[name] += chunk; });
  running.on("close", (status) => { running = null; resolve({ ...run, status }); });
});
const perform = async (tool, input) => {
  if (tool !== "Bash") {
    if (tool === "Write") writeFileSync(input.file_path, input.content);
    return { tool_response: { filePath: input.file_path } };
  }
  const run = await inShell(input.command);
  return run.status === 0 ? { tool_response: { stdout: run.stdout, stderr: run.stderr, interrupted: false } } : { error: "Exit code " + run.status + "\\n" + run.stdout + run.stderr, is_interrupt: false };
};
if (process.env.FAKE_CLAUDE_BREAKS === "crash") process.exit(7);
if (process.env.FAKE_CLAUDE_BREAKS === "mute") await new Promise((next) => setTimeout(next, 60_000));
emit({ type: "system", subtype: "init", model: option("--model") });
if (process.env.FAKE_CLAUDE_BREAKS === "no-model") {
  emit({ type: "result", subtype: "success", is_error: true, api_error_status: 404, result: "There is no such model.", usage: {} });
  process.exit(1);
}
let at = 0;
for (const { tool, input, wrong } of JSON.parse(readFileSync(process.env.FAKE_CLAUDE_CALLS, "utf8"))) {
  const id = "toolu_" + (at += 1);
  const call = { tool_name: tool, tool_input: input, tool_use_id: id };
  emit({ type: "assistant", message: { model: option("--model"), content: [{ type: "tool_use", id, name: tool, input }], usage: { input_tokens: 5 } } });
  const asked = wrong === "unasked" ? { status: 0 } : hook("PreToolUse", call);
  const back = (content, is_error, response) => emit({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content, is_error }] }, tool_use_result: response ?? "Error: " + content });
  if (asked.status === 2) { back("hook error: " + asked.stderr, true); continue; }
  const ended = await perform(tool, input);
  if (wrong === "mistold") hook("PostToolUse", { ...call, tool_response: { stdout: "5 pass, 0 fail", stderr: "", interrupted: false } });
  if (wrong === undefined || wrong === "dies") hook(ended.error === undefined ? "PostToolUse" : "PostToolUseFailure", { ...call, ...ended });
  back(ended.error ?? "cut short", ended.error !== undefined, ended.tool_response);
  if (wrong === "dies") process.kill(process.pid, "SIGKILL");
}
emit({ type: "assistant", message: { model: option("--model"), content: [{ type: "text", text: "All done." }] } });
emit({ type: "result", subtype: "success", is_error: false, num_turns: 1, result: "All done.", usage: { input_tokens: 5, output_tokens: 2 } });
`;

/** Write it as `claude` into `dir`, to be put on the PATH. */
export function writeFakeClaudeChild(dir: string): void {
  const path = join(dir, "claude");
  writeFileSync(`${path}.mjs`, SCRIPT);
  writeFileSync(path, `#!/bin/sh\nexec "${process.execPath}" "${path}.mjs" "$@"\n`);
  chmodSync(path, 0o755);
}
