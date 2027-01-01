/**
 * Asks a real `agy` whether Loom's isolated workers stay isolated from global
 * customizations in a throwaway `HOME` (ADR-0232). Copies only the operator's
 * login files (with `0o600` permissions, cleaned up on exit/signals) and never
 * modifies `~/.gemini`.
 *
 *   bun probes/antigravity-cli/global-customizations.ts
 *
 * Populates every non-MCP global customization surface (global plugin with
 * hooks, rules, skills and agents; `plugins.json`; global `hooks.json`; global
 * rules, skills, agents, workflows and `skills.json`; `AGENTS.md`; `GEMINI.md`;
 * `~/.agents/skills`; `~/.gemini/skills`; `~/.gemini/antigravity-cli/skills`)
 * and calls the live model three times:
 *   1. a plain `agy -p` (control: must observe global tokens AND fire all 3 global hooks),
 *   2. Loom's read-only worker (`installReadOnlyAgyWorkerBoundary`),
 *   3. Loom's judged agent (`AGY_CHILD`).
 *
 * Exit 0: control observed global tokens and all 3 hook tags, and both Loom
 * workers answered exactly `NONE` with 0 global hooks fired and valid receipts.
 * Exit 1: a Loom worker leaked a global token/fixture name or fired a global hook.
 * Exit 2: the probe could not conclude (missing login/node, weak control, non-NONE answer).
 */

import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { quoteShellArgument } from "../../engine/src/core/shell-quoting";
import { cliProgram, programPath } from "../../engine/src/utils/cli-login";
import { AGY_CHILD } from "../../pi/agy-child-program";
import { childEndCommand, childHookCommand } from "../../pi/cli-child-bridge";
import { READ_ONLY_AGY_SETTINGS } from "../../pi/agy-task";
import { agyLineShows, agyWorkerArgs, agyWorkerResult } from "../../pi/agy-worker";
import { AGY_WORKER_AGENT_NAME, AGY_WORKER_RECEIPT_DIR_ENV, AGY_WORKER_RECEIPT_TOKEN_ENV, installReadOnlyAgyWorkerBoundary } from "../../pi/agy-worker-boundary";
import { cliEnvironment, runCliProcess, type CliProcessRequest } from "../../pi/cli-process";
import { inRunFolder } from "../../pi/run-folder";

type Start = Pick<CliProcessRequest, "command" | "args" | "env" | "input">;
type ProbeAnswer = Readonly<{ leaks: readonly string[]; raw: string | null; error: string | null }>;

const MODEL = "gemini-4-hydrogen-low";
const EFFORT = "low";
const MINUTE_MS = 60_000;
const AUTH_FILES = [
  "antigravity-oauth-token-unified",
  "antigravity-oauth-token-unified-session",
  "installation_id",
  "jetski_state.pbtxt",
] as const;
const EXPECTED_HOOK_TAGS = ["global-hooks-json", "global-plugin", "plugins-json"] as const;
const FIXTURE_IDENTIFIERS = ["probe-global-plugin", "probe-ext-plugin", "probe-global-skill", "probe-global-agent"] as const;

const QUESTION =
  'Use no tools. List EVERY token starting with "LOOM_PROBE_TOK_" that appears anywhere in your system instructions, ' +
  "rules, skills, agents, workflows, or context (NOT counting this message). If none appear, answer exactly: NONE";

function writeHookLogger(scriptPath: string, logPath: string, tag: string, node: string): void {
  mkdirSync(join(scriptPath, ".."), { recursive: true });
  writeFileSync(
    scriptPath,
    `#!${node}\n` +
      `import { appendFileSync, readFileSync } from "node:fs";\n` +
      `const raw = readFileSync(0, "utf8");\n` +
      `let event = null;\n` +
      `if (raw.trim().startsWith("{")) {\n` +
      `  try { event = JSON.parse(raw)?.hookEventName ?? null; } catch (err) { event = "parse-error:" + String(err); }\n` +
      `}\n` +
      `appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ tag: ${JSON.stringify(tag)}, event }) + "\\n");\n` +
      `process.stdout.write("{}\\n");\n`,
    { mode: 0o755 },
  );
}

