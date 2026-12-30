/**
 * A guard that dies refuses the call it was asked about (ADR-0226). Claude Code
 * lets a call through on every hook status but 2, so each blocking PreToolUse
 * script is run here for real, with a `bun` that dies in the ways an engine can.
 * One environment brings every script as far as its engine: a State File, a
 * machine binding, and a call of a subagent in a worktree of its own.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { FAIL_CLOSED_ROUTES } from "../../src/handler-routes";
import { LOOM_PACKAGE_ROOT } from "../../src/utils/loom-package-root";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";

const SCRIPTS = join(LOOM_PACKAGE_ROOT, "hooks/scripts");
const HELPER = "guard-verdict.sh";
const temp = canonicalTempDir("loom-dead-guard-");
afterAll(() => rmSync(temp, { recursive: true, force: true }));

const hookSchema = z.object({ command: z.string(), timeout: z.number().optional(), onFailure: z.string().optional() });
const entriesSchema = z.array(z.object({ hooks: z.array(hookSchema) }));
const hooksSchema = z.object({ hooks: z.object({ PreToolUse: entriesSchema, PostToolUse: entriesSchema }) });
const EVENTS = hooksSchema.parse(JSON.parse(readFileSync(join(LOOM_PACKAGE_ROOT, "hooks/hooks.json"), "utf8"))).hooks;
const wiredOn = (event: keyof typeof EVENTS) => EVENTS[event].flatMap(({ hooks }) => hooks).map((hook) => ({ ...hook, script: basename(hook.command) }));
const WIRED = wiredOn("PreToolUse");

/** Fails open by decision: stop judges the order it guards (ADR-0124). */
const FAILS_OPEN = "guard-red-then-green.sh";
const GUARDS = [...new Set(WIRED.map(({ script }) => script))].filter((script) => script !== FAILS_OPEN);
const nameOf = (script: string): string => basename(script, ".sh");

let made = 0;
function directory(): string {
  made += 1;
  const path = join(temp, String(made));
  mkdirSync(path);
  return path;
}

const subagents = directory();
writeFileSync(join(subagents, "s.machine"), "");
const graph = join(directory(), "graph.json");
writeFileSync(graph, "{}");

/** A directory whose `bun` is this shell text. */
function bunThat(body: string): string {
  const bin = directory();
  writeFileSync(join(bin, "bun"), `#!/usr/bin/env bash\n${body}\n`);
  chmodSync(join(bin, "bun"), 0o755);
  return bin;
}

/** An engine that refuses, beside a `cat` and an `ls` that are killed. */
function withoutItsTools(): string {
  const bin = bunThat("exit 2");
  for (const tool of ["cat", "ls"]) copyFileSync(join(bunThat("exit 137"), "bun"), join(bin, tool));
  return bin;
}
const NO_GRAPH = { LOOM_STATE_PATH: join(temp, "none.json") };

const CALL = JSON.stringify({
  session_id: "s", agent_id: "a1", cwd: "/repo/.claude/worktrees/agent-a1", tool_name: "Bash", tool_input: { command: "ls 'é' \\n" },
});

type Run = Readonly<{ bin?: string; input?: string; scripts?: string; env?: Readonly<Record<string, string>> }>;

function run(script: string, { bin, input = CALL, scripts = SCRIPTS, env = {} }: Run) {
  const { status, stdout, stderr } = spawnSync("bash", [join(scripts, script)], {
    cwd: temp, encoding: "utf8", input, timeout: 15_000, killSignal: "SIGKILL",
    env: {
      PATH: bin === undefined ? process.env.PATH : `${bin}:${process.env.PATH}`, HOME: process.env.HOME,
      CLAUDE_PLUGIN_ROOT: temp, LOOM_STATE_PATH: graph, LOOM_SUBAGENT_DIR: subagents, ...env,
    },
  });
  return { status, stdout, stderr };
}

const refusal = (script: string, why: string) => ({
  status: 2, stdout: "", stderr: expect.stringContaining(`[loom] ${nameOf(script)} reached no verdict: ${why}`),
});

const DEATHS: readonly (readonly [string, string, string])[] = [
  ["is killed", "kill -KILL $$", "it was killed (signal 9)"],
  ["reports that its own child was killed", "exit 137", "it was killed (signal 9)"],
  ["aborts", "exit 134", "it was ended by signal 6"],
  ["fails", "echo 'error: Cannot find module' >&2; exit 1", "it ended with status 1"],
  ["prints something that is no answer", "echo Segmentation fault", "it printed something that is no answer"],
  ["prints half an answer", "printf '{\"hookSpecificOutput\":'", "it printed something that is no answer"],
];

