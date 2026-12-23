/**
 * hooks/scripts/ready-attempt-worktree.sh, spawned for real (ADR-0167). Every
 * read of every session goes through it, so it starts the engine only for a
 * subagent in a worktree Claude Code made, and it fails closed for that one.
 * The plugin root is a stub whose cli.ts echoes its arguments and stdin.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LOOM_PACKAGE_ROOT } from "../../../src/utils/loom-package-root";
import { canonicalTempDir } from "../../fixtures/canonical-temp-dir";

const which = (tool: string): string => spawnSync("bash", ["-c", `command -v ${tool}`], { encoding: "utf-8" }).stdout.trim();
const BASH = which("bash");
const SHIM = join(LOOM_PACKAGE_ROOT, "hooks", "scripts", "ready-attempt-worktree.sh");

const temporary: string[] = [];
afterEach(() => temporary.splice(0).forEach((path) => rmSync(path, { recursive: true, force: true })));
function tempDir(): string {
  const dir = canonicalTempDir("loom-ready-shim-");
  temporary.push(dir);
  return dir;
}

function stubPluginRoot(): string {
  const root = tempDir();
  mkdirSync(join(root, "engine", "src"), { recursive: true });
  writeFileSync(
    join(root, "engine", "src", "cli.ts"),
    "const stdin = await Bun.stdin.text();\nconsole.log(JSON.stringify({ reached: process.argv.slice(2), stdin }));\nprocess.exit(2);\n",
  );
  return root;
}

/** A PATH holding only what the shim needs besides bun. */
function pathWithoutBun(): string {
  const bin = tempDir();
  symlinkSync(which("cat"), join(bin, "cat"));
  return bin;
}

const read = (fields: object): string => JSON.stringify({ session_id: "s", tool_name: "Read", tool_input: { file_path: "src/a.ts" }, ...fields });
const ISOLATED = read({ agent_id: "a1", cwd: "/repo/.claude/worktrees/agent-a1/src" });

function run(input: string, env: Readonly<Record<string, string>> = { CLAUDE_PLUGIN_ROOT: stubPluginRoot() }) {
  const { error, status, stdout, stderr } = spawnSync(BASH, [SHIM], { input, encoding: "utf-8", env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env } });
  return { error: error?.message ?? null, status, stdout: stdout.trim(), stderr: stderr.trim() };
}

describe("ready-attempt-worktree.sh", () => {
  it("starts nothing for a read of the session's own, or of a subagent elsewhere", () => {
    const large = "x".repeat(1 << 20);
    for (const payload of [read({ cwd: "/repo/.claude/worktrees/agent-a1" }), read({ agent_id: "a1", cwd: "/repo" }), read({ cwd: "/repo", large })]) {
      expect(run(payload)).toEqual({ error: null, status: 0, stdout: "", stderr: "" });
    }
  });

  it("hands an isolated agent's read to the engine unchanged, and answers with its verdict", () => {
    const { status, stdout } = run(ISOLATED);
    expect(status).toBe(2);
    expect(JSON.parse(stdout)).toEqual({ reached: ["pre-tool-use", "ready-attempt-worktree"], stdin: ISOLATED });
  });

  it("knows the worktree by a Windows path too", () => {
    expect(run(read({ agent_id: "a1", cwd: "C:\\repo\\.claude\\worktrees\\agent-a1" })).status).toBe(2);
  });

  it("blocks that read, saying why, when the engine cannot run", () => {
    expect(run(ISOLATED, {})).toMatchObject({ status: 2, stderr: expect.stringContaining("CLAUDE_PLUGIN_ROOT unset") });
    expect(run(ISOLATED, { CLAUDE_PLUGIN_ROOT: stubPluginRoot(), PATH: pathWithoutBun() })).toMatchObject({ status: 2, stderr: expect.stringContaining("bun not found") });
  });

  it("is wired to the tools that read files, in one entry", () => {
    const { hooks } = JSON.parse(readFileSync(join(LOOM_PACKAGE_ROOT, "hooks", "hooks.json"), "utf-8")) as { hooks: { PreToolUse: { matcher: string; hooks: { command: string }[] }[] } };
    const wired = hooks.PreToolUse.filter((entry) => entry.hooks.some(({ command }) => command.includes("ready-attempt-worktree.sh")));
    expect(wired.map(({ matcher }) => matcher)).toEqual(["Read|Grep|Glob|LSP"]);
  });
});
