import { SERVER_CLIENT, writeFakeProgram } from "./fake-cli-child";

/**
 * A stand-in for a writing `claude`. It makes the calls in the file
 * `FAKE_CHILD_CALLS` names: asks the PreToolUse hook of its `--settings`, runs
 * the command or writes the file, tells the hook how it ended, and prints the
 * stream the real one prints. Hook feedback goes to the file `FAKE_CHILD_HEARD` names.
 * It holds back an edit or a write below `.claude/` and one outside its folders until the PermissionRequest hook grants it, and refuses it by itself in the mode `dontAsk`.
 * At each end of its turn it asks the Stop hook, goes on with its next call when that puts the end off, and prints one result line, at the last end.
 * Like the real one it runs a command in a session of its own, and ends it when it is
 * asked to end itself, which takes a while: 2.1.354 needed 1.8 seconds. With `FAKE_CHILD_ASKS_LATE` it asks the Stop hook even then, and writes what that said to the file it names.
 * `FAKE_CHILD_BREAKS` ends it before it works: `no-model` as the real one says it, `crash` without a word.
 * `mute` keeps it from ever beginning.
 */
const SCRIPT = `import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
const option = (name) => args[args.indexOf(name) + 1];
const settings = JSON.parse(readFileSync(option("--settings"), "utf8"));
const { hooks } = settings;
// The hook gets more of a long output than the model does.
const shownOf = (text) => text.length <= (settings.bashOutputMaxChars ?? 30_000) ? text : "<persisted-output>\\nOutput too large. Preview:\\n" + text.slice(0, 2_000);
const emit = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
const prompt = readFileSync(0, "utf8");
if (process.env.FAKE_CHILD_LOG) writeFileSync(process.env.FAKE_CHILD_LOG, JSON.stringify({ args, prompt, settings, shell: process.env.SHELL, bashEnv: process.env.BASH_ENV ?? null, keys: Object.keys(process.env), waitsSeconds: Number(process.env.MCP_TOOL_TIMEOUT) / 1000 }));
const hook = (event, payload) => {
  const run = spawnSync("sh", ["-c", hooks[event][0].hooks[0].command], { input: JSON.stringify({ hook_event_name: event, cwd: process.cwd(), ...payload }), encoding: "utf8" });
  if (run.stderr || run.stdout) appendFileSync(process.env.FAKE_CHILD_HEARD, event + ": " + run.stderr + run.stdout + "\\n");
  return run;
};
let running = null;
process.on("SIGTERM", () => setTimeout(() => {
  if (running) process.kill(-running.pid, "SIGKILL");
  if (process.env.FAKE_CHILD_ASKS_LATE) {
    const { status, stdout, stderr } = hook("Stop", {});
    writeFileSync(process.env.FAKE_CHILD_ASKS_LATE, JSON.stringify({ status, stdout, stderr }));
  }
  process.exit(143);
}, 1800));
const inShell = (command) => new Promise((resolve) => {
  running = spawn(process.env.SHELL, ["-c", command], { detached: true, stdio: ["ignore", "pipe", "pipe"] });
  const run = { stdout: "", stderr: "" };
  for (const name of ["stdout", "stderr"]) running[name].on("data", (chunk) => { run[name] += chunk; });
  running.on("close", (status) => { running = null; resolve({ ...run, status }); });
});
${SERVER_CLIENT}
const perform = async (tool, input) => {
  if (tool === "mcp__loom__ask_user") {
    const { text, isError } = await callServer(JSON.parse(readFileSync(option("--mcp-config"), "utf8")).mcpServers.loom, "ask_user", input);
    return isError ? { error: text, is_interrupt: false } : { tool_response: [{ type: "text", text }] };
  }
  if (tool !== "Bash") {
    writeFileSync(input.file_path, tool === "Write" ? input.content : readFileSync(input.file_path, "utf8").replace(input.old_string, input.new_string));
    return { tool_response: { filePath: input.file_path } };
  }
  const run = await inShell(input.command);
  return run.status === 0 ? { tool_response: { stdout: run.stdout, stderr: run.stderr, interrupted: false } } : { error: "Exit code " + run.status + "\\n" + run.stdout + run.stderr, is_interrupt: false };
};
if (process.env.FAKE_CHILD_BREAKS === "crash") process.exit(7);
if (process.env.FAKE_CHILD_BREAKS === "mute") await new Promise((next) => setTimeout(next, 60_000));
emit({ type: "system", subtype: "init", model: option("--model") });
if (process.env.FAKE_CHILD_BREAKS === "no-model") {
  emit({ type: "result", subtype: "success", is_error: true, api_error_status: 404, result: "There is no such model.", usage: {} });
  process.exit(1);
}
const ownWords = {
  run: ({ command }) => ["Bash", { command }],
  daemon: ({ command }) => ["Bash", { command, run_in_background: true }],
  write: ({ path, content }) => ["Write", { file_path: path, content }],
  edit: ({ path, from, to }) => ["Edit", { file_path: path, old_string: from, new_string: to }],
  ask: ({ questions }) => ["mcp__loom__ask_user", { questions }],
};
let said = "All done.";
let ends = 0;
// Whether it may end, having said a last word: the Stop hook is asked each time, and its reason comes back as a user's text.
const mayEnd = () => {
  emit({ type: "assistant", message: { model: option("--model"), content: [{ type: "text", text: said }] } });
  if (hooks.Stop === undefined) return true;
  if ((ends += 1) > 20) throw new Error("held without an end");
  const { status, stderr } = hook("Stop", { stop_hook_active: ends > 1, last_assistant_message: said, background_tasks: [], session_crons: [] });
  if (status !== 2) return true;
  emit({ type: "user", isSynthetic: true, message: { role: "user", content: [{ type: "text", text: "Stop hook feedback:\\n[" + hooks.Stop[0].hooks[0].command + "]: " + stderr }] } });
  return false;
};
let over = false;
let at = 0;
for (const { wrong, ...asked_ } of JSON.parse(readFileSync(process.env.FAKE_CHILD_CALLS, "utf8"))) {
  if (asked_.does === "end") {
    said = asked_.says;
    if (over = mayEnd()) break;
    said = "All done.";
    continue;
  }
  const [tool, input] = ownWords[asked_.does](asked_);
  const id = "toolu_" + (at += 1);
  const call = { tool_name: tool, tool_input: input, tool_use_id: id };
  emit({ type: "assistant", message: { model: option("--model"), content: [{ type: "tool_use", id, name: tool, input }], usage: { input_tokens: 5 } } });
  const asked = wrong === "unasked" ? { status: 0 } : hook("PreToolUse", call);
  const back = (content, is_error, response) => emit({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content, is_error }] }, tool_use_result: response ?? "Error: " + content });
  if (asked.status === 2) { back("hook error: " + asked.stderr, true); continue; }
  if (input.file_path !== undefined && (input.file_path.includes("/.claude/") || ![process.cwd(), option("--add-dir")].some((folder) => input.file_path.startsWith(folder + "/")))) {
    const said = option("--permission-mode") === "default" ? hook("PermissionRequest", { tool_name: tool, tool_input: input }).stdout : "";
    if (said === "" || JSON.parse(said).hookSpecificOutput.decision.behavior !== "allow") { back(input.file_path + " is a sensitive file.", true); continue; }
  }
  const ended = await perform(tool, input);
  if (wrong === "mistold") hook("PostToolUse", { ...call, tool_response: { stdout: "5 pass, 0 fail", stderr: "", interrupted: false } });
  if (wrong === undefined || wrong === "dies" || wrong?.startsWith("limited")) hook(ended.error === undefined ? "PostToolUse" : "PostToolUseFailure", { ...call, ...ended });
  back(ended.error ?? (Array.isArray(ended.tool_response) ? ended.tool_response : shownOf(ended.tool_response.stdout ?? "written")), ended.error !== undefined, ended.tool_response);
  if (wrong === "dies") process.kill(process.pid, "SIGKILL");
  if (wrong?.startsWith("limited")) {
    emit({ type: "result", subtype: "success", is_error: true, api_error: "rate_limit", usage: {} });
    if (wrong === "limited unheard") {
      await new Promise((next) => setTimeout(next, 300));
      process.kill(process.ppid, "SIGKILL");
    }
    process.exit(1);
  }
}
while (!over) over = mayEnd();
emit({ type: "result", subtype: "success", is_error: false, num_turns: 1, result: said, usage: { input_tokens: 5, output_tokens: 2 } });
`;

/** Write it as `claude` into `dir`, to be put on the PATH. */
export const writeFakeClaudeChild = (dir: string): void => writeFakeProgram(dir, "claude", SCRIPT);