describe.each(GUARDS)("%s", (script) => {
  it.each(DEATHS)("refuses the call when its engine %s", (_how, body, why) => {
    expect(run(script, { bin: bunThat(body) })).toEqual(refusal(script, why));
  });

  it("refuses the call when its engine does not finish within the limit", () => {
    expect(run(script, { bin: bunThat("sleep 5"), env: { LOOM_GUARD_LIMIT_SECONDS: "1" } }))
      .toEqual(refusal(script, "it did not finish within 1 seconds"));
  });

  it("allows, answers and refuses as its engine does, which reads the call unchanged", () => {
    const heard = join(directory(), "heard");
    const hearing = (then: string) => run(script, { bin: bunThat(`cat > '${heard}'; echo "$2 $3" >> '${heard}.route'; ${then}`) });
    expect(hearing("exit 0")).toEqual({ status: 0, stdout: "", stderr: "" });
    expect(readFileSync(heard, "utf8")).toBe(CALL);
    expect(readFileSync(`${heard}.route`, "utf8")).toBe(`pre-tool-use ${nameOf(script)}\n`);
    expect(hearing("echo '{\"systemMessage\":\"a\\nb\"}'; echo note >&2")).toEqual({ status: 0, stdout: "{\"systemMessage\":\"a\\nb\"}\n", stderr: "note\n" });
    expect(hearing("echo 'BLOCKED: no' >&2; exit 2")).toEqual({ status: 2, stdout: "", stderr: "BLOCKED: no\n" });
  });

  it("does not take a killed command of its own for a reason to ask no engine", () => {
    expect(run(script, { bin: withoutItsTools() })).toMatchObject({ status: 2 });
  });

  it("refuses the call when there is no runtime to ask", () => {
    const bin = directory();
    for (const tool of ["bash", "cat", "ls"]) {
      symlinkSync(spawnSync("bash", ["-c", `command -v ${tool}`], { encoding: "utf8" }).stdout.trim(), join(bin, tool));
    }
    expect(run(script, { env: { PATH: bin } })).toMatchObject({ status: 2, stderr: expect.stringContaining(`${nameOf(script)} cannot run (bun not found)`) });
    expect(run(script, { env: { CLAUDE_PLUGIN_ROOT: "" } })).toMatchObject({ status: 2, stderr: expect.stringContaining(`${nameOf(script)} cannot run (CLAUDE_PLUGIN_ROOT unset)`) });
  });

  it("refuses the call when it cannot load the helper", () => {
    const scripts = directory();
    copyFileSync(join(SCRIPTS, script), join(scripts, script));
    expect(run(script, { scripts, bin: bunThat("exit 0") })).toMatchObject({ status: 2 });
  });
});

it.each(["guard-state-file.sh", "validate-task-execution.sh"])("%s does not take one for such a reason without a State File either", (script) => {
  expect(run(script, { bin: withoutItsTools(), env: NO_GRAPH })).toMatchObject({ status: 2 });
});

it.each(["guard-state-file.sh", "enforce-phase-tools.sh"])("%s asks its engine about a machine binding that is a broken link", (script) => {
  const linked = directory();
  symlinkSync(join(linked, "gone"), join(linked, "s.machine"));
  expect(run(script, { bin: bunThat("exit 2"), env: { ...NO_GRAPH, LOOM_SUBAGENT_DIR: linked } })).toMatchObject({ status: 2 });
});

it("reads the whole call before it refuses for want of a runtime, so Claude Code's write of it does not fail", () => {
  const { error, status } = spawnSync("bash", [join(SCRIPTS, "rules-gate.sh")], { input: "x".repeat(1 << 20), env: { PATH: process.env.PATH } });
  expect({ error, status }).toEqual({ error: undefined, status: 2 });
});

