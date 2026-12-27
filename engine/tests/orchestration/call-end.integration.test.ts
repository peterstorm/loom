/** Real engine calls ended by real signals while a real command runs (loom#544, ADR-0201). */

import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";

const TESTS = join(import.meta.dirname, "..");
const CLI = join(TESTS, "..", "src", "cli.ts");
const HOLDER = join(TESTS, "fixtures", "run-call-holder.ts");
const TIMEOUT_MS = 60_000;

/** Says its own pid and that of a child in `pids`, and stays; with `deaf`, both ignore SIGTERM. */
const STAYS = `import { spawn } from "node:child_process";
import { renameSync, writeFileSync } from "node:fs";
const deaf = process.argv.includes("deaf");
if (deaf) process.on("SIGTERM", () => {});
const child = spawn("sh", ["-c", deaf ? "trap '' TERM; sleep 60" : "sleep 60"], { stdio: "ignore" });
writeFileSync("pids.part", JSON.stringify([process.pid, child.pid]));
renameSync("pids.part", process.env.PIDS ?? "pids");
setInterval(() => {}, 1000);
`;

let root = "";
let groups: number[] = [];
const engines: ChildProcess[] = [];

beforeEach(() => {
  root = canonicalTempDir("loom-call-end-");
  mkdirSync(join(root, "runs"));
  writeFileSync(join(root, "stays.mjs"), STAYS);
  writeFileSync(join(root, "ends.mjs"), "");
});
afterEach(() => {
  for (const engine of engines.splice(0)) engine.kill("SIGKILL");
  for (const group of groups.splice(0)) if (isRunning(-group)) process.kill(-group, "SIGKILL");
  rmSync(root, { recursive: true, force: true });
});

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** An engine process, what it says, and how it ended. */
function engine(command: string, args: readonly string[]) {
  const child = spawn(command, args, { cwd: root, env: { ...process.env, PIDS: join(root, "pids") }, stdio: ["ignore", "pipe", "pipe"] });
  engines.push(child);
  const said = { stdout: "", stderr: "" };
  child.stdout.on("data", (chunk) => { said.stdout += String(chunk); });
  child.stderr.on("data", (chunk) => { said.stderr += String(chunk); });
  return { child, said, ended: once(child, "close").then(([code, signal]) => ({ code, signal })) };
}

/** The pids of the command and its child, once they run. */
async function running(): Promise<readonly [number, number]> {
  while (!existsSync(join(root, "pids"))) await setTimeout(20);
  const [command, child] = JSON.parse(readFileSync(join(root, "pids"), "utf8"));
  groups.push(command);
  return [command, child];
}

const holder = (...args: readonly string[]) => engine("bun", [HOLDER, join(root, "runs"), "run.held", root, ...args]);
const record = (): string => join(root, "runs", "run.held", "call.json");
const lastLine = (signal: string) =>
  `{"kind":"call-ended-by-signal","signal":"${signal}","note":"the command it was running, if any, was ended too and decided nothing"}\n`;