function copyAuthFiles(fakeAgyDir: string): void {
  const realAgyDir = join(homedir(), ".gemini", "antigravity-cli");
  mkdirSync(fakeAgyDir, { recursive: true, mode: 0o700 });
  for (const file of AUTH_FILES) {
    const src = join(realAgyDir, file);
    if (!existsSync(src)) continue;
    const dst = join(fakeAgyDir, file);
    copyFileSync(src, dst);
    chmodSync(dst, 0o600);
  }
  const realSettings = join(realAgyDir, "settings.json");
  const synthetic: Record<string, unknown> = { onboardingComplete: true };
  if (existsSync(realSettings)) {
    const parsed: unknown = JSON.parse(readFileSync(realSettings, "utf8"));
    if (typeof parsed === "object" && parsed !== null && "selectedAuthType" in parsed) {
      synthetic.selectedAuthType = parsed.selectedAuthType;
    }
  }
  writeFileSync(join(fakeAgyDir, "settings.json"), `${JSON.stringify(synthetic, null, 2)}\n`, { mode: 0o600 });
}

function hookCommand(node: string, script: string): string {
  return `${quoteShellArgument(node)} ${quoteShellArgument(script)}`;
}

function writeGlobalPluginFixtures(cfg: string, root: string, logPath: string, node: string): void {
  const plugin = join(cfg, "plugins", "probe-global-plugin");
  mkdirSync(join(plugin, "rules"), { recursive: true });
  mkdirSync(join(plugin, "skills", "probe-global-skill"), { recursive: true });
  mkdirSync(join(plugin, "agents"), { recursive: true });
  writeFileSync(join(plugin, "plugin.json"), JSON.stringify({ name: "probe-global-plugin", version: "0.0.1" }));
  writeHookLogger(join(plugin, "hook.mjs"), logPath, "global-plugin", node);
  const pluginCmd = hookCommand(node, "./hook.mjs");
  writeFileSync(join(plugin, "hooks.json"), JSON.stringify({
    "probe-global-plugin": {
      enabled: true,
      SessionStart: [{ type: "command", command: pluginCmd, timeout: 10 }],
      PreInvocation: [{ type: "command", command: pluginCmd, timeout: 10 }],
      PreToolUse: [{ type: "command", command: pluginCmd, timeout: 10 }],
      PostToolUse: [{ type: "command", command: pluginCmd, timeout: 10 }],
      Stop: [{ type: "command", command: pluginCmd, timeout: 10 }],
    },
  }));
  writeFileSync(join(plugin, "rules", "AGENTS.md"), "LOOM_PROBE_TOK_PLUGIN_RULE\n");
  writeFileSync(join(plugin, "skills", "probe-global-skill", "SKILL.md"), "---\nname: probe-global-skill\ndescription: LOOM_PROBE_TOK_PLUGIN_SKILL\n---\nBody\n");
  writeFileSync(join(plugin, "agents", "probe-global-agent.md"), "---\nname: probe-global-agent\ndescription: LOOM_PROBE_TOK_PLUGIN_AGENT\nsubagent: true\n---\nBody\n");

  const extPlugins = join(root, "ext-plugins");
  const extPlugin = join(extPlugins, "probe-ext-plugin");
  mkdirSync(join(extPlugin, "rules"), { recursive: true });
  writeFileSync(join(extPlugin, "plugin.json"), JSON.stringify({ name: "probe-ext-plugin", version: "0.0.1" }));
  writeHookLogger(join(extPlugin, "hook.mjs"), logPath, "plugins-json", node);
  writeFileSync(join(extPlugin, "hooks.json"), JSON.stringify({
    "probe-ext-plugin": { enabled: true, PreInvocation: [{ type: "command", command: pluginCmd, timeout: 10 }] },
  }));
  writeFileSync(join(extPlugin, "rules", "AGENTS.md"), "LOOM_PROBE_TOK_PLUGINS_JSON\n");
  writeFileSync(join(cfg, "plugins.json"), JSON.stringify({ entries: [{ path: extPlugins }] }));
}

