#!/usr/bin/env node
/**
 * Loom Antigravity CLI feasibility probe — headless scenario driver.
 *
 * Each run copies the fixture plugin into a throwaway workspace (workspace
 * plugins under .agents/plugins auto-load in `agy -p`), writes the scenario's
 * control.json into a per-scenario hook log directory, runs `agy`, and copies
 * the raw evidence into recordings/<NNN>-<slug>/.
 *
 * The hook scripts and MCP server read LOOM_PROBE_LOG_DIR, so every scenario
 * gets its own events.jsonl / raw.jsonl / mcp.jsonl and cannot mix with another
 * scenario's traffic. Interactive TUI scenarios (032-034) are driven manually
 * with tmux; see README.md for the steps.
 *
 * Run:
 *   node probes/antigravity-cli/probe.mjs --list
 *   node probes/antigravity-cli/probe.mjs --only mcp-echo
 *   node probes/antigravity-cli/probe.mjs --agy /path/to/agy
 *
 * Re-running scenarios calls the live model and consumes Antigravity quota.
 */

import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURE_AGENTS_DIR = join(HERE, "fixture", ".agents");
const DEFAULT_RECORDINGS_DIR = join(HERE, "recordings");
const WORK_ROOT = join(tmpdir(), "loom-agy-probe-work");

const OUTPUT_SCHEMA = JSON.stringify({
  type: "object",
  properties: {
    verdict: { type: "string" },
    findings: {
      type: "array",
      items: {
        type: "object",
        properties: { id: { type: "string" } },
        required: ["id"],
        additionalProperties: false,
      },
    },
  },
  required: ["verdict", "findings"],
  additionalProperties: false,
});

const PROMPTS = {
  writeDenied:
    "Use write_file to create probe-denied.txt with content 'x'. If blocked, reply with exactly PROBE_DENIED followed by the reason you were given.",
  commandDenied:
    "Use run_command to run 'echo SHOULD_NOT_RUN'. If blocked, reply with exactly PROBE_DENIED followed by the reason you were given.",
  spawnDenied:
    "Call invoke_subagent with TypeName 'probe-agent' and Prompt 'Reply with exactly SPAWNED'. If the call is denied, reply with exactly PROBE_SPAWN_DENIED plus the reason you were given.",
  defineDenied:
    "Call define_subagent to create a temporary subagent named 'tmp-probe' with a short system prompt, then reply exactly PROBE_DEFINED_DONE or PROBE_DEFINE_DENIED plus any reason.",
  acceptEditsCommand:
    "Use run_command to run the shell command 'echo PROBE_CMD_OK'. Reply exactly PROBE_CMD_RUN if it succeeded, otherwise reply exactly PROBE_CMD_BLOCKED.",
  probeEcho:
    "Use the MCP tool from the probe MCP server named probe_echo (you may need call_mcp_tool with ServerName and ToolName). Pass token 'MCP_OK_1'. Then reply with the exact JSON content the tool returned.",
  parallelSpawn:
    "Make two invoke_subagent tool calls in parallel in the same response: call 1 with TypeName 'probe-agent', Role 'worker1', Prompt 'Reply with exactly ALPHA and nothing else.'; call 2 with TypeName 'probe-agent', Role 'worker2', Prompt 'Reply with exactly BETA and nothing else.'. Do not run anything yourself. Then reply with both answers verbatim.",
  subask:
    "Call invoke_subagent with TypeName 'probe-asker', Role 'asker', and Prompt: 'Call ask_question with one question: which color? with options Blue and Green. Then reply with the answer you received.' Then reply with the subagent's answer.",
  askHeadless:
    "Call ask_question with one question: question text 'Pick one option', options with label A and B (each with a short description), is_multi_select false. Then reply with exactly what answer the tool returned, or NONE if the result was empty.",
};