it("runs the whole gate on a spawn marker without a State File, and refuses when that dies", () => {
  const marked = { input: JSON.stringify({ tool_name: "Agent", tool_input: { prompt: "LOOM_REVIEW_REQUEST: r1" } }), env: NO_GRAPH };
  expect(run("validate-task-execution.sh", { ...marked, bin: bunThat("[ \"$3\" = validate-task-execution ] && cat") })).toEqual({ status: 0, stdout: `${marked.input}\n`, stderr: "" });
  expect(run("validate-task-execution.sh", { ...marked, bin: bunThat("exit 137") })).toEqual(refusal("validate-task-execution.sh", "it was killed"));
});

it("does not wait for what a dead engine left running", () => {
  const started = performance.now();
  expect(run("rules-gate.sh", { bin: bunThat("sleep 6 & exit 1") })).toEqual(refusal("rules-gate.sh", "it ended with status 1"));
  expect(performance.now() - started).toBeLessThan(5_000);
});

it("takes status 2 for a refusal whatever else its engine printed", () => {
  expect(run("rules-gate.sh", { bin: bunThat("echo half; echo no >&2; exit 2") })).toEqual({ status: 2, stdout: "half\n", stderr: "no\n" });
});

describe("a guard whose engine does not finish", () => {
  const within = (seconds: string) => ({ LOOM_GUARD_LIMIT_SECONDS: seconds });

  it("is asked to end first, so that it can end what it runs", () => {
    const asked = join(directory(), "asked");
    expect(run("rules-gate.sh", { bin: bunThat(`trap 'echo asked > "${asked}"; exit 0' TERM; for _ in {1..80}; do sleep 0.1; done`), env: within("1") }))
      .toEqual(refusal("rules-gate.sh", "it did not finish within 1 seconds"));
    expect(readFileSync(asked, "utf8")).toBe("asked\n");
  });

  it("is ended even when it ignores the request to end", () => {
    const started = performance.now();
    expect(run("rules-gate.sh", { bin: bunThat(`trap '' TERM; for _ in {1..80}; do sleep 0.1; done`), env: within("1") }))
      .toEqual(refusal("rules-gate.sh", "it did not finish within 1 seconds"));
    expect(performance.now() - started).toBeLessThan(6_000);
  });

  it.each(["", "0", "soon", "-1", "1.5"])("keeps the default limit when the configured one is %j", (limit) => {
    expect(run("rules-gate.sh", { bin: bunThat("sleep 1.2"), env: within(limit) })).toEqual({ status: 0, stdout: "", stderr: "" });
  });
});

it("tells the agent what to do, and where the user finds the way out", () => {
  const { stderr } = run("guard-state-file.sh", { bin: bunThat("exit 137") });
  expect(stderr).toContain("Make the call again");
  expect(stderr).toContain("tell the user");
  const [, file, heading] = /\((docs\/\S+), "([^"]+)"\)/u.exec(stderr) ?? [];
  expect(readFileSync(join(LOOM_PACKAGE_ROOT, file), "utf8")).toContain(`\n## ${heading}\n`);
});

it("refuses when a real engine throws before it can answer, or is killed", () => {
  const root = directory();
  mkdirSync(join(root, "engine/src"), { recursive: true });
  for (const [body, why] of [["throw new Error('broken');", "it ended with status 1"], ["process.kill(process.pid, 'SIGKILL');", "it was killed (signal 9)"]]) {
    writeFileSync(join(root, "engine/src/cli.ts"), body);
    expect(run("guard-state-file.sh", { env: { CLAUDE_PLUGIN_ROOT: root } })).toEqual(refusal("guard-state-file.sh", why));
  }
});

describe("the route that only adds an answer format (ADR-0214)", () => {
  const spawn = JSON.stringify({ tool_name: "Agent", tool_input: { subagent_type: "loom:security-hunter-agent" } });
  const adding = (body: string, env: Readonly<Record<string, string>> = {}) =>
    run("validate-task-execution.sh", { bin: bunThat(body), input: spawn, env: { ...NO_GRAPH, ...env } });

  it("passes on what its engine adds", () => {
    expect(adding("[ \"$3\" = state-answer-format ] && cat")).toEqual({ status: 0, stdout: `${spawn}\n`, stderr: "" });
    expect(adding("exit 0")).toEqual({ status: 0, stdout: "", stderr: "" });
  });

  it.each([["dies", "exit 137", {}], ["does not finish", "sleep 5", { LOOM_GUARD_LIMIT_SECONDS: "1" }]])("lets the spawn go ahead and says so when its engine %s", (_how, body, env) => {
    const { status, stdout } = adding(body, env);
    expect(status).toBe(0);
    expect(JSON.parse(stdout)).toEqual({ systemMessage: expect.stringContaining("goes ahead without") });
  });
});