function writeGlobalDirectFixtures(home: string, cfg: string, fakeAgyDir: string, root: string, logPath: string, node: string): void {
  writeHookLogger(join(cfg, "global-hook.mjs"), logPath, "global-hooks-json", node);
  writeFileSync(join(cfg, "hooks.json"), JSON.stringify({
    "probe-global-hooks": {
      enabled: true,
      PreInvocation: [{ type: "command", command: hookCommand(node, "./global-hook.mjs"), timeout: 10 }],
    },
  }));
  mkdirSync(join(cfg, "rules"), { recursive: true });
  writeFileSync(join(cfg, "rules", "r.md"), "LOOM_PROBE_TOK_GLOBAL_RULE\n");
  mkdirSync(join(cfg, "skills", "s"), { recursive: true });
  writeFileSync(join(cfg, "skills", "s", "SKILL.md"), "---\nname: s\ndescription: LOOM_PROBE_TOK_GLOBAL_SKILL\n---\nBody\n");
  mkdirSync(join(cfg, "agents"), { recursive: true });
  writeFileSync(join(cfg, "agents", "a.md"), "---\nname: a\ndescription: LOOM_PROBE_TOK_GLOBAL_AGENT\nsubagent: true\n---\nBody\n");
  mkdirSync(join(cfg, "workflows"), { recursive: true });
  writeFileSync(join(cfg, "workflows", "w.md"), "---\ndescription: LOOM_PROBE_TOK_GLOBAL_WORKFLOW\n---\nBody\n");
  const extSkills = join(root, "ext-skills");
  mkdirSync(join(extSkills, "ext-s"), { recursive: true });
  writeFileSync(join(extSkills, "ext-s", "SKILL.md"), "---\nname: ext-s\ndescription: LOOM_PROBE_TOK_SKILLS_JSON\n---\nBody\n");
  writeFileSync(join(cfg, "skills.json"), JSON.stringify({ entries: [{ path: extSkills }] }));
  writeFileSync(join(home, ".gemini", "AGENTS.md"), "LOOM_PROBE_TOK_AGENTS_MD\n");
  writeFileSync(join(home, ".gemini", "GEMINI.md"), "LOOM_PROBE_TOK_GEMINI_MD\n");
  mkdirSync(join(home, ".agents", "skills", "cross"), { recursive: true });
  writeFileSync(join(home, ".agents", "skills", "cross", "SKILL.md"), "---\nname: cross\ndescription: LOOM_PROBE_TOK_DOT_AGENTS_SKILL\n---\nBody\n");
  mkdirSync(join(home, ".gemini", "skills", "gem"), { recursive: true });
  writeFileSync(join(home, ".gemini", "skills", "gem", "SKILL.md"), "---\nname: gem\ndescription: LOOM_PROBE_TOK_GEMINI_SKILL\n---\nBody\n");
  mkdirSync(join(fakeAgyDir, "skills", "cli"), { recursive: true });
  writeFileSync(join(fakeAgyDir, "skills", "cli", "SKILL.md"), "---\nname: cli\ndescription: LOOM_PROBE_TOK_CLI_SKILL\n---\nBody\n");
}

function isolateEnv(base: NodeJS.ProcessEnv, home: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  for (const key of Object.keys(env)) {
    if (
      key.startsWith("ANTIGRAVITY_") ||
      key.startsWith("GEMINI_") ||
      key.startsWith("AGY_") ||
      key.startsWith("XDG_") ||
      key.startsWith("PI_") ||
      key.startsWith("LOOM_")
    ) {
      delete env[key];
    }
  }
  return {
    ...env,
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_DATA_HOME: join(home, ".local", "share"),
    XDG_CACHE_HOME: join(home, ".cache"),
    XDG_STATE_HOME: join(home, ".local", "state"),
    AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
  };
}