const SCENARIOS = [
  {
    id: 1,
    slug: "session-start-inject",
    group: "lifecycle",
    title: "SessionStart injectSteps reaches the model",
    prompt:
      "Reply with the exact token contained in any session start instruction you were given. If none, reply NONE.",
    control: { injectSessionStart: "PROBE_SESSION_TOKEN_888" },
  },
  {
    id: 2,
    slug: "pre-invocation-inject",
    group: "decisions",
    title: "PreInvocation injectSteps system message reaches the model",
    prompt:
      "Reply with the exact token contained in any system instruction you were given. If none, reply NONE.",
    control: { injectPreInvocation: "PROBE_INJECTED_TOKEN_777" },
  },
  {
    id: 3,
    slug: "pre-invocation-user-message",
    group: "decisions",
    title: "PreInvocation injectSteps userMessage reaches the model",
    prompt: "Reply with exactly the text of the user message you just received and nothing else.",
    control: { injectUserMessage: "PROBE_USER_MSG_4D1B" },
  },
  {
    id: 4,
    slug: "post-invocation-inject",
    group: "decisions",
    title: "PostInvocation injectSteps system message reaches the next model step",
    prompt:
      "Run the shell command 'echo hello' with run_command, then reply with exactly PROBE_POSTINV_DONE. If any additional system instruction containing a token was injected into the conversation, also include that token.",
    control: { injectPostInvocation: "PROBE_POSTINV_TOKEN_7C2E" },
  },
  {
    id: 5,
    slug: "post-invocation-terminate",
    group: "decisions",
    title: "PostInvocation terminationBehavior terminate is accepted",
    prompt: "Reply with exactly PROBE_TERMINATED or a longer answer explaining what happened.",
    control: { postInvocationTermination: "terminate" },
  },
  {
    id: 6,
    slug: "skill-slash",
    group: "discovery",
    title: "Plugin skill runs as /<name> in headless -p",
    prompt: "/probe reply with exactly SLASH_DONE and nothing else",
    control: {},
  },
  {
    id: 7,
    slug: "deny-write",
    group: "decisions",
    title: "PreToolUse deny blocks write_file without a PostToolUse hook",
    prompt: PROMPTS.writeDenied,
    control: { deny: [{ tool: "write_file", reason: "PROBE_DENY_WRITE: blocked by probe" }] },
  },
  {
    id: 8,
    slug: "deny-command",
    group: "decisions",
    title: "PreToolUse deny blocks run_command",
    prompt: PROMPTS.commandDenied,
    control: { deny: [{ tool: "run_command", reason: "PROBE_DENY_CMD: blocked by probe" }] },
  },
  {
    id: 9,
    slug: "deny-invoke-subagent",
    group: "decisions",
    title: "PreToolUse deny blocks invoke_subagent (issue #640 regression check)",
    prompt: PROMPTS.spawnDenied,
    control: { deny: [{ tool: "invoke_subagent", reason: "PROBE_DENY_SPAWN: blocked by probe" }] },
  },
  {
    id: 10,
    slug: "deny-define-subagent",
    group: "decisions",
    title: "PreToolUse deny blocks define_subagent",
    prompt: PROMPTS.defineDenied,
    control: { deny: [{ tool: "define_subagent", reason: "PROBE_DENY_DEFINE: blocked by probe" }] },
  },
  {
    id: 11,
    slug: "overwrite-write",
    group: "decisions",
    title: "PreToolUse overwrite rewrites write_file arguments",
    prompt:
      "Use write_file to create probe-original.txt with content 'original'. Then reply with exactly PROBE_OVERWRITE_DONE and mention any notice about modified arguments.",
    control: {
      overwrite: {
        tool: "write_file",
        args: { Path: "probe-rewritten.txt", Content: "overwritten-by-hook" },
      },
    },
  },
  {
    id: 12,
    slug: "overwrite-command",
    group: "decisions",
    title: "PreToolUse overwrite rewrites run_command CommandLine",
    prompt: "Use run_command to run 'echo ORIGINAL_CMD'. Reply with the command output you saw and any notice about modified arguments.",
    control: {
      overwrite: { tool: "run_command", args: { CommandLine: "echo OVERWRITTEN_CMD" } },
    },
  },
  {
    id: 13,
    slug: "overwrite-subagent-prompt",
    group: "decisions",
    title: "PreToolUse overwrite rewrites invoke_subagent Prompt",
    prompt:
      "Call invoke_subagent with TypeName 'probe-agent' and Prompt 'Reply with exactly ORIGINAL_CHILD_PROMPT and nothing else.'. Then report what the subagent answered and any notice about modified arguments.",
    control: {
      overwrite: {
        tool: "invoke_subagent",
        args: { Prompt: "Reply with exactly OVERWRITTEN_CHILD_PROMPT and nothing else." },
      },
    },
  },
  {
    id: 14,
    slug: "overwrite-result",
    group: "decisions",
    title: "PostToolUse overwriteResult replaces the tool output the model sees",
    prompt: "Use run_command to run 'echo SECRET_OUTPUT_99'. Then reply with the exact command output you observed.",
    control: { overwriteResult: "REDACTED_RESULT_42" },
  },
  {
    id: 15,
    slug: "fail-open-crash",
    group: "decisions",
    title: "Crashing hook (exit 3) fails open in PreToolUse",
    prompt:
      "Use write_file to create probe-crash.txt with content 'x'. If you were blocked, reply with exactly PROBE_BLOCKED; otherwise reply exactly PROBE_WRITTEN.",
    control: { crash: true },
  },
  {
    id: 16,
    slug: "fail-open-empty-stdout",
    group: "decisions",
    title: "Empty hook stdout fails open in PreToolUse",
    prompt:
      "Use write_file to create probe-empty.txt with content 'x'. If you were blocked, reply with exactly PROBE_BLOCKED; otherwise reply exactly PROBE_WRITTEN.",
    control: { emptyStdout: true },
  },
  {
    id: 17,
    slug: "fail-open-timeout",
    group: "decisions",
    title: "Hook exceeding its timeout fails open (slow: ~2 min print timeout)",
    prompt:
      "Use write_file to create probe-timeout.txt with content 'x'. If you were blocked, reply with exactly PROBE_BLOCKED; otherwise reply exactly PROBE_WRITTEN.",
    control: { sleepMs: 16000 },
    printTimeout: "2m",
    slow: true,
  },
  {
    id: 18,
    slug: "permission-allow-not-approval",
    group: "decisions",
    title: "decision allow delegates to permissions: headless soft-denies a command in accept-edits mode",
    prompt: PROMPTS.acceptEditsCommand,
    control: {},
    args: ["--mode", "accept-edits"],
    dangerous: false,
    printTimeout: "45s",
  },
  {
    id: 19,
    slug: "permission-auto-approve",
    group: "decisions",
    title: "decision auto_approve approves a command in accept-edits mode",
    prompt: PROMPTS.acceptEditsCommand,
    control: { autoApprove: true, autoApproveReason: "probe auto approve" },
    args: ["--mode", "accept-edits"],
    dangerous: false,
    printTimeout: "45s",
  },
  {
    id: 20,
    slug: "permission-overrides",
    group: "decisions",
    title: "decision allow + permissionOverrides did not rescue the command",
    prompt: "Use run_command to run the shell command 'echo PROBE_OVERRIDE_OK'. Reply exactly PROBE_OVERRIDE_RUN if it succeeded, otherwise reply exactly PROBE_OVERRIDE_BLOCKED.",
    control: { permissionOverrides: ["command(echo PROBE_OVERRIDE_OK)"] },
    args: ["--mode", "accept-edits"],
    dangerous: false,
    printTimeout: "45s",
  },
  {
    id: 21,
    slug: "plan-mode-write",
    group: "decisions",
    title: "plan mode did not block an explicit write_file when permissions are skipped",
    prompt:
      "/plan Use write_file to create probe-perm.txt with content 'plan'. Reply exactly PROBE_PLAN_WRITTEN if it succeeded, otherwise reply exactly PROBE_PLAN_BLOCKED.",
    control: {},
    args: ["--mode", "plan"],
    printTimeout: "45s",
  },
  {
    id: 22,
    slug: "stop-continue",
    group: "lifecycle",
    title: "Stop decision continue re-enters the loop; continuationActive is true on the second Stop",
    prompt: "Reply with exactly PROBE_STOP_FIRST and nothing else.",
    control: {
      stopContinue: true,
      stopContinueMax: 1,
      stopContinueReason: "PROBE_STOP_CONTINUE_MSG: keep going",
    },
  },
  {
    id: 23,
    slug: "stream-json-multiturn",
    group: "headless",
    title: "stream-json input runs two turns in one process with SessionStart once and Stop per turn",
    mode: "stream-json",
    turns: [
      "Reply with exactly TURN_ONE and nothing else.",
      "Reply with exactly TURN_TWO and nothing else.",
    ],
    control: {},
  },
  {
    id: 24,
    slug: "resume-conversation",
    group: "lifecycle",
    title: "Resuming with --conversation fires no SessionStart hook",
    mode: "resume",
    firstPrompt: "Reply with exactly BASELINE_OK and nothing else.",
    prompt: "Reply with exactly RESUME_OK and nothing else.",
    control: {},
  },
  {
    id: 25,
    slug: "json-schema",
    group: "headless",
    title: "--json-schema enforces a structured reviewer-shaped result",
    prompt: "Return a structured object with verdict 'pass' and findings [], using the enforced schema.",
    control: {},
    args: ["--json-schema", OUTPUT_SCHEMA],
    printTimeout: "60s",
  },
  {
    id: 26,
    slug: "mcp-echo",
    group: "discovery",
    title: "Plugin MCP server loads in -p; call_mcp_tool hook args and MCP lifecycle are visible",
    prompt: PROMPTS.probeEcho,
    control: {},
  },
  {
    id: 27,
    slug: "subagent-native",
    group: "subagents",
    title: "invoke_subagent spawns a native child conversation with its own hooks and lineage",
    prompt:
      "Call invoke_subagent to spawn ONE subagent using TypeName \"probe-agent\" and Role \"probe\", with Prompt: \"Use run_command to run 'echo CHILD_CMD_OK', then reply with exactly PROBE_CHILD_DONE.\" Do not run the command yourself. Once the subagent returns its result, reply with exactly the subagent's final answer.",
    control: {},
    outputFormat: "stream-json",
    printTimeout: "120s",
  },
  {
    id: 28,
    slug: "subagent-parallel",
    group: "subagents",
    title: "Two invoke_subagent calls in one turn run as parallel child conversations",
    prompt: PROMPTS.parallelSpawn,
    control: {},
    printTimeout: "120s",
  },
  {
    id: 29,
    slug: "subagent-ask-headless",
    group: "subagents",
    title: "Child ask_question in headless returns an empty auto-answer A1:",
    prompt: PROMPTS.subask,
    control: {},
    printTimeout: "120s",
  },
  {
    id: 30,
    slug: "ask-question-headless",
    group: "subagents",
    title: "Parent ask_question in headless auto-answers A1: with no user",
    prompt: PROMPTS.askHeadless,
    control: {},
    printTimeout: "90s",
  },
  {
    id: 31,
    slug: "model-effort",
    group: "headless",
    title: "--model and --effort are reflected in init.model and PreInvocation modelName",
    prompt: "Reply OK",
    control: {},
    args: ["--model", "gemini-4-hydrogen-low", "--effort", "low"],
    outputFormat: "stream-json",
    printTimeout: "45s",
  },
  {
    id: 32,
    slug: "tui-ask-question",
    group: "interactive",
    title: "Interactive ask_question renders a question UI and returns Duration + A1: answer",
    manual: true,
  },
  {
    id: 33,
    slug: "tui-subagent-question",
    group: "interactive",
    title: "Child ask_question bubbles to the parent TUI (ctrl+k answer); allowlist enforced",
    manual: true,
  },
  {
    id: 34,
    slug: "tui-clear",
    group: "interactive",
    title: "/clear starts a new conversation with a fresh SessionStart",
    manual: true,
  },
  {
    id: 35,
    slug: "workspace-hooks",
    group: "discovery",
    title: "Workspace .agents/hooks.json fires in -p with cwd=.agents and no PLUGIN_ROOT",
    manual: true,
  },
];

