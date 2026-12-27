/**
 * `agy` as a program that stands in for a Pi child (adapter of
 * `pi/cli-child-program.ts`). ADR-0186. Measured on `agy` 1.6.1.
 *
 * It works in the folder of the run itself, and its agent and hooks come from a plugin in
 * the run's own folder. The settings allow nothing: a call runs because the hook
 * said so, and one whose hook failed ends the run. The agent has a name nobody
 * can guess, so that a repository cannot bring another of that name.
 */

import { randomUUID } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { AGY_AGENT_PREFIX, AGY_QUESTION_SERVER, AGY_SEARCH_SERVER, agyDialect, agyToolsFor } from "../engine/src/core/agy-child-tools";
import { WORK_ALLOWS, type JudgedWork } from "../engine/src/core/cli-backend";
import { CLI_QUESTION_TOOL } from "../engine/src/core/cli-child-dialect";
import { projectOfAgentWorktree } from "../engine/src/core/engine-owned-paths";
import { foreignPaths } from "../engine/src/orchestration/foreign-paths";
import { cliProgram, programPath } from "../engine/src/utils/cli-login";
import { describeCause } from "../engine/src/utils/describe-cause";
import { agyLineShows, agyWorkerResult, globalAgyRefusal, PRINT_TIMEOUT, promptArgument } from "./agy-worker";
import { HOOK_SECONDS } from "./cli-child-bridge";
import { childEnvironment, type CliChildProgram, type CliChildSetup, type CliChildVerdict } from "./cli-child-program";
import type { CliProcessEnd } from "./cli-process";
import { questionServer, USER_MAY_TAKE_SECONDS, type ServerCommand } from "./question-desk";

const SEARCH_SERVER = fileURLToPath(new URL("./agy-worker-search.mjs", import.meta.url));
const PLAIN_SHELL = fileURLToPath(new URL("../hooks/scripts/plain-shell.sh", import.meta.url));

const AGY_CHILD_SETTINGS = Object.freeze({
  permissions: Object.freeze({ allow: Object.freeze([]), deny: Object.freeze(["read_url(*)", "execute_url(*)", "download_url(*)"]) }),
  agentMode: "",
  toolPermission: "request-review",
  allowNonWorkspaceAccess: false,
});

const manifestOf = (name: string) => ({
  $schema: "https://antigravity.google/schemas/v1/plugin.json",
  name, displayName: "Loom Agent", version: "0.0.1", description: "The judged tools of a Loom Agent.",
});

function hooksOf(name: string, command: string) {
  const everyCall = [{ matcher: ".*", hooks: [{ type: "command", command, timeout: HOOK_SECONDS }] }];
  return { [name]: { enabled: true, PreToolUse: everyCall, PostToolUse: everyCall } };
}

const agentOf = (name: string, work: JudgedWork, instructions: string): string => [
  "---",
  `name: ${name}`,
  "description: Loom Agent",
  "tools:",
  ...agyToolsFor(work).map((tool) => `  - ${tool}`),
  "excludeDefaultComponents: true",
  "mainAgent: true",
  "subagent: false",
  "inheritCustomizations: false",
  "inheritMcp: false",
  "hooks:",
  "  - ../hooks.json",
  `commandExecutionPolicy: ${WORK_ALLOWS[work].commands ? "auto" : "off"}`,
  "model: inherit",
  "---",
  "",
  instructions,
  "",
].join("\n");

const NEEDS_NODE = "without commands agy searches with a server of Loom's that needs node, and there is none in PATH";

/** Why `agy` cannot do `work` on this machine now, or null when it can. */
export const agyWorkObstacle = (work: JudgedWork, env: NodeJS.ProcessEnv): string | null =>
  !WORK_ALLOWS[work].commands && programPath("node", env) === null ? NEEDS_NODE : globalAgyRefusal(env);

/** A server of the plugin. `eager` declares a tool to the model by name. */
type PluginServer = ServerCommand & Readonly<{ tools: Readonly<Record<string, Readonly<{ eager: true }>>>; timeoutSeconds?: number }>;

/**
 * The server that searches `project` for an `agy` without commands,
 * which has no other way to search. `plugin` gets a copy, since the server takes the folder two
 * levels above itself for the plugin and leaves it out.
 */
function installSearch(plugin: string, project: string): PluginServer {
  const node = programPath("node", process.env);
  if (node === null) throw new Error(NEEDS_NODE);
  const server = join(plugin, "scripts", "search.mjs");
  mkdirSync(dirname(server));
  copyFileSync(SEARCH_SERVER, server);
  const leftOut = join(plugin, "left-out.json");
  writeFileSync(leftOut, JSON.stringify(foreignPaths(project)));
  return { command: node, args: [server, project, leftOut], tools: { search: { eager: true }, list_files: { eager: true } } };
}