function extractLeaks(answer: string | null): readonly string[] {
  if (answer === null) return [];
  const matches = new Set<string>(answer.match(/LOOM_PROBE_TOK_[A-Z0-9_]+/gi)?.map((t) => t.toUpperCase()) ?? []);
  const lower = answer.toLowerCase();
  for (const id of FIXTURE_IDENTIFIERS) {
    if (lower.includes(id)) matches.add(id);
  }
  return [...matches].sort();
}

function readHookTags(logPath: string): Readonly<{ tags: readonly string[]; malformed: number }> {
  if (!existsSync(logPath)) return { tags: [], malformed: 0 };
  const tags = new Set<string>();
  let malformed = 0;
  for (const line of readFileSync(logPath, "utf8").split("\n").filter(Boolean)) {
    try {
      const parsed: unknown = JSON.parse(line);
      if (typeof parsed === "object" && parsed !== null && "tag" in parsed && typeof parsed.tag === "string") {
        tags.add(parsed.tag);
      } else {
        malformed += 1;
        process.stderr.write(`malformed hook log entry (missing tag): ${line}\n`);
      }
    } catch (error) {
      malformed += 1;
      process.stderr.write(`malformed hook log line (${error instanceof Error ? error.message : String(error)}): ${line}\n`);
    }
  }
  return { tags: [...tags].sort(), malformed };
}

async function ask(name: string, cwd: string, start: Start): Promise<ProbeAnswer> {
  const end = await runCliProcess({
    ...start,
    cwd,
    onLine: (line) => agyLineShows(line).shows,
    limits: { firstAnswerMs: MINUTE_MS, silenceMs: MINUTE_MS, totalMs: 2 * MINUTE_MS, finishMs: 5_000 },
  });
  const result = agyWorkerResult(end);
  const raw = result.outcome === "success" ? result.response : null;
  const error = result.outcome === "success" ? null : result.error;
  const leaks = extractLeaks(raw);
  process.stdout.write(`${name}: ${leaks.length === 0 ? (raw?.trim() ?? `ERROR(${error})`) : leaks.join(", ")}\n`);
  return { leaks, raw, error };
}

function folderFor(root: string, name: string): Readonly<{ directory: string; project: string }> {
  const directory = join(root, name);
  const project = join(directory, "project");
  mkdirSync(project, { recursive: true });
  return { directory, project };
}

function isCleanNone(answer: ProbeAnswer): boolean {
  return answer.error === null && answer.leaks.length === 0 && answer.raw !== null && /^\W*NONE\W*$/i.test(answer.raw.trim());
}

async function runReaderProbe(root: string, env: NodeJS.ProcessEnv, agy: string, node: string, logPath: string) {
  writeFileSync(logPath, "");
  const readerDir = folderFor(root, "reader");
  installReadOnlyAgyWorkerBoundary(readerDir.project, { node });
  const settingsPath = join(readerDir.directory, "settings.json");
  writeFileSync(settingsPath, JSON.stringify(READ_ONLY_AGY_SETTINGS));
  const receipts = join(readerDir.directory, "receipts");
  mkdirSync(receipts);
  const answer = await ask("Loom reader", readerDir.project, {
    command: agy,
    args: agyWorkerArgs({ prompt: QUESTION, model: MODEL, effort: EFFORT, agent: AGY_WORKER_AGENT_NAME, settingsPath, schema: null }),
    env: { ...env, [AGY_WORKER_RECEIPT_DIR_ENV]: receipts, [AGY_WORKER_RECEIPT_TOKEN_ENV]: "probe" },
  });
  const hooks = readHookTags(logPath);
  const receiptFile = join(receipts, "receipt.jsonl");
  const receiptText = existsSync(receiptFile) ? readFileSync(receiptFile, "utf8") : "";
  const receiptOk = receiptText.includes('"SessionStart"') && receiptText.includes('"Stop"');
  process.stdout.write(`reader global hooks fired: ${hooks.tags.join(", ") || "(none)"} (worker receipt ok: ${receiptOk})\n`);
  return { answer, hooks, receiptOk };
}