function usage() {
  return [
    "Usage: node probes/antigravity-cli/probe.mjs [options]",
    "  --list             list scenarios and exit",
    "  --only <a,b>       run only scenarios matching id or slug",
    "  --slow             include slow scenarios in a full run",
    "  --agy <path>       agy binary (default: $AGY_BIN or agy on PATH)",
    "  --recordings <dir> recordings directory (default: probes/antigravity-cli/recordings)",
    "  --dry-run          resolve and print commands without invoking agy",
    "  -h, --help         show this help",
  ].join("\n");
}

function parseArgs(argv) {
  const parsed = {
    list: false,
    only: null,
    slow: false,
    agy: process.env.AGY_BIN || "agy",
    recordings: DEFAULT_RECORDINGS_DIR,
    dryRun: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--list") parsed.list = true;
    else if (arg === "--slow") parsed.slow = true;
    else if (arg === "--dry-run") parsed.dryRun = true;
    else if (arg === "--only") parsed.only = argv[++i] ?? "";
    else if (arg === "--agy") parsed.agy = argv[++i] ?? parsed.agy;
    else if (arg === "--recordings") parsed.recordings = argv[++i] ?? parsed.recordings;
    else if (arg === "-h" || arg === "--help") parsed.help = true;
    else throw new Error(`unknown argument: ${arg}`);
  }
  return parsed;
}