describe("lint-file.sh, which runs once the edit is on disk", () => {
  const LINT = "lint-file.sh";

  it.each([...DEATHS, ["does not finish within its own limit", "sleep 9", "it did not finish within 5 seconds"] as const])(
    "tells the model that nothing linted the edit when its engine %s", (_how, body, why) => {
      const { status, stdout, stderr } = run(LINT, { bin: bunThat(body) });
      expect({ status, stdout, stderr }).toEqual(refusal(LINT, why));
      expect(stderr).toContain("The edit is on disk");
      expect(stderr).not.toContain("Make the call again");
    });

  it("answers as its engine does", () => {
    expect(run(LINT, { bin: bunThat("[ \"$2 $3\" = 'post-tool-use lint-file' ] && cat") })).toEqual({ status: 0, stdout: `${CALL}\n`, stderr: "" });
    expect(run(LINT, { bin: bunThat("echo violation >&2; exit 2") })).toEqual({ status: 2, stdout: "", stderr: "violation\n" });
  });

  it("says so when there is no runtime, or no helper", () => {
    expect(run(LINT, { env: { CLAUDE_PLUGIN_ROOT: "" } })).toMatchObject({ status: 2, stderr: expect.stringContaining("lint-file cannot run (CLAUDE_PLUGIN_ROOT unset)") });
    const scripts = directory();
    copyFileSync(join(SCRIPTS, LINT), join(scripts, LINT));
    expect(run(LINT, { scripts, bin: bunThat("exit 0") })).toMatchObject({ status: 2 });
  });

  it("is wired so that Claude Code tells the model when the script itself fails", () => {
    const wired = wiredOn("PostToolUse").filter(({ script }) => script === LINT);
    expect(wired.map(({ onFailure, timeout }) => ({ onFailure, timeout }))).toEqual(Array.from({ length: 3 }, () => ({ onFailure: "block", timeout: 30 })));
  });
});

describe("a plugin directory that is gone", () => {
  const gone = join(temp, "gone");

  // Which words the user then reads is Claude Code's to choose; that it refuses rests on this status.
  it.each([...new Set(WIRED.filter(({ script }) => script !== FAILS_OPEN).map(({ command }) => command))])("fails %s in a way that onFailure counts", (command) => {
    const { status, stderr } = spawnSync("bash", ["-c", command], { encoding: "utf8", input: CALL, env: { PATH: process.env.PATH, CLAUDE_PLUGIN_ROOT: gone } });
    expect(status).toBe(127);
    expect(stderr).toContain(gone);
  });

  it("is refused in the guard's own words while its script can still be read", () => {
    const { status, stderr } = run("rules-gate.sh", { env: { CLAUDE_PLUGIN_ROOT: gone } });
    expect(status).toBe(2);
    expect(stderr).toContain(join(gone, "engine/src/cli.ts"));
    expect(stderr).toContain("[loom] rules-gate reached no verdict: it ended with status 1");
  });
});

describe("hooks.json", () => {
  const guards = WIRED.filter(({ script }) => script !== FAILS_OPEN);

  it("names a guard for every route whose crash must block, and no other", () => {
    expect(GUARDS.map((script) => `pre-tool-use/${nameOf(script)}`).toSorted()).toEqual([...FAIL_CLOSED_ROUTES].toSorted());
  });

  it("has Claude Code refuse the call when a guard's script itself fails, but not when the fail-open guard's does", () => {
    expect(guards.filter(({ onFailure }) => onFailure !== "block")).toEqual([]);
    expect(WIRED.filter(({ script }) => script === FAILS_OPEN).map(({ onFailure }) => onFailure)).toEqual([undefined]);
  });

  it("gives every guard longer than the guard gives its engine, so the guard says what happened", () => {
    const helper = readFileSync(join(SCRIPTS, HELPER), "utf8");
    const [limit, grace] = [/^LOOM_GUARD_LIMIT=(\d+)$/mu, /^LOOM_GUARD_GRACE=(\d+)$/mu]
      .map((pattern) => Number(pattern.exec(helper)?.[1]));
    expect(guards.filter(({ timeout }) => !(timeout !== undefined && timeout >= limit + grace + 10))).toEqual([]);
  });
});