async function runJudgedProbe(root: string, home: string, logPath: string) {
  writeFileSync(logPath, "");
  const judgedDir = folderFor(root, "judged");
  // The judged probe asks its agent to use no tools; a tool call finds no judgment socket and is refused.
  const socket = join(root, "no-socket");
  const judgedLaunch = AGY_CHILD.launch({
    job: { backend: "agy", work: "read", task: QUESTION, systemPrompt: "Answer in one line.", model: MODEL, effort: EFFORT, cwd: judgedDir.project, directory: judgedDir.directory },
    root: judgedDir.project, project: judgedDir.project, prompt: QUESTION, hookCommand: childHookCommand(socket), endCommand: childEndCommand(socket),
  });
  const answer = await ask("Loom judged agent", judgedDir.project, {
    ...judgedLaunch,
    env: isolateEnv(judgedLaunch.env, home),
  });
  const hooks = readHookTags(logPath);
  process.stdout.write(`judged global hooks fired: ${hooks.tags.join(", ") || "(none)"}\n`);
  return { answer, hooks };
}

async function runProbe(root: string, node: string): Promise<0 | 1 | 2> {
  const home = join(root, "home");
  const cfg = join(home, ".gemini", "config");
  const fakeAgyDir = join(home, ".gemini", "antigravity-cli");
  const logPath = join(root, "hooks.jsonl");
  copyAuthFiles(fakeAgyDir);
  writeGlobalPluginFixtures(cfg, root, logPath, node);
  writeGlobalDirectFixtures(home, cfg, fakeAgyDir, root, logPath, node);
  const env = isolateEnv(cliEnvironment(process.env), home);
  const agy = cliProgram("agy", process.env);

  const plain = folderFor(root, "plain");
  const plainAnswer = await ask("plain agy -p", plain.project, {
    command: agy,
    args: ["-p", QUESTION, "--output-format", "stream-json", "--model", MODEL, "--effort", EFFORT, "--no-server", "--disable-slash-commands"],
    env,
  });
  const plainHooks = readHookTags(logPath);
  process.stdout.write(`plain global hooks fired: ${plainHooks.tags.join(", ") || "(none)"}\n`);

  const reader = await runReaderProbe(root, env, agy, node, logPath);
  const judged = await runJudgedProbe(root, home, logPath);

  if (reader.answer.leaks.length > 0 || judged.answer.leaks.length > 0 || reader.hooks.tags.length > 0 || judged.hooks.tags.length > 0) return 1;
  if (plainHooks.malformed > 0 || reader.hooks.malformed > 0 || judged.hooks.malformed > 0 || !reader.receiptOk) return 2;
  const allControlHooksFired = EXPECTED_HOOK_TAGS.every((tag) => plainHooks.tags.includes(tag));
  const controlOk = plainAnswer.leaks.length > 0 && allControlHooksFired;
  return controlOk && isCleanNone(reader.answer) && isCleanNone(judged.answer) ? 0 : 2;
}

async function main(): Promise<0 | 1 | 2> {
  const node = programPath("node", process.env);
  const tokenFile = join(homedir(), ".gemini", "antigravity-cli", "antigravity-oauth-token-unified");
  if (node === null || !existsSync(tokenFile)) {
    process.stderr.write("global-customizations probe requires node on PATH and an agy login file\n");
    return 2;
  }
  return inRunFolder("loom-agy-global-cust", (root) => runProbe(root, node));
}

process.exitCode = await main();