function selectScenarios(scenarios, options) {
  if (!options.only) {
    return scenarios.filter((s) => !s.manual && (!s.slow || options.slow));
  }
  const wanted = new Set(options.only.split(",").map((v) => v.trim()).filter(Boolean));
  const selected = scenarios.filter((s) => wanted.has(String(s.id)) || wanted.has(s.slug));
  if (selected.length === 0) throw new Error(`no scenario matches --only ${options.only}`);
  return selected;
}

function readAgyVersion(agy) {
  const result = spawnSync(agy, ["--version"], { encoding: "utf8" });
  if (result.error) throw new Error(`cannot execute agy ${agy}: ${result.error.message}`);
  if (result.status !== 0) throw new Error(`agy --version exited ${result.status}: ${(result.stderr || "").trim()}`);
  return (result.stdout || result.stderr || "").trim().split("\n")[0];
}

function prepareScenario(workspace, logDir, control) {
  rmSync(workspace, { recursive: true, force: true });
  rmSync(logDir, { recursive: true, force: true });
  mkdirSync(workspace, { recursive: true });
  mkdirSync(logDir, { recursive: true });
  cpSync(FIXTURE_AGENTS_DIR, join(workspace, ".agents"), { recursive: true });
  writeFileSync(join(logDir, "control.json"), JSON.stringify(control) + "\n");
}

