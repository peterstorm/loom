/**
 * No hook lets bun load the configuration of the repository its session is in, be
 * it for the engine or for what the engine itself starts with bun (ADR-0229). It
 * runs what a bunfig.toml in its directory preloads and loads the `.env` there, and
 * a hook's directory is that repository, which may be a stranger's. So each hook
 * script starts bun in `/` and names the session's directory, which the launcher
 * enters before it chooses an engine.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { BUN_IN_ROOT, ROOT_START } from "../../src/core/bun-root-start";
import { SESSION_DIRECTORY_VARIABLE } from "../../src/session-directory";
import { LOOM_COMMANDS, LOOM_PACKAGE_ROOT } from "../../src/utils/loom-package-root";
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
function subagentState(name: string): string {
  const directory = join(temp, `subagents-${name}`);
  mkdirSync(directory);
  for (const file of ["s.machine", "s.stop-check-note.json"]) writeFileSync(join(directory, file), "{}");
  return directory;
}
const subagents = subagentState("shared");
const graph = join(temp, "graph.json");
writeFileSync(graph, "{}");
const CALL = JSON.stringify({
  session_id: "s", agent_id: "a1", cwd: `${repository}/.claude/worktrees/agent-a1`, tool_name: "Bash", tool_input: { command: "ls", file_path: "/x/a.ts" },
});

type Run = Readonly<{ input?: string; env?: Readonly<Record<string, string>> }>;
const runInRepository = (command: string, args: readonly string[], { input = CALL, env = {} }: Run = {}) => spawnSync(command, args, {
  cwd: repository, encoding: "utf8", input,
  env: { PATH: process.env.PATH, HOME: process.env.HOME, CLAUDE_PLUGIN_ROOT: plugin, LOOM_STATE_PATH: graph, LOOM_SUBAGENT_DIR: subagents, ...env },
});

/** A bun that writes down that it was started. */
const bin = join(temp, "bin");
mkdirSync(bin);
const commandPath = (name: string): string => spawnSync("bash", ["-c", `command -v ${name}`], { encoding: "utf8" }).stdout.trim();
writeFileSync(join(bin, "bun"), `#!${commandPath("bash")}\necho "$*" >> '${started}'\nexec '${commandPath("bun")}' "$@"\n`);
chmodSync(join(bin, "bun"), 0o755);

/** The engine under test instead of the one that only writes down its start, with subagent state it may change. */
const realEngine = (name: string) => ({
  CLAUDE_PLUGIN_ROOT: LOOM_PACKAGE_ROOT, LOOM_SUBAGENT_DIR: subagentState(name), PATH: `${bin}:${process.env.PATH}`,
});

/** The lines of a script that start bun otherwise than every hook must. */
const SAYS = /^\s*(?:#|LOOM_WHY=)/;
/** A line that prints, without the text it prints. */
const run = (line: string): string => /^\s*(?:echo|debug_log)\b/.test(line) ? line.replaceAll(/"[^"]*"|'[^']*'/g, "") : line;
const START = `${SESSION_DIRECTORY_VARIABLE}="$(pwd -P)"`;
const bunLines = (script: string): readonly string[] =>
  script.split("\n").filter((line) => !SAYS.test(line) && /\bbun\b/.test(run(line).replaceAll("command -v bun", "")));
const PERMITTED_BUN_ENTRYPOINTS = [
  'bun --cwd=/ "${CLAUDE_PLUGIN_ROOT}/engine/src/cli.ts"',
  'bun --cwd=/ "$LOOM_ROOT/engine/src/agy-hook.ts"',
] as const;
const otherStarts = (script: string): readonly string[] =>
  bunLines(script).filter(
    (line) => !line.includes(`${START} `) || !PERMITTED_BUN_ENTRYPOINTS.some((entrypoint) => line.includes(entrypoint)),
  );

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

  it.each(WIRED)("%s runs nothing of the repository with the real engine either, which works there", (script) => {
    const { stderr } = runInRepository("bash", [join(SCRIPTS, script)], { env: realEngine(script) });
    expect(readFileSync(started, "utf8")).toContain("--cwd=/ ");
    expect(stderr).not.toMatch(/cannot be entered|reached no verdict|Cannot find module/);
    expect(existsSync(ran)).toBe(false);
  });

  it("agy-hook.sh runs nothing of the repository when invoked from it", () => {
    const { status, stdout, stderr } = runInRepository("bash", [join(SCRIPTS, "agy-hook.sh"), "pre-tool-use"], {
      input: JSON.stringify({
        conversationId: "c1",
        cwd: repository,
        transcriptPath: join(temp, "missing.jsonl"),
        toolCall: { name: "read_file", args: { Path: join(repository, "a.ts") } },
      }),
      env: { ...realEngine("agy-hook"), XDG_STATE_HOME: join(temp, "agy-state") },
    });
    expect(status, stderr).toBe(0);
    expect(JSON.parse(stdout)).toEqual({});
    expect(readFileSync(started, "utf8")).toContain("--cwd=/ ");
    expect(existsSync(ran)).toBe(false);
  });

  it("starts bun in no other way", () => {
    const texts = readdirSync(SCRIPTS).map((script) => readFileSync(join(SCRIPTS, script), "utf8"));
    expect(texts.flatMap(bunLines).length).toBeGreaterThan(0);
    expect(texts.flatMap(otherStarts)).toEqual([]);
  });

  it.each(['exec bun "${CLAUDE_PLUGIN_ROOT}/engine/src/cli.ts" a b', "bun run x.ts", "  exec bun $ENGINE", "cat | bun ./x.ts", 'echo "$stdin" | bun x.ts', `${START} bun x.ts`])(
    "and %j would be another way", (line) => { expect(otherStarts(line)).toEqual([line]); });
});