describe("a call that has a run", () => {
  it.each([["SIGHUP", 129], ["SIGINT", 130], ["SIGTERM", 143]] as const)(
    "ends its command and that command's children on %s, gives the run back, and records nothing", async (signal, status) => {
      const { child, said, ended } = holder("node", "stays.mjs");
      const pids = await running();
      child.kill(signal);
      expect(await ended).toEqual({ code: status, signal: null });
      expect(pids.map(isRunning)).toEqual([false, false]);
      expect(existsSync(record())).toBe(false);
      expect(said).toEqual({ stdout: "", stderr: lastLine(signal) });
    }, TIMEOUT_MS);

  it("ends a command that ignores SIGTERM too, however often it is told to", async () => {
    const { child, said, ended } = holder("node", "stays.mjs", "deaf");
    const pids = await running();
    child.kill("SIGINT");
    await setTimeout(50);
    child.kill("SIGINT");
    child.kill("SIGTERM");
    expect(await ended).toEqual({ code: 130, signal: null });
    expect(pids.map(isRunning)).toEqual([false, false]);
    expect(said).toEqual({ stdout: "", stderr: lastLine("SIGINT") });
  }, TIMEOUT_MS);

  it("ends as it should when nobody reads its stderr any more", async () => {
    const { child, ended } = holder("node", "stays.mjs");
    const pids = await running();
    child.stderr.destroy();
    child.kill("SIGHUP");
    expect(await ended).toEqual({ code: 129, signal: null });
    expect(isRunning(-pids[0])).toBe(false);
    expect(existsSync(record())).toBe(false);
  }, TIMEOUT_MS);

  it.runIf(process.platform === "linux")("goes on after a SIGHUP it was started to ignore", async () => {
    const { child, ended } = engine("sh", ["-c", 'trap "" HUP; exec bun "$@"', "sh", HOLDER, join(root, "runs"), "run.held", root, "node", "stays.mjs"]);
    const pids = await running();
    child.kill("SIGHUP");
    await setTimeout(300);
    expect(pids.map(isRunning)).toEqual([true, true]);
    child.kill("SIGTERM");
    expect(await ended).toEqual({ code: 143, signal: null });
  }, TIMEOUT_MS);

  it.runIf(process.platform === "linux")("leaves its command on record when it is killed outright, and the next call waits until that is gone", async () => {
    const { child, ended } = holder("node", "stays.mjs");
    const pids = await running();
    child.kill("SIGKILL");
    expect(await ended).toEqual({ code: null, signal: "SIGKILL" });
    expect(pids.map(isRunning)).toEqual([true, true]);

    const refused = holder("node", "ends.mjs");
    expect(await refused.ended).toEqual({ code: 1, signal: null });
    expect(refused.said.stdout).toBe("");
    expect(refused.said.stderr).toContain(`a command of this run still runs in process group ${pids[0]}; \`kill -- -${pids[0]}\` ends it`);
    expect(pids.map(isRunning)).toEqual([true, true]);

    process.kill(-pids[0], "SIGKILL");
    while (isRunning(-pids[0])) await setTimeout(20);
    const next = holder("node", "ends.mjs");
    expect(await next.ended).toEqual({ code: 0, signal: null });
    expect(next.said.stdout).toBe("recorded\n");
    expect(JSON.parse(next.said.stderr)).toMatchObject({ kind: "run-call-taken-over", note: "that call ended without giving the run back" });
  }, TIMEOUT_MS);
});

describe("a call of the CLI that has no run", () => {
  it("ends the command it runs in an isolated copy, and removes the copy", async () => {
    const report = ".loom/completion-reports/affected.junit.xml";
    const files = {
      ".gitignore": ".loom/completion-reports/\npids*\nruns\n",
      ".loom/verification-manifest.json": JSON.stringify({
        schemaVersion: 2, kind: "loom-verification-manifest", checks: [], testFileSuffixes: [".test.mjs"],
        affectedRunner: { executable: "node", args: ["runner.mjs", "{files}"], cwd: ".", timeoutMs: 60_000, report: { kind: "required-file", path: report } },
      }),
      // Passes in the repository itself, and stays in the isolated copy that the mutants run in.
      "runner.mjs": `import { mkdirSync, writeFileSync } from "node:fs";
if (process.cwd() !== ${JSON.stringify(root)}) await import("./stays.mjs");
else {
  mkdirSync(".loom/completion-reports", { recursive: true });
  writeFileSync("${report}", '<testsuites><testsuite name="s" tests="1"><testcase classname="a.test.mjs" name="a"/></testsuite></testsuites>');
}
`,
      "a.mjs": "export const a = (n) => n;\n",
      "a.test.mjs": "",
    };
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    }
    const git = (...args: string[]): string => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" });
    git("init", "-q", "-b", "main");
    git("add", "-A");
    git("-c", "user.email=loom-tests@example.invalid", "-c", "user.name=Loom Tests", "commit", "-qm", "base");
    writeFileSync(join(root, "a.mjs"), "export const a = (n) => {\n  if (n <= 0) throw new RangeError();\n  return n;\n};\n");

    const { child, said, ended } = engine("bun", [CLI, "helper", "change-check"]);
    const pids = await running();
    expect(git("worktree", "list", "--porcelain").match(/^worktree /gmu)).toHaveLength(2);
    child.kill("SIGTERM");
    expect(await ended).toEqual({ code: 143, signal: null });
    expect(pids.map(isRunning)).toEqual([false, false]);
    expect(git("worktree", "list", "--porcelain").match(/^worktree /gmu)).toHaveLength(1);
    expect(said).toEqual({ stdout: "", stderr: lastLine("SIGTERM") });
  }, TIMEOUT_MS);
});