/** The servers an `agy` needs for its work, for what it has no tool of its own. */
const serversFor = (plugin: string, { work, directory }: CliChildSetup["job"], project: string): Readonly<Record<string, PluginServer>> => ({
  ...(WORK_ALLOWS[work].commands ? {} : { [AGY_SEARCH_SERVER]: installSearch(plugin, project) }),
  ...(WORK_ALLOWS[work].asks ? { [AGY_QUESTION_SERVER]: {
    ...questionServer(directory, CLI_QUESTION_TOOL), tools: { [CLI_QUESTION_TOOL]: { eager: true } },
    // By itself it gives up on a call after 3 minutes, also on one that reports progress.
    timeoutSeconds: USER_MAY_TAKE_SECONDS,
  } } : {}),
});

/** Writes the plugin into the run's own folder and gives the folder `agy` finds it in. */
function installPlugin({ job, project, hookCommand }: Pick<CliChildSetup, "job" | "project" | "hookCommand">, name: string, instructions: string): string {
  const { directory, work } = job;
  const home = join(directory, "plugin-home");
  const plugin = join(home, ".agents", "plugins", name);
  mkdirSync(join(plugin, "agents"), { recursive: true });
  writeFileSync(join(plugin, "plugin.json"), JSON.stringify(manifestOf(name)));
  writeFileSync(join(plugin, "hooks.json"), JSON.stringify(hooksOf(name, hookCommand)));
  writeFileSync(join(plugin, "mcp_config.json"), JSON.stringify({ mcpServers: serversFor(plugin, job, project) }));
  writeFileSync(join(plugin, "agents", `${name}.md`), agentOf(name, work, instructions), { mode: 0o600 });
  return home;
}

/** The whole of a result `agy` cut short. Without it the preview has to do, which can lack the proof of a test run, so that is said. */
function readSpill(path: string, isWhole: (text: string) => boolean): string | null {
  const unproven = (why: string): null => {
    process.stderr.write(`loom(cli child): a long result counts only as agy showed it, since ${path} ${why}\n`);
    return null;
  };
  try {
    const text = readFileSync(path, "utf8");
    return isWhole(text) ? text : unproven("does not hold it");
  } catch (cause) {
    return unproven(`cannot be read: ${describeCause(cause)}`);
  }
}

/**
 * `env` with a shell that gives no command a terminal, where a pager would wait for
 * a key. In an attempt's worktree the file that confines the command is read first,
 * and reads this one; anywhere else bash reads this one itself.
 */
function withPlainShell(env: ReturnType<typeof childEnvironment>, root: string): ReturnType<typeof childEnvironment> {
  const place = projectOfAgentWorktree(root) === null ? "BASH_ENV" : "LOOM_OUTER_BASH_ENV";
  const replaced = env[place];
  return { ...env, [place]: PLAIN_SHELL, ...(replaced === undefined ? {} : { LOOM_PLAIN_OUTER_BASH_ENV: replaced }) };
}

function verdictOf(end: CliProcessEnd): CliChildVerdict {
  const { outcome, error, blame } = agyWorkerResult(end);
  if (outcome === "success") return { kind: "finished" };
  if (outcome === "soft-denied") return { kind: "fault", reason: "agy asked for a permission itself: a hook of Loom's gave it no answer" };
  return { kind: blame === "program" ? "unable" : "fault", reason: error };
}

export const AGY_CHILD: CliChildProgram = Object.freeze({
  dialect: () => agyDialect(readSpill),
  launch: (setup) => {
    const { job: { model, effort, systemPrompt, directory }, root, prompt } = setup;
    const agent = `${AGY_AGENT_PREFIX}${randomUUID()}`;
    const home = installPlugin(setup, agent, promptArgument(systemPrompt, directory));
    const settingsFile = join(directory, "settings.json");
    writeFileSync(settingsFile, JSON.stringify(AGY_CHILD_SETTINGS), { mode: 0o600 });
    return {
      command: cliProgram("agy", process.env),
      // The task holds a permission to write, and every user of the machine can read the arguments.
      args: [
        "-p=", "--input-format", "stream-json", "--output-format", "stream-json", "--print-timeout", PRINT_TIMEOUT,
        "--model", model, "--effort", effort, "--agent", agent, "--settings", settingsFile, "--disable-slash-commands",
        // Another agy's server would run the commands with that one's environment, so without what confines them.
        "--no-server", "--add-dir", home,
      ],
      env: withPlainShell(childEnvironment(), root),
      input: `${JSON.stringify({ event: "user", message: { content: promptArgument(prompt, directory) } })}\n`,
    };
  },
  lineShows: (line) => agyLineShows(line).shows,
  verdict: verdictOf,
});