describe("a command that is typed in the repository", () => {
  const script = (name: string): string => `${BUN_IN_ROOT} '${join(LOOM_PACKAGE_ROOT, "scripts", name)}'`;
  // Without `--norc`, a bash whose input is a socket reads the machine's start-up files, which may set PATH.
  const typed = (command: string) => runInRepository("bash", ["--norc", "-c", command], { env: realEngine(`typed-${typedRuns++}`) });
  let typedRuns = 0;

  it("the trap works for it too: without the start, it runs the repository's code", () => {
    typed(LOOM_COMMANDS.mutationCheck("T1").replace(` ${ROOT_START}`, ""));
    expect(existsSync(ran)).toBe(true);
  });

  it.each([
    ["the CLI", LOOM_COMMANDS.mutationCheck("T1")],
    ["the project lint", `${script("lint-project.ts")} --help`],
    ["the ledger reader", `${script("ledger-epoch.ts")} --session s`],
    ["the packet reader", `${script("read-context-packet.ts")} --packet /absent.json`],
    ["the section reader", `${script("read-context-section.ts")} --packet /absent.json`],
  ])("%s runs nothing of it", (_name, command) => {
    const { stderr } = typed(command);
    expect(readFileSync(started, "utf8")).toContain("--cwd=/ ");
    expect(stderr).not.toMatch(/cannot be entered|Module not found|Cannot find module/);
    expect(existsSync(ran)).toBe(false);
  });

  it("the project lint works on the repository, not on /", () => {
    writeFileSync(join(repository, "lint-me.ts"), "export const a = 1;\n");
    const { stdout, stderr, status } = typed(`${script("lint-project.ts")} lint-me.ts`);
    expect({ status, linted: /Linting 1 files/.test(stdout) }, stderr).toEqual({ status: 0, linted: true });
  });
});

it("a type check after an edit runs nothing of the repository, and names its files as before", () => {
  mkdirSync(join(repository, "node_modules"));
  symlinkSync(join(LOOM_PACKAGE_ROOT, "engine/node_modules/typescript"), join(repository, "node_modules/typescript"), "dir");
  writeFileSync(join(repository, "tsconfig.json"), JSON.stringify({ compilerOptions: { strict: true, types: [], noEmit: true }, include: ["src"] }));
  mkdirSync(join(repository, "src"));
  const edited = join(repository, "src/a.ts");
  writeFileSync(edited, "export const a: number = 'x';\n");
  const checked = runInRepository("bash", [join(SCRIPTS, "type-diagnostics.sh")], {
    input: JSON.stringify({ session_id: "s", cwd: repository, tool_name: "Edit", tool_input: { file_path: edited } }),
    env: { ...realEngine("type-check"), LOOM_TYPE_DIAGNOSTICS_CACHE: join(temp, "type-check-cache") },
  });
  expect(checked.stdout).toContain("\\nsrc/a.ts\\n  1:14 TS2322");
  expect(existsSync(ran)).toBe(false);

  const asked = spawnSync("bun", ["--cwd=/", "-e", `
    process.chdir(${JSON.stringify(repository)});
    const { askTsc, locateTypeCheckProject } = await import(${JSON.stringify(join(LOOM_PACKAGE_ROOT, "engine/src/handlers/type-diagnostics-runner.ts"))});
    console.log(await askTsc(locateTypeCheckProject(${JSON.stringify(edited)}).value, "--listFilesOnly"));
  `], { encoding: "utf8" });
  expect(asked.stdout).toContain(`${edited}\n`);
  expect(existsSync(ran)).toBe(false);
}, 60_000);

it("a guard refuses in a directory that has been removed, whatever directory the environment names", () => {
  const removed = join(temp, "removed");
  mkdirSync(removed);
  const { status, stderr } = spawnSync("bash", ["-c", 'cd "$1" && rmdir "$1" && PWD=/ exec bash "$2"', "-", removed, join(SCRIPTS, "rules-gate.sh")], {
    encoding: "utf8", input: CALL, env: { HOME: process.env.HOME, ...realEngine("removed") },
  });
  expect(status).toBe(2);
  // Some shells find no bun from there; in the others the launcher refuses to enter.
  expect(stderr).toMatch(/\[loom\] rules-gate (?:cannot run|reached no verdict)/);
});
