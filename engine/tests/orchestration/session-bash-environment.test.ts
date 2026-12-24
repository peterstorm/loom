/**
 * The session's own part of containment (ADR-0167): the start hook adds one
 * line to the file Claude Code sources before each command, and a spawn can
 * tell from what the hook left whether that line is there.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import hooks from "../../../hooks/hooks.json";
import { quoteShellArgument } from "../../src/core/shell-quoting";
import { isRecord } from "../../src/core/plain-record";
import { confineSessionShells, recordUnconfinedReport, sessionShellsFault, unconfinedReported } from "../../src/orchestration/session-bash-environment";
import { attemptNamed } from "../fixtures/attempt-code-root";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";
import { applyEnvOverlayUntilRestored } from "../fixtures/env-overlay";
import { sessionIdOf } from "../fixtures/machine-identities";

const PLUGIN_ROOT = resolve(import.meta.dirname, "../../..");
const HOOK = join(PLUGIN_ROOT, "hooks", "scripts", "confine-bash-session.sh");
const SCRIPT_LINE = `. ${quoteShellArgument(join(PLUGIN_ROOT, "hooks", "scripts", "confine-bash.sh"))}\n`;

let root: string;
let environment: string;
let restore: () => void;
beforeEach(() => {
  root = canonicalTempDir("loom-session-shells-");
  environment = join(root, "env.sh");
  restore = applyEnvOverlayUntilRestored({ LOOM_SUBAGENT_DIR: join(root, "subagents") });
});
afterEach(() => {
  restore();
  rmSync(root, { recursive: true, force: true });
});

const session = (sessionId = "s-1", pluginRoot: string | undefined = PLUGIN_ROOT) => ({ sessionId: sessionIdOf(sessionId), pluginRoot });

describe("the shells of a session", () => {
  it("read the script once the start hook has run, however often, after what their file held", () => {
    writeFileSync(environment, "export THEIRS=1\n");
    for (let time = 0; time < 2; time += 1) expect(confineSessionShells(session(), environment)).toBeNull();
    expect(readFileSync(environment, "utf8")).toBe(`export THEIRS=1\n${SCRIPT_LINE}`);
    expect(sessionShellsFault(session())).toBeNull();
  });

  it("read it on a line of its own when the file's last line is open", () => {
    writeFileSync(environment, "export THEIRS=1");
    expect(confineSessionShells(session(), environment)).toBeNull();
    expect(readFileSync(environment, "utf8")).toBe(`export THEIRS=1\n${SCRIPT_LINE}`);
  });

  it("read it from a plugin whose path a shell would take apart", () => {
    const plugin = join(root, "it's a $HOME");
    const script = join(plugin, "hooks", "scripts", "confine-bash.sh");
    mkdirSync(dirname(script), { recursive: true });
    writeFileSync(script, "echo read\n");
    expect(confineSessionShells(session("s-1", plugin), environment)).toBeNull();
    expect(spawnSync("bash", [environment], { encoding: "utf8" })).toMatchObject({ stdout: "read\n", stderr: "" });
  });

  it("are reported when the hook never ran, ran for another session, or its line is gone since", () => {
    expect(sessionShellsFault(session())).toContain("no record of this session's start hook");
    expect(confineSessionShells(session(), environment)).toBeNull();
    expect(sessionShellsFault(session("s-2"))).toContain("no record of this session's start hook");
    writeFileSync(environment, "export THEIRS=1\n");
    expect(sessionShellsFault(session())).toContain("does not name Loom's script");
    rmSync(environment);
    expect(sessionShellsFault(session())).toContain("does not name Loom's script");
  });

  it.each([
    ["Claude Code names no file", undefined, "named no environment file"],
    ["the file cannot be written", "/nowhere/at/all.sh", "ENOENT"],
  ])("are not confined when %s, and the hook says why, also after a start that worked", (_case, file, why) => {
    expect(confineSessionShells(session(), environment)).toBeNull();
    expect(confineSessionShells(session(), file)).toContain(why);
    expect(sessionShellsFault(session())).not.toBeNull();
  });

  it("are not confined by a plugin that is not there", () => {
    expect(confineSessionShells({ ...session(), pluginRoot: undefined }, environment)).toContain("CLAUDE_PLUGIN_ROOT");
    expect(sessionShellsFault({ ...session(), pluginRoot: undefined })).toContain("CLAUDE_PLUGIN_ROOT");
    expect(confineSessionShells(session("s-1", join(root, "gone")), environment)).toContain("ENOENT");
  });
});

describe("what a spawn told the operator", () => {
  const spawned = (session: string, digit: string) => ({ sessionId: sessionIdOf(session), attempt: attemptNamed(digit).authorityDigest });

  it("is kept for the attempt it was told about, and for no other of the session", () => {
    const [first, second, third] = [spawned("s-1", "a"), spawned("s-1", "b"), spawned("s-1", "c")];
    expect(unconfinedReported(first)).toBe(false);
    expect(recordUnconfinedReport(first, "no sandbox")).toBe("no sandbox");
    expect(recordUnconfinedReport(second, "no sandbox")).toBe("no sandbox");
    expect([first, second, third, spawned("s-2", "a")].map(unconfinedReported)).toEqual([true, true, false, false]);
  });

  it("says so when it cannot be kept, and is not taken as told when it cannot be read", () => {
    // A directory in the report's place can be neither written nor read as a file.
    mkdirSync(join(root, "subagents", "s-1.unconfined-report"), { recursive: true });
    expect(recordUnconfinedReport(spawned("s-1", "a"), "no sandbox")).toMatch(/^no sandbox \(.*EISDIR/);
    expect(() => unconfinedReported(spawned("s-1", "a"))).toThrow(/EISDIR/);
  });
});

describe("the SessionStart hook", () => {
  const start = (env: NodeJS.ProcessEnv, input = '{"session_id":"s-1"}') =>
    spawnSync("bash", [HOOK], { input, encoding: "utf8", env: { PATH: process.env.PATH, HOME: root, LOOM_SUBAGENT_DIR: join(root, "subagents"), ...env } });

  it("is registered for every way a session starts", () => {
    const everyStart = hooks.hooks.SessionStart.filter((entry) => !("matcher" in entry)).flatMap((entry) => entry.hooks.map(({ command }) => command));
    expect(everyStart).toContain("bash ${CLAUDE_PLUGIN_ROOT}/hooks/scripts/confine-bash-session.sh");
  });

  it("adds the line, and says nothing", () => {
    expect(start({ CLAUDE_PLUGIN_ROOT: PLUGIN_ROOT, CLAUDE_ENV_FILE: environment })).toMatchObject({ status: 0, stdout: "" });
    expect(readFileSync(environment, "utf8")).toBe(SCRIPT_LINE);
    expect(sessionShellsFault(session())).toBeNull();
  });

  it("tells the operator, where Claude Code shows it, that commands are not confined", () => {
    const messageOf = (env: NodeJS.ProcessEnv): unknown => {
      const { status, stdout } = start(env);
      expect(status).toBe(0);
      const output: unknown = JSON.parse(stdout);
      return isRecord(output) ? output.systemMessage : undefined;
    };
    expect(messageOf({ CLAUDE_PLUGIN_ROOT: PLUGIN_ROOT })).toMatch(/containment is off.*named no environment file/);
    expect(messageOf({ CLAUDE_ENV_FILE: environment })).toMatch(/not confined.*CLAUDE_PLUGIN_ROOT unset/);
    for (const [input, why] of [["{}", "no string session_id"], ["not JSON", "not JSON"], ["", "input is empty"], ['{"session_id":"../s"}', "cannot name session files"]] as const) {
      expect(start({ CLAUDE_PLUGIN_ROOT: PLUGIN_ROOT, CLAUDE_ENV_FILE: environment }, input), input).toMatchObject({ status: 0, stdout: expect.stringContaining(why) });
    }
    writeFileSync(environment, "");
    chmodSync(environment, 0o400);
    // Root writes any file.
    if (process.getuid?.() !== 0) expect(messageOf({ CLAUDE_PLUGIN_ROOT: PLUGIN_ROOT, CLAUDE_ENV_FILE: environment })).toMatch(/containment is off.*EACCES/);
  });
});
