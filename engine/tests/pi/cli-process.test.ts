import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cliEnvironment, planEnvironment, runCliProcess, type CliProcessRequest } from "../../../pi/cli-process";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";

const CLI_PROCESS = fileURLToPath(new URL("../../../pi/cli-process.ts", import.meta.url));
const AMPLE = { firstAnswerMs: 20_000, silenceMs: 20_000, totalMs: 20_000, finishMs: 20_000 };
let dir: string;
let testEnd: AbortController;
beforeEach(() => {
  dir = canonicalTempDir("loom-cli-process-");
  testEnd = new AbortController();
});
afterEach(() => {
  // A run that a failed test no longer waits for would go on, and print into the tests after it.
  testEnd.abort();
  rmSync(dir, { recursive: true, force: true });
});

const run = (script: string, request: Partial<CliProcessRequest> = {}) =>
  runCliProcess({ command: process.execPath, args: ["-e", script], cwd: dir, env: process.env, limits: AMPLE, onLine: () => "answering", signal: testEnd.signal, ...request });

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
    const end = await run(`process.stdout.write("a\\nb"); setTimeout(() => process.stdout.write("é\\n\\nlast"), 60)`, { onLine: (line) => { lines.push(line); return "answering"; } });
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
    const end = await run(`setInterval(() => console.log("retrying"), 20)`, { onLine: () => "nothing", limits: { ...AMPLE, firstAnswerMs: 300 } });
    expect(end.stopped).toBe("unanswered");
  });

  it("stops one that goes quiet after it began, and one that never ends", async () => {
    expect((await run(`console.log("a"); setInterval(() => {}, 1000)`, { limits: { ...AMPLE, silenceMs: 200 } })).stopped).toBe("silent");
    expect((await run(`setInterval(() => console.log("a"), 20)`, { limits: { ...AMPLE, totalMs: 500 } })).stopped).toBe("deadline");
  });

  it("counts a line that shows nothing for no sign of life, also after the model began", async () => {
    const script = `console.log("a"); setInterval(() => console.log("retrying"), 20)`;
    const end = await run(script, { onLine: (line) => line === "a" ? "answering" : "nothing", limits: { ...AMPLE, silenceMs: 400 } });
    expect(end.stopped).toBe("silent");
  });

  it("stops one that prints more than is kept, and keeps what came before", async () => {
    const end = await run(`const more = () => { while (process.stdout.write("x".repeat(99) + "\\n")); process.stdout.once("drain", more); }; more()`, { maxOutput: 300_000 });
    expect(end.stopped).toBe("overflow");
    expect(end.stdout.length).toBeGreaterThan(0);
    expect(end.stdout.length).toBeLessThanOrEqual(300_000);
  });

  it("lets one that prints without end still end work of its own, whose output it can go on writing", async () => {
    const script = `process.stdout.on("error", () => process.exit(9));
      const more = setInterval(() => console.log("x".repeat(9_999)), 1);
      process.on("SIGTERM", () => setTimeout(() => { clearInterval(more); process.exit(0); }, 500));`;
    expect(await run(script, { maxOutput: 300_000, endsItsOwn: true })).toMatchObject({ stopped: "overflow", exitCode: 0 });
  });

  it("keeps the start and the end of what a program complains about, however long that is", async () => {
    const { stderr } = await run(`process.stderr.write("the cause\\n" + "y".repeat(5_000_000) + "\\nthe last word\\n")`);
    expect(stderr.startsWith("the cause\n")).toBe(true);
    expect(stderr.endsWith("\nthe last word\n")).toBe(true);
    expect(stderr.length).toBeLessThan(1_000_000);
  });

  it("leaves no timer behind, whichever limit ended the run", async () => {
    const timers = () => process.getActiveResourcesInfo().filter((name) => name === "Timeout").length;
    const stopped = async () => (await run("setTimeout(() => {}, 60_000)", { limits: { ...AMPLE, firstAnswerMs: 300 } })).stopped;
    expect(await stopped()).toBe("unanswered");
    const afterOne = timers();
    expect(await stopped()).toBe("unanswered");
    expect(timers()).toBe(afterOne);
  });

  it("lets one go on that answered in time and never fell silent for long", async () => {
    const talking = `let n = 0; const t = setInterval(() => { console.log(n); if ((n += 1) === 30) clearInterval(t); }, 100)`;
    const end = await run(talking, { limits: { ...AMPLE, firstAnswerMs: 2_000, silenceMs: 2_000 } });
    expect([end.stopped, end.stdout.split("\n").length]).toEqual([null, 31]);
  });

  it("counts no time in which it waits for the user against any limit, and goes on counting after it", async () => {
    const began = performance.now();
    // It waits from 100 ms on, for `waitMs`.
    const waitedMs = (waitMs: number) => () => Math.max(0, Math.min(performance.now() - began - 100, waitMs));
    const quiet = `console.log("a"); setTimeout(() => console.log("b"), 900); setTimeout(() => {}, 1000)`;
    const limits = { ...AMPLE, silenceMs: 400, totalMs: 700 };
    const [held, shorter] = await Promise.all([run(quiet, { limits, waitedMs: waitedMs(60_000) }), run(quiet, { limits, waitedMs: waitedMs(100) })]);
    expect([held.stopped, held.exitCode, held.stdout]).toEqual([null, 0, "a\nb\n"]);
    // Which of the two comes first is up to how busy the machine is.
    expect(["silent", "deadline"]).toContain(shorter.stopped);
  });

  it("ends one that gave its result and stays, which is no failure", async () => {
    const script = `console.log("result"); setInterval(() => {}, 1000)`;
    const end = await run(script, { onLine: () => "finished", limits: { ...AMPLE, finishMs: 200 } });
    expect(end).toMatchObject({ stopped: null, spawnError: null, exitCode: null, stdout: "result\n" });
  });

  it.each(["nothing", "answering", "finished"] as const)("ends one in time that prints on after its result, though that shows %s", async (more) => {
    const script = `console.log("result"); setInterval(() => console.log("more"), 20)`;
    const end = await run(script, { onLine: (line) => line === "result" ? "finished" : more, limits: { ...AMPLE, finishMs: 300 } });
    expect(end).toMatchObject({ stopped: null, exitCode: null });
  });

  it("reads a line of many megabytes in time that grows with its length", async () => {
    let length = 0;
    const began = Date.now();
    await run(`process.stdout.write("x".repeat(60_000_000) + "\\n")`, { onLine: (line) => { length = line.length; return "answering"; } });
    expect(length).toBe(60_000_000);
    expect(Date.now() - began).toBeLessThan(15_000);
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

  it("gives a program that has work of its own to end longer than any other before it is killed", async () => {
    const stop = new AbortController();
    const script = `process.on("SIGTERM", () => setTimeout(() => { console.log("ended its own"); process.exit(0); }, 2500)); console.log("up"); setInterval(() => {}, 1000)`;
    const end = await run(script, { signal: stop.signal, endsItsOwn: true, onLine: (line) => { if (line === "up") stop.abort(); return "answering"; } });
    expect(end).toMatchObject({ stopped: "aborted", exitCode: 0, stdout: "up\nended its own\n" });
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
      void runCliProcess({ command: process.execPath, args: ["-e", ${JSON.stringify(worker)}], cwd: process.cwd(), env: process.env, limits: ${JSON.stringify(AMPLE)}, onLine: () => "answering" });
      setInterval(() => { if (existsSync("pid")) process.exit(0); }, 20);`);
    expect(spawnSync("bun", [parent], { cwd: dir, encoding: "utf8", timeout: 15_000 })).toMatchObject({ status: 0 });
    const pid = Number(readFileSync(join(dir, "pid"), "utf8"));
    await waitUntil(() => !isAlive(pid));
  });
});

describe.skipIf(process.platform === "win32")("the parent process", () => {
  /** What a test started and may have failed to end: it must not run on for ever. */
  const started: number[] = [];
  afterEach(() => {
    for (const pid of started.splice(0)) if (isAlive(pid)) process.kill(pid, "SIGKILL");
  });

  /** Start `parent.ts`, which starts a worker that writes its pid, and give both. */
  const withWorker = async (extra: string, onEnd = "undefined"): Promise<Readonly<{ parent: ChildProcess; ended: Promise<NodeJS.Signals | null>; worker: number }>> => {
    const worker = `require("fs").writeFileSync("pid", String(process.pid)); setInterval(() => {}, 1000)`;
    writeFileSync(join(dir, "parent.ts"), `import { runCliProcess } from ${JSON.stringify(CLI_PROCESS)};
      import { appendFileSync } from "node:fs";
      import { createRequire } from "node:module";
      const require = createRequire(${JSON.stringify(CLI_PROCESS)});
      ${extra}
      void runCliProcess({ command: process.execPath, args: ["-e", ${JSON.stringify(worker)}], cwd: process.cwd(), env: process.env, limits: ${JSON.stringify(AMPLE)}, onLine: () => "answering" })
        .then(${onEnd});`);
    const parent = spawn("bun", [join(dir, "parent.ts")], { cwd: dir, stdio: "ignore" });
    started.push(parent.pid!);
    const ended = new Promise<NodeJS.Signals | null>((resolve) => { parent.on("exit", (_code, signal) => resolve(signal)); });
    await waitUntil(() => existsSync(join(dir, "pid")) && readFileSync(join(dir, "pid"), "utf8") !== "");
    const workerPid = Number(readFileSync(join(dir, "pid"), "utf8"));
    started.push(workerPid);
    return { parent, ended, worker: workerPid };
  };

  it("takes its workers with it on Ctrl-C, and ends by that signal as it would have", async () => {
    const { parent, ended, worker } = await withWorker("");
    parent.kill("SIGINT");
    expect(await ended).toBe("SIGINT");
    await waitUntil(() => !isAlive(worker));
  });

  it("ends on Ctrl-C with the library loaded through which Pi locks its files, which listens too but leaves the end to others", async () => {
    const { parent, ended, worker } = await withWorker(`require("proper-lockfile"); if (process.listenerCount("SIGINT") === 0) throw new Error("the library no longer listens"); setInterval(() => {}, 1000);`);
    parent.kill("SIGINT");
    await waitUntil(() => !isAlive(parent.pid!) || parent.signalCode !== null);
    expect(await ended).toBe("SIGINT");
    await waitUntil(() => !isAlive(worker));
  });

  it("decides for itself whether to end when it listens for Ctrl-C too, and then hears that the worker was aborted", async () => {
    const { parent, ended, worker } = await withWorker(
      `process.on("SIGINT", () => { appendFileSync("heard", "x"); }); setInterval(() => {}, 1000);`,
      `(end) => appendFileSync("end", String(end.stopped))`,
    );
    parent.kill("SIGINT");
    await waitUntil(() => existsSync(join(dir, "heard")) && existsSync(join(dir, "end")) && !isAlive(worker));
    // Not a program that failed: that would start the task again on the next backend.
    expect(readFileSync(join(dir, "end"), "utf8")).toBe("aborted");
    await new Promise((next) => setTimeout(next, 300));
    expect(isAlive(parent.pid!)).toBe(true);
    // Once: a second one means "end now" to many programs.
    expect(readFileSync(join(dir, "heard"), "utf8")).toBe("x");
    parent.kill("SIGKILL");
    await ended;
  });

  it("listens for Ctrl-C before the worker starts, and no longer than it runs", async () => {
    const before = process.listenerCount("SIGINT");
    let atStart = before;
    // The environment is read to start the program, so this sees what listens at that moment.
    const env = { ...process.env, get PROBE() { atStart = process.listenerCount("SIGINT"); return ""; } };
    expect((await run("", { env })).exitCode).toBe(0);
    expect(atStart).toBe(before + 1);
    expect(process.listenerCount("SIGINT")).toBe(before);
  });

  it("does not keep Ctrl-C from the parent when a worker cannot be started at all", async () => {
    const before = process.listenerCount("SIGINT");
    await expect(run("\0")).rejects.toThrow("null bytes");
    expect(process.listenerCount("SIGINT")).toBe(before);
  });

  it("goes on when it has no file descriptors left to start a worker with", () => {
    const bundle = join(dir, "cli-process.mjs");
    expect(spawnSync("bun", ["build", CLI_PROCESS, "--target=node", `--outfile=${bundle}`], { encoding: "utf8" })).toMatchObject({ status: 0 });
    writeFileSync(join(dir, "parent.mjs"), `import { openSync, closeSync } from "node:fs";
      const { runCliProcess } = await import("./cli-process.mjs");
      const open = [];
      try { for (;;) open.push(openSync("parent.mjs")); } catch (error) { if (error.code !== "EMFILE") throw error; }
      open.splice(0, 3).forEach((fd) => closeSync(fd));
      const end = await runCliProcess({ command: process.execPath, args: ["-e", ""], cwd: process.cwd(), env: process.env, limits: ${JSON.stringify(AMPLE)}, onLine: () => "answering" })
        .catch((error) => ({ spawnError: "thrown: " + error.message }));
      open.forEach((fd) => closeSync(fd));
      console.log(end.spawnError);`);
    const parent = spawnSync("sh", ["-c", 'ulimit -n 128 && exec "$0" parent.mjs', process.execPath], { cwd: dir, encoding: "utf8", timeout: 15_000 });
    expect(parent).toMatchObject({ status: 0, stderr: "" });
    expect(parent.stdout).toContain("EMFILE");
  });
});

it("keeps the parent session, its harness and any other account out of the worker's environment", () => {
  const env = { PATH: "/bin", HOME: "/h", PI_CODING_AGENT: "1", LOOM_RUN_DIR: "/r", CLAUDECODE: "1", CLAUDE_CODE_ENTRYPOINT: "cli", ANTHROPIC_API_KEY: "k", ANTHROPIC_BASE_URL: "u", CLAUDE_CONFIG_DIR: "/c", PIP_INDEX: "i",
    GEMINI_API_KEY: "k", GOOGLE_API_KEY: "k", GOOGLE_APPLICATION_CREDENTIALS: "/k", GOOGLE_GENAI_USE_VERTEXAI: "1",
    GOOGLE_GEMINI_BASE_URL: "u", AGY_LLM_GATEWAY_URL: "u", AGY_LLM_GATEWAY_API_KEY: "k", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" };
  expect(Object.keys(planEnvironment(env)).filter((name) => !(name in cliEnvironment(env))).every((name) => /^(?:PI_|LOOM_)/.test(name))).toBe(true);
  expect(Object.keys(cliEnvironment(env))).toEqual(["PATH", "HOME", "CLAUDE_CONFIG_DIR", "PIP_INDEX", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"]);
});
