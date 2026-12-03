/**
 * hooks/scripts/guard-red-then-green.sh, spawned for real: the only path
 * Claude Code runs the red-first guard (ADR-0124) through. It fails OPEN on
 * every path out of the shim, and it always drains stdin, so the harness's
 * write of a large payload never meets a closed pipe:
 *
 * - no machine binding anywhere: exit 0 with no engine spawn and no output;
 * - a binding, with the runtime: the engine's PreToolUse route, handed the
 *   payload unchanged;
 * - a binding, without the runtime (CLAUDE_PLUGIN_ROOT unset, or bun off
 *   PATH): exit 0 with a stderr line naming why the call went unjudged.
 *
 * The plugin root is a stub whose cli.ts echoes its arguments and stdin, so
 * these tests pin exactly when the shim pays for a bun spawn. hooks.json must
 * list the shim on the PreToolUse matcher of every tool that mints a write.
 */

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { isRecord } from "../../../src/core/plain-record";

const BASH = spawnSync("bash", ["-c", "command -v bash"], { encoding: "utf-8" }).stdout.trim();
const PLUGIN = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
const SHIM = join(PLUGIN, "hooks", "scripts", "guard-red-then-green.sh");

const temporary: string[] = [];
afterEach(() => temporary.splice(0).forEach((path) => rmSync(path, { recursive: true, force: true })));

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temporary.push(dir);
  return dir;
}

/** A plugin root whose engine entry echoes its arguments and the stdin it received. */
function stubPluginRoot(): string {
  const root = tempDir("loom-rtg-shim-root-");
  mkdirSync(join(root, "engine", "src"), { recursive: true });
  writeFileSync(
    join(root, "engine", "src", "cli.ts"),
    "const stdin = await Bun.stdin.text();\nconsole.log(JSON.stringify({ reached: process.argv.slice(2), bytes: stdin.length }));\n",
  );
  return root;
}

/** A subagent directory, holding a machine binding when `bound`. */
function subagentDir(bound: boolean): string {
  const dir = tempDir("loom-rtg-shim-subagents-");
  if (bound) writeFileSync(join(dir, "session-1.machine"), "");
  return dir;
}

/** A PATH holding only what the shim needs besides bun. */
function pathWithoutBun(): string {
  const bin = tempDir("loom-rtg-shim-bin-");
  for (const tool of ["cat", "ls"]) {
    symlinkSync(spawnSync("bash", ["-c", `command -v ${tool}`], { encoding: "utf-8" }).stdout.trim(), join(bin, tool));
  }
  return bin;
}

/** A payload larger than a pipe buffer: a shim that exited without reading it would fail the write with EPIPE. */
const PAYLOAD = JSON.stringify({
  session_id: "session-1", tool_name: "Write", tool_input: { file_path: "src/a.ts", content: "x".repeat(1 << 20) },
});

function runShim(env: Readonly<Record<string, string | undefined>>) {
  const result = spawnSync(BASH, [SHIM], {
    input: PAYLOAD,
    encoding: "utf-8",
    env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env },
  });
  return { error: result.error?.message ?? null, status: result.status, stdout: result.stdout.trim(), stderr: result.stderr.trim() };
}

describe("guard-red-then-green.sh", () => {
  it("with no machine binding anywhere, exits 0 without spawning the engine, its stdin drained", () => {
    expect(runShim({ LOOM_SUBAGENT_DIR: subagentDir(false), CLAUDE_PLUGIN_ROOT: stubPluginRoot() }))
      .toEqual({ error: null, status: 0, stdout: "", stderr: "" });
  });

  it("with a binding, hands the payload to the engine's PreToolUse route unchanged", () => {
    const run = runShim({ LOOM_SUBAGENT_DIR: subagentDir(true), CLAUDE_PLUGIN_ROOT: stubPluginRoot() });
    expect(run.status).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({ reached: ["pre-tool-use", "guard-red-then-green"], bytes: PAYLOAD.length });
  });

  it("admits the call, saying why on stderr, when the plugin root is unset", () => {
    const run = runShim({ LOOM_SUBAGENT_DIR: subagentDir(true) });
    expect(run).toMatchObject({ error: null, status: 0, stdout: "" });
    expect(run.stderr).toMatch(/guard-red-then-green: runtime unavailable/);
  });

  it("admits the call, saying why on stderr, when bun is not on PATH", () => {
    const run = runShim({ LOOM_SUBAGENT_DIR: subagentDir(true), CLAUDE_PLUGIN_ROOT: stubPluginRoot(), PATH: pathWithoutBun() });
    expect(run).toMatchObject({ error: null, status: 0, stdout: "" });
    expect(run.stderr).toMatch(/guard-red-then-green: runtime unavailable/);
  });
});

describe("hooks.json registers the guard", () => {
  /** The commands hooks.json runs on PreToolUse, by matcher. */
  function preToolUseCommands(): ReadonlyMap<string, readonly string[]> {
    const raw: unknown = JSON.parse(readFileSync(join(PLUGIN, "hooks", "hooks.json"), "utf-8"));
    const hooks = isRecord(raw) && isRecord(raw.hooks) ? raw.hooks.PreToolUse : undefined;
    const entries = Array.isArray(hooks) ? hooks.filter(isRecord) : [];
    return new Map(entries.map((entry) => [
      String(entry.matcher),
      (Array.isArray(entry.hooks) ? entry.hooks.filter(isRecord) : []).map((hook) => String(hook.command)),
    ]));
  }

  it("on the PreToolUse matcher of every tool that mints a write, and on no other", () => {
    const command = "bash ${CLAUDE_PLUGIN_ROOT}/hooks/scripts/guard-red-then-green.sh";
    const matchers = [...preToolUseCommands()].filter(([, commands]) => commands.includes(command)).map(([matcher]) => matcher);
    expect(matchers).toEqual(["Edit|Write|MultiEdit|Bash"]);
  });
});
