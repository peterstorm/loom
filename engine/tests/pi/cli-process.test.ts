import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cliEnvironment, runCliProcess, type CliProcessRequest } from "../../../pi/cli-process";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";

const CLI_PROCESS = fileURLToPath(new URL("../../../pi/cli-process.ts", import.meta.url));
const AMPLE = { firstAnswerMs: 20_000, silenceMs: 20_000, totalMs: 20_000 };
let dir: string;
beforeEach(() => { dir = canonicalTempDir("loom-cli-process-"); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const run = (script: string, request: Partial<CliProcessRequest> = {}) =>
  runCliProcess({ command: process.execPath, args: ["-e", script], cwd: dir, env: process.env, limits: AMPLE, onLine: () => true, ...request });

const isAlive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};
const waitUntil = async (holds: () => boolean): Promise<void> => {
  for (let turn = 0; turn < 200 && !holds(); turn += 1) await new Promise((next) => setTimeout(next, 25));
  expect(holds()).toBe(true);
};

describe("running a CLI worker's process", () => {
  it("hands over whole lines however the output is split, also a last one without a line end", async () => {
    const lines: string[] = [];
    const end = await run(`process.stdout.write("a\\nb"); setTimeout(() => process.stdout.write("é\\n\\nlast"), 60)`, { onLine: (line) => { lines.push(line); return true; } });
    expect(lines).toEqual(["a", "bé", "last"]);
    expect(end).toMatchObject({ exitCode: 0, stopped: null, spawnError: null, stdout: "a\nbé\n\nlast" });
  });

  it("gives the program its input, and survives one that never reads it", async () => {
    expect((await run(`process.stdin.pipe(process.stdout)`, { input: "hello" })).stdout).toBe("hello");
    expect((await run(`process.exit(3)`, { input: "x".repeat(1_000_000) })).exitCode).toBe(3);
  });

  it("reports a program that is not there", async () => {
    expect((await run("", { command: join(dir, "missing") })).spawnError).toContain("ENOENT");
  });

  it("stops one that never begins to answer, though it prints", async () => {
    const end = await run(`setInterval(() => console.log("retrying"), 20)`, { onLine: () => false, limits: { ...AMPLE, firstAnswerMs: 300 } });
    expect(end.stopped).toBe("unanswered");
  });

  it("stops one that goes quiet after it began, and one that never ends", async () => {
    expect((await run(`console.log("a"); setInterval(() => {}, 1000)`, { limits: { ...AMPLE, silenceMs: 200 } })).stopped).toBe("silent");
    expect((await run(`setInterval(() => console.log("a"), 20)`, { limits: { ...AMPLE, totalMs: 500 } })).stopped).toBe("deadline");
  });

  it("does not start for a caller that already gave up", async () => {
    const end = await run(`require("fs").writeFileSync("ran", "")`, { signal: AbortSignal.abort() });
    expect(end.stopped).toBe("aborted");
    expect(existsSync(join(dir, "ran"))).toBe(false);
  });

  it("leaves nothing of an aborted worker behind, not even a child that ignores the signal", async () => {
    const stop = new AbortController();
    const child = `process.on("SIGTERM", () => {}); require("fs").writeFileSync("pid", String(process.pid)); setInterval(() => {}, 1000)`;
    const ended = run(`require("child_process").spawn(process.execPath, ["-e", ${JSON.stringify(child)}], { stdio: "ignore" }); setInterval(() => {}, 1000)`, { signal: stop.signal });
    await waitUntil(() => existsSync(join(dir, "pid")) && readFileSync(join(dir, "pid"), "utf8") !== "");
    stop.abort();
    expect((await ended).stopped).toBe("aborted");
    const pid = Number(readFileSync(join(dir, "pid"), "utf8"));
    await waitUntil(() => !isAlive(pid));
  });

  it("ends with the program, though something that left its group still holds the output open", async () => {
    const left = `require("child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 15000)"], { stdio: ["ignore", "inherit", "inherit"], detached: true }).unref(); console.log("answer"); process.exit(0)`;
    const began = Date.now();
    expect(await run(left)).toMatchObject({ exitCode: 0, stopped: null, stdout: "answer\n" });
    expect(Date.now() - began).toBeLessThan(10_000);
  });

  it("does not leave a worker running when the parent process ends", async () => {
    const worker = `require("fs").writeFileSync("pid", String(process.pid)); setInterval(() => {}, 1000)`;
    const parent = join(dir, "parent.ts");
    writeFileSync(parent, `import { runCliProcess } from ${JSON.stringify(CLI_PROCESS)};
      import { existsSync } from "node:fs";
      void runCliProcess({ command: process.execPath, args: ["-e", ${JSON.stringify(worker)}], cwd: process.cwd(), env: process.env, limits: ${JSON.stringify(AMPLE)}, onLine: () => true });
      setInterval(() => { if (existsSync("pid")) process.exit(0); }, 20);`);
    expect(spawnSync("bun", [parent], { cwd: dir, encoding: "utf8", timeout: 15_000 })).toMatchObject({ status: 0 });
    const pid = Number(readFileSync(join(dir, "pid"), "utf8"));
    await waitUntil(() => !isAlive(pid));
  });
});

it("keeps the parent session, its harness and any other account out of the worker's environment", () => {
  const env = { PATH: "/bin", HOME: "/h", PI_CODING_AGENT: "1", LOOM_RUN_DIR: "/r", CLAUDECODE: "1", CLAUDE_CODE_ENTRYPOINT: "cli", ANTHROPIC_API_KEY: "k", ANTHROPIC_BASE_URL: "u", CLAUDE_CONFIG_DIR: "/c", PIP_INDEX: "i",
    GEMINI_API_KEY: "k", GOOGLE_API_KEY: "k", GOOGLE_APPLICATION_CREDENTIALS: "/k", GOOGLE_GENAI_USE_VERTEXAI: "1" };
  expect(Object.keys(cliEnvironment(env))).toEqual(["PATH", "HOME", "CLAUDE_CONFIG_DIR", "PIP_INDEX"]);
});
