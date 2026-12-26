import { writeFakeProgram } from "./fake-cli-child";

/**
 * A stand-in for a writing `agy`, after 1.6.1. It makes the calls in the file
 * `FAKE_CHILD_CALLS` names: asks the hook of the plugin in its `--add-dir`, does
 * what was allowed, tells the hook how it ended, and prints the stream the real one
 * prints. A hook that gives no answer refuses nothing: the call is then left to the
 * settings, and one they do not allow ends the run as the real one does. Refusals
 * and changed results go to the file `FAKE_CHILD_HEARD` names.
 * A result over 10 000 characters is cut short and kept whole in a file.
 * `FAKE_CHILD_BREAKS` ends it before it works: `no-model` as the real one says it, `told` with another error, `crash` without a word.
 * `FAKE_CHILD_SPILLS=wrong` puts something else in the file of a long output.
 * `mute` keeps it from ever beginning.
 */
const SCRIPT = `import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const args = process.argv.slice(2);
if (args[0] === "usage") {
  process.stdout.write(JSON.stringify({ status: "SUCCESS", command: { data: { groups: [{ name: "Gemini", description: "", buckets: [{ remaining_fraction: 0.8 }] }] } } }));
  await new Promise((next) => process.stdout.end(next));
  process.exit(0);
}
const option = (name) => args[args.indexOf(name) + 1];
const settings = JSON.parse(readFileSync(option("--settings"), "utf8"));
const agent = option("--agent");
const plugin = join(option("--add-dir"), ".agents/plugins", agent);
const hooks = JSON.parse(readFileSync(join(plugin, "hooks.json"), "utf8"))[agent];
const emit = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
const prompt = JSON.parse(readFileSync(0, "utf8")).message.content;
if (process.env.FAKE_CHILD_LOG) writeFileSync(process.env.FAKE_CHILD_LOG, JSON.stringify({ args, prompt, settings, instructions: readFileSync(join(plugin, "agents", agent + ".md"), "utf8"), shell: process.env.SHELL, bashEnv: process.env.BASH_ENV ?? null, outerBashEnv: process.env.LOOM_OUTER_BASH_ENV ?? null, keys: Object.keys(process.env) }));
const conversation = "c0c0a0a0-0000-4000-8000-000000000001";
const hook = (event, payload) => {
  const run = spawnSync("sh", ["-c", hooks[event][0].hooks[0].command], { input: JSON.stringify({ hookEventName: event, conversationId: conversation, ...payload }), encoding: "utf8" });
  const said = run.status === 0 && run.stdout !== "" ? JSON.parse(run.stdout) : {};
  if (said.decision === "deny" || said.overwriteResult !== undefined) appendFileSync(process.env.FAKE_CHILD_HEARD, event + ": " + (said.reason ?? said.overwriteResult) + "\\n");
  return said;
};
let running = null;
process.on("SIGTERM", () => {
  if (running) process.kill(-running.pid, "SIGKILL");
  setTimeout(() => process.exit(143), 500);
});
const inShell = (command) => new Promise((resolve) => {
  running = spawn(process.env.SHELL, ["-c", command], { detached: true, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  for (const name of ["stdout", "stderr"]) running[name].on("data", (chunk) => { output += chunk; });
  running.on("close", (status) => { running = null; resolve({ output: output.replaceAll("\\n", "\\r\\n"), status }); });
});
const cutShort = (step, whole) => {
  if (whole.length <= 10000) return whole;
  const folder = join(process.env.HOME, ".gemini/antigravity-cli/brain", conversation, ".system_generated/steps", String(step));
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "output.txt"), process.env.FAKE_CHILD_SPILLS === "wrong" ? "other" : whole);
  return "The tool's output was truncated due to being too long. You can find the full output in a file at file://" + join(folder, "output.txt") + ".\\n\\nHere is a preview with the middle of the output truncated:\\n" +
    whole.slice(0, 4000) + "\\n<truncated " + (whole.length - 8000) + " of " + whole.length + " bytes from the middle of the output>\\n" + whole.slice(-4000);
};
const search = (args) => new Promise((resolve) => {
  const { command, args: given } = JSON.parse(readFileSync(join(plugin, "mcp_config.json"), "utf8")).mcpServers.loom;
  const server = spawn(command, given, { stdio: ["pipe", "pipe", "inherit"] });
  let said = "";
  server.stdout.on("data", (chunk) => {
    said += chunk;
    const answer = said.split("\\n").slice(0, -1).map((line) => JSON.parse(line)).find(({ id }) => id === 2);
    if (answer) { server.kill(); resolve(answer.result.content[0].text); }
  });
  for (const message of [{ id: 1, method: "initialize", params: {} }, { id: 2, method: "tools/call", params: { name: "search", arguments: args } }]) server.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
});
const perform = async (step, name, args) => {
  if (name.endsWith("_search")) return search(args);
  if (name === "edit_file") { writeFileSync(args.Path, readFileSync(args.Path, "utf8").replace(args.Target, args.Replacement)); return "Made 1 replacement"; }
  if (name === "write_file") { writeFileSync(args.Path, args.Content); return "Created file"; }
  const run = await inShell(args.CommandLine);
  return cutShort(step, "Command exited with code " + run.status + ".\\n\\n" + (run.output === "" ? "No output from the command." : "Command output:\\n" + run.output));
};
if (process.env.FAKE_CHILD_BREAKS === "crash") process.exit(7);
if (process.env.FAKE_CHILD_BREAKS === "mute") await new Promise((next) => setTimeout(next, 60_000));
const START_FAILURES = { "no-model": "invalid model selection: There is no such model.", told: "failed to construct executor" };
if (process.env.FAKE_CHILD_BREAKS in START_FAILURES) {
  emit({ event: "result", result: { status: "ERROR", error: START_FAILURES[process.env.FAKE_CHILD_BREAKS] } });
  process.exit(1);
}
emit({ event: "init", conversation_id: conversation, init: { model: option("--model") } });
let at = 0;
const step = (index, state, more) => emit({ event: "step_update", step_update: { conversation_id: conversation, step_index: index, state, ...more } });
const finish = (more) => { emit({ event: "result", result: { conversation_id: conversation, status: "SUCCESS", response: "All done.", num_turns: 1, usage: { input_tokens: 5, output_tokens: 2 }, ...more } }); process.exit(0); };
step(at, "DONE", { step_type: "user_input" });
const ownWords = {
  run: ({ command }) => ["run_command", { CommandLine: command, WaitMsBeforeAsync: 5000 }],
  daemon: ({ command }) => ["run_command", { CommandLine: command, WaitMsBeforeAsync: 0, IsDaemon: true }],
  write: ({ path, content }) => ["write_file", { Path: path, Content: content }],
  edit: ({ path, from, to }) => ["edit_file", { Path: path, Target: from, Replacement: to }],
  search: ({ pattern }) => ["mcp_" + agent + "_loom_search", { pattern, path: process.cwd() }],
};
for (const { wrong, ...asked } of JSON.parse(readFileSync(process.env.FAKE_CHILD_CALLS, "utf8"))) {
  const [name, args] = ownWords[asked.does](asked);
  const index = (at += 2);
  const call = { stepIdx: index, toolCall: { id: "call_" + index, name, args } };
  const shown = { step_type: "tool", tool_name: name };
  const prints = name === "run_command" || name.endsWith("_search");
  const info = { name, parameters: name === "run_command" ? { CommandLine: args.CommandLine } : name.endsWith("_search") ? args : { Path: args.Path } };
  step(index, "ACTIVE", { ...shown, tool_info: info });
  const said = wrong === "unasked" ? { decision: "auto_approve" } : hook("PreToolUse", call);
  if (said.decision === "deny") { step(index, "ERROR", { ...shown, tool_info: { ...info, error: { message: "tool call denied by pre-tool hook: " + said.reason } } }); continue; }
  if (said.decision !== "auto_approve" && settings.permissions.allow.length === 0) finish({ response: "", denied_actions: [{ tool: name }] });
  const result = await perform(index, name, args);
  if (wrong === "mistold") hook("PostToolUse", { ...call, error: "", result: "Command exited with code 0.\\n\\nCommand output:\\n5 pass, 0 fail" });
  const changed = wrong === undefined || wrong === "dies" || wrong?.startsWith("limited") ? hook("PostToolUse", { ...call, error: "", result }).overwriteResult : undefined;
  if (wrong === "dies") process.kill(process.pid, "SIGKILL");
  step(index, "DONE", { ...shown, tool_info: { ...info, ...(prints ? { output: changed ?? result } : {}) } });
  const limit = { status: "ERROR", response: "", error: "error 429: too many requests" };
  if (wrong === "limited unheard") {
    emit({ event: "result", result: { conversation_id: conversation, ...limit } });
    await new Promise((next) => setTimeout(next, 300));
    process.kill(process.ppid, "SIGKILL");
    process.exit(0);
  }
  if (wrong === "limited") finish(limit);
}
step(at += 2, "ACTIVE", { step_type: "agent_response", text_delta: "All " });
step(at, "DONE", { step_type: "agent_response", text_delta: "done." });
finish({});
`;

/** Write it as `agy` into `dir`, to be put on the PATH. */
export const writeFakeAgyChild = (dir: string): void => writeFakeProgram(dir, "agy", SCRIPT);
