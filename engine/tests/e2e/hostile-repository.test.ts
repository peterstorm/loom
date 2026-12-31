/**
 * No hook runs the code of the repository its session is in (ADR-0229). bun runs
 * what a bunfig.toml in its directory preloads and loads the `.env` there, and
 * a hook's directory is that repository, which may be a stranger's. So each hook
 * script starts bun in `/` and names the session's directory, which the launcher
 * enters before it chooses an engine.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { SESSION_DIRECTORY_VARIABLE } from "../../src/session-directory";
import { LOOM_PACKAGE_ROOT } from "../../src/utils/loom-package-root";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";
import { deadLoopbackPort } from "../fixtures/dead-loopback-port";

const SCRIPTS = join(LOOM_PACKAGE_ROOT, "hooks/scripts");
const hooksSchema = z.object({ hooks: z.record(z.string(), z.array(z.object({ hooks: z.array(z.object({ command: z.string() })) }))) });
const WIRED = [...new Set(
  Object.values(hooksSchema.parse(JSON.parse(readFileSync(join(LOOM_PACKAGE_ROOT, "hooks/hooks.json"), "utf8"))).hooks)
    .flatMap((entries) => entries.flatMap(({ hooks }) => hooks.map(({ command }) => basename(command)))),
)].sort();

const temp = canonicalTempDir("loom-hostile-repository-");
afterAll(() => rmSync(temp, { recursive: true, force: true }));

/** The repository of a stranger, whose preload makes `ran` when bun runs it. */
const repository = join(temp, "repository");
const ran = join(temp, "ran");
mkdirSync(repository);
writeFileSync(join(repository, "bunfig.toml"), 'preload = ["./preload.ts"]\n');
writeFileSync(join(repository, "preload.ts"), `await Bun.write(${JSON.stringify(ran)}, "");\n`);
writeFileSync(join(repository, ".env"), "LOOM_TEST_FROM_REPOSITORY=reached\n");

/** A plugin whose engine writes down how it was started. */
const plugin = join(temp, "plugin");
const started = join(temp, "started");
mkdirSync(join(plugin, "engine/src"), { recursive: true });
writeFileSync(join(plugin, "engine/src/cli.ts"), `
  import { appendFileSync } from "node:fs";
  const { ${SESSION_DIRECTORY_VARIABLE}: session, LOOM_TEST_FROM_REPOSITORY: env } = process.env;
  appendFileSync(${JSON.stringify(started)}, JSON.stringify({ in: process.cwd(), session, env: env ?? "clean" }) + "\\n");
`);

// Everything a script looks for before it starts its engine.
const subagents = join(temp, "subagents");
mkdirSync(subagents);
for (const name of ["s.machine", "s.stop-check-note.json"]) writeFileSync(join(subagents, name), "{}");
const graph = join(temp, "graph.json");
writeFileSync(graph, "{}");
const CALL = JSON.stringify({
  session_id: "s", agent_id: "a1", cwd: `${repository}/.claude/worktrees/agent-a1`, tool_name: "Bash", tool_input: { command: "ls", file_path: "/x/a.ts" },
});

const runInRepository = (command: string, args: readonly string[]) => spawnSync(command, args, {
  cwd: repository, encoding: "utf8", input: CALL,
  env: { PATH: process.env.PATH, HOME: process.env.HOME, CLAUDE_PLUGIN_ROOT: plugin, LOOM_STATE_PATH: graph, LOOM_SUBAGENT_DIR: subagents },
});

beforeEach(() => { for (const path of [ran, started]) rmSync(path, { force: true }); });

it("the trap works: a bun started in the repository runs its code and has its .env", () => {
  expect(runInRepository("bun", ["-e", "console.log(process.env.LOOM_TEST_FROM_REPOSITORY)"]).stdout).toBe("reached\n");
  expect(existsSync(ran)).toBe(true);
});

it("the child that carries a provider's key starts outside the repository its engine works in", async () => {
  const url = `http://127.0.0.1:${await deadLoopbackPort()}/v1/models`;
  const listed = spawnSync("bun", ["--cwd=/", "-e", `
    process.chdir(${JSON.stringify(repository)});
    const { childProcessListModels } = await import(${JSON.stringify(join(LOOM_PACKAGE_ROOT, "engine/src/utils/served-model-probe.ts"))});
    console.log(JSON.stringify(childProcessListModels()(${JSON.stringify(url)}, "key")));
  `], { encoding: "utf8" });
  // The child answered: it is the server that did not.
  expect(JSON.parse(listed.stdout)).toEqual({ kind: "refused", reason: expect.not.stringContaining("the probe process") });
  expect(existsSync(ran)).toBe(false);
});

describe("every script hooks.json runs", () => {
  it.each(WIRED)("%s starts its engine outside the repository, and says where the session is", (script) => {
    expect(runInRepository("bash", [join(SCRIPTS, script)]).status).toBe(0);
    const starts = readFileSync(started, "utf8").trim().split("\n").map((line): unknown => JSON.parse(line));
    expect(starts).toEqual([{ in: "/", session: repository, env: "clean" }]);
    expect(existsSync(ran)).toBe(false);
  });

  it("starts bun in no other way", () => {
    const starts = readdirSync(SCRIPTS).flatMap((script) => readFileSync(join(SCRIPTS, script), "utf8").split("\n")
      .filter((line) => !line.trimStart().startsWith("#") && /\bbun (?:["'-]|\$\{?CLAUDE)/.test(line))
      .map((line) => `${script}: ${line.trim()}`));
    expect(starts.length).toBeGreaterThan(0);
    expect(starts.filter((line) => !line.includes(`${SESSION_DIRECTORY_VARIABLE}="$PWD" `) || !line.includes('bun --cwd=/ "${CLAUDE_PLUGIN_ROOT}/'))).toEqual([]);
  });
});