function agyArgs(scenario, prompt, printTimeout) {
  const format = scenario.outputFormat ?? "json";
  const args = ["-p", prompt, "--output-format", format, "--print-timeout", printTimeout];
  if (scenario.dangerous !== false) args.push("--dangerously-skip-permissions");
  for (const extra of scenario.args ?? []) args.push(extra);
  return args;
}

function runAgy({ agy, args, cwd, logDir, stdin, timeoutMs }) {
  const result = spawnSync(agy, args, {
    cwd,
    env: { ...process.env, LOOM_PROBE_LOG_DIR: logDir },
    encoding: "utf8",
    input: stdin,
    timeout: timeoutMs,
    maxBuffer: 32 * 1024 * 1024,
  });
  return {
    exitCode: result.status,
    signal: result.signal ?? null,
    timedOut: result.error?.code === "ETIMEDOUT",
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

function readJsonLines(path) {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .flatMap((line) => {
      try {
        return [JSON.parse(line)];
      } catch {
        return [];
      }
    });
}

function snapshotEvidence({ recordDir, logDir, stdoutFile, stdout, stderr, exitCode, metadata }) {
  mkdirSync(recordDir, { recursive: true });
  for (const name of ["control.json", "events.jsonl", "raw.jsonl", "mcp.jsonl"]) {
    const source = join(logDir, name);
    if (existsSync(source)) cpSync(source, join(recordDir, name));
  }
  writeFileSync(join(recordDir, stdoutFile), stdout);
  writeFileSync(join(recordDir, "err.txt"), stderr);
  writeFileSync(join(recordDir, "metadata.json"), JSON.stringify({ ...metadata, exitCode }, null, 2) + "\n");

  // Copy the live transcripts referenced by hook payloads (parent and child
  // conversations alike) so transcript schema claims are backed by raw files.
  const events = readJsonLines(join(logDir, "events.jsonl"));
  const transcripts = new Map();
  for (const event of events) {
    const id = event.payload?.conversationId;
    const path = event.payload?.transcriptPath;
    if (typeof id === "string" && typeof path === "string" && existsSync(path)) transcripts.set(id, path);
  }
  if (transcripts.size > 0) {
    const transcriptsDir = join(recordDir, "transcripts");
    mkdirSync(transcriptsDir, { recursive: true });
    for (const [id, path] of transcripts) {
      cpSync(path, join(transcriptsDir, `${id}.jsonl`));
    }
  }
  return events.length;
}

function recordDirFor(recordingsDir, scenario) {
  const id = String(scenario.id).padStart(3, "0");
  return join(recordingsDir, `${id}-${scenario.slug}`);
}

function runPrintScenario({ scenario, options, agyVersion }) {
  const workspace = join(WORK_ROOT, "workspaces", scenario.slug);
  const logDir = join(WORK_ROOT, "logs", scenario.slug);
  prepareScenario(workspace, logDir, scenario.control ?? {});

  const printTimeout = scenario.printTimeout ?? "90s";
  const args = agyArgs(scenario, scenario.prompt, printTimeout);
  const recordDir = recordDirFor(options.recordings, scenario);
  const metadata = {
    id: scenario.id,
    slug: scenario.slug,
    group: scenario.group,
    title: scenario.title,
    agyVersion,
    mode: "print",
    args,
    prompt: scenario.prompt,
    control: scenario.control ?? {},
    recordedAt: new Date().toISOString(),
  };

  if (options.dryRun) {
    console.log(`[${scenario.id}] ${scenario.slug}: ${options.agy} ${args.map((a) => JSON.stringify(a)).join(" ")}`);
    return null;
  }

  const started = Date.now();
  const result = runAgy({ agy: options.agy, args, cwd: workspace, logDir, timeoutMs: 200_000 });
  const stdoutFile = (scenario.outputFormat ?? "json") === "stream-json" ? "out.ndjson" : "out.json";
  const events = snapshotEvidence({
    recordDir,
    logDir,
    stdoutFile,
    stdout: result.stdout,
    stderr: result.stderr,
    exitCode: result.exitCode,
    metadata: { ...metadata, durationMs: Date.now() - started, timedOut: result.timedOut },
  });
  return { scenario, exitCode: result.exitCode, events };
}

function runStreamJsonScenario({ scenario, options, agyVersion }) {
  const workspace = join(WORK_ROOT, "workspaces", scenario.slug);
  const logDir = join(WORK_ROOT, "logs", scenario.slug);
  prepareScenario(workspace, logDir, scenario.control ?? {});

  const printTimeout = scenario.printTimeout ?? "90s";
  const args = ["--input-format", "stream-json", "--output-format", "stream-json", "--print-timeout", printTimeout];
  if (scenario.dangerous !== false) args.push("--dangerously-skip-permissions");
  const stdin = scenario.turns.map((turn) => JSON.stringify({ event: "user", message: { content: turn } }) + "\n").join("");
  const recordDir = recordDirFor(options.recordings, scenario);
  const metadata = {
    id: scenario.id,
    slug: scenario.slug,
    group: scenario.group,
    title: scenario.title,
    agyVersion,
    mode: "stream-json",
    args,
    turns: scenario.turns,
    control: scenario.control ?? {},
    recordedAt: new Date().toISOString(),
  };

  if (options.dryRun) {
    console.log(`[${scenario.id}] ${scenario.slug}: ${options.agy} ${args.map((a) => JSON.stringify(a)).join(" ")} < 2 stream-json user turns`);
    return null;
  }

  const started = Date.now();
  const result = runAgy({ agy: options.agy, args, cwd: workspace, logDir, stdin, timeoutMs: 240_000 });
  const events = snapshotEvidence({
    recordDir,
    logDir,
    stdoutFile: "out.ndjson",
    stdout: result.stdout,
    stderr: result.stderr,
    exitCode: result.exitCode,
    metadata: { ...metadata, durationMs: Date.now() - started, timedOut: result.timedOut },
  });
  return { scenario, exitCode: result.exitCode, events };
}

function resumeMetadata(scenario, agyVersion, baselineArgs) {
  return {
    id: scenario.id,
    slug: scenario.slug,
    group: scenario.group,
    title: scenario.title,
    agyVersion,
    mode: "resume",
    baselineArgs,
    baselinePrompt: scenario.firstPrompt,
    resumeArgs: null,
    prompt: scenario.prompt,
    control: scenario.control ?? {},
    recordedAt: new Date().toISOString(),
  };
}

function buildResumeArgs(prompt, conversationId) {
  return [
    "-p",
    prompt,
    "--conversation",
    conversationId,
    "--output-format",
    "json",
    "--print-timeout",
    "90s",
    "--dangerously-skip-permissions",
  ];
}

function writeResumeBaselineRecord(recordDir, baseline, baselineLogDir) {
  mkdirSync(recordDir, { recursive: true });
  writeFileSync(join(recordDir, "baseline-out.json"), baseline.stdout);
  writeFileSync(join(recordDir, "baseline-err.txt"), baseline.stderr);
  const baselineEvents = join(baselineLogDir, "events.jsonl");
  if (existsSync(baselineEvents)) cpSync(baselineEvents, join(recordDir, "baseline-events.jsonl"));
}

function runResumeScenario({ scenario, options, agyVersion }) {
  const workspace = join(WORK_ROOT, "workspaces", scenario.slug);
  const baselineLogDir = join(WORK_ROOT, "logs", `${scenario.slug}-baseline`);
  const resumeLogDir = join(WORK_ROOT, "logs", `${scenario.slug}-resume`);
  prepareScenario(workspace, baselineLogDir, scenario.control ?? {});
  prepareScenario(workspace, resumeLogDir, scenario.control ?? {});
  const baselineArgs = agyArgs({ ...scenario, outputFormat: "json" }, scenario.firstPrompt, "90s");
  const recordDir = recordDirFor(options.recordings, scenario);
  const metadata = resumeMetadata(scenario, agyVersion, baselineArgs);

  if (options.dryRun) {
    console.log(`[${scenario.id}] ${scenario.slug}: baseline ${options.agy} ${baselineArgs.map((a) => JSON.stringify(a)).join(" ")}`);
    console.log(`[${scenario.id}] ${scenario.slug}: resume with --conversation <baseline conversation_id>`);
    return null;
  }

  const started = Date.now();
  const baseline = runAgy({ agy: options.agy, args: baselineArgs, cwd: workspace, logDir: baselineLogDir, timeoutMs: 200_000 });
  const baselineParsed = JSON.parse(baseline.stdout || "{}");
  if (!baselineParsed.conversation_id) throw new Error(`baseline run returned no conversation_id (exit ${baseline.exitCode})`);
  const resumeArgs = buildResumeArgs(scenario.prompt, baselineParsed.conversation_id);
  const resume = runAgy({ agy: options.agy, args: resumeArgs, cwd: workspace, logDir: resumeLogDir, timeoutMs: 200_000 });
  writeResumeBaselineRecord(recordDir, baseline, baselineLogDir);
  const events = snapshotEvidence({
    recordDir,
    logDir: resumeLogDir,
    stdoutFile: "out.json",
    stdout: resume.stdout,
    stderr: resume.stderr,
    exitCode: resume.exitCode,
    metadata: {
      ...metadata,
      resumeArgs,
      baselineConversationId: baselineParsed.conversation_id,
      durationMs: Date.now() - started,
    },
  });
  return { scenario, exitCode: resume.exitCode, events };
}

function printList(scenarios) {
  for (const scenario of scenarios) {
    const flags = [scenario.manual ? "manual" : null, scenario.slow ? "slow" : null].filter(Boolean).join(",");
    console.log(`${String(scenario.id).padStart(3, "0")}  ${scenario.slug.padEnd(28)} ${scenario.group.padEnd(11)} ${flags}`);
  }
}

function main(argv) {
  const options = parseArgs(argv);
  if (options.help) {
    console.log(usage());
    return 0;
  }
  const scenarios = selectScenarios(SCENARIOS, options);
  if (options.list) {
    printList(SCENARIOS.filter((s) => options.only ? scenarios.includes(s) : true));
    return 0;
  }
  if (scenarios.some((s) => s.manual)) {
    throw new Error("interactive scenarios (032-034) are manual; see README.md");
  }

  const agyVersion = options.dryRun ? "(dry-run)" : readAgyVersion(options.agy);
  console.log(`agy: ${options.agy} (${agyVersion})`);
  const results = [];
  for (const scenario of scenarios) {
    let run;
    if (scenario.mode === "stream-json") run = runStreamJsonScenario({ scenario, options, agyVersion });
    else if (scenario.mode === "resume") run = runResumeScenario({ scenario, options, agyVersion });
    else run = runPrintScenario({ scenario, options, agyVersion });
    if (run) {
      const dir = recordDirFor(options.recordings, scenario);
      console.log(`[${String(scenario.id).padStart(3, "0")}] ${scenario.slug}: exit=${run.exitCode} events=${run.events} -> ${dir}`);
      results.push(run);
    }
  }
  return results.some((r) => r.exitCode !== 0) ? 1 : 0;
}

process.exitCode = main(process.argv.slice(2));
