/**
 * The runner stops a command that takes the machine's memory. The processes
 * are real and so is their listing; only the machine's size is a fake, so no
 * test has to fill the machine it runs on.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { heldByGroup, type MachineMemory } from "../../src/core/run-memory";
import { runProjectCommandAt, type CommandExecutionResult, type CompletionCheckRunnerOptions } from "../../src/orchestration/completion-check-runner";
import { linuxMemory, SYSTEM_MEMORY, watchRunMemory, type MemoryPort } from "../../src/orchestration/run-memory-watch";
import { matrixTestRunOf } from "../../src/orchestration/mutation-run-steps";
import { parseAuthorizedWaveCompletionCheck } from "../../src/core/completion-suite";
import { parseCanonicalRepositoryRoot, type CanonicalRepositoryRoot } from "../../src/utils/workspace-digest";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function fixtureRoot(): CanonicalRepositoryRoot {
  const directory = canonicalTempDir("loom-run-memory-");
  roots.push(directory);
  const root = parseCanonicalRepositoryRoot(directory);
  if (!root.ok) throw new Error("the fixture root is not canonical");
  return root.value;
}

/** `script`, run by Node in `root` as a check of the manifest would be. */
function run(script: string, options: CompletionCheckRunnerOptions, { root = fixtureRoot(), timeoutMs = 20_000 } = {}): Promise<CommandExecutionResult> {
  writeFileSync(join(root, "script.cjs"), script);
  const parsed = parseAuthorizedWaveCompletionCheck({
    kind: "project-command", checkId: "project:memory", scope: "wave", executable: "node", args: ["script.cjs"],
    cwd: ".", timeoutMs, reportPolicy: { kind: "not-required" },
  });
  if (!parsed.ok || parsed.value.kind !== "project-command") throw new Error("the fixture command was refused");
  return runProjectCommandAt(parsed.value, root, options);
}

/** The system's own processes on a machine of this size. */
const onMachine = (machine: MachineMemory): MemoryPort => ({ ...SYSTEM_MEMORY, machine: async () => machine });

const MB = 1024 ** 2;
/** Every Node process holds more than a quarter of this. */
const TINY_AND_FULL: MachineMemory = { total: 4 * MB, available: 0 };
const PRINTS_PID = "process.stdout.write(String(process.pid));";
const NEVER_ENDS = "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);";

function stopped(result: CommandExecutionResult) {
  if (result.ok || result.error.kind !== "memory-exhausted") throw new Error(`not stopped for memory: ${JSON.stringify(result)}`);
  return result.error;
}

describe("a run that gave no report", () => {
  it("counts as out of memory only when that is why the engine stopped it", () => {
    const failed: CommandExecutionResult = { ok: false, error: { kind: "invalid-runner-authority", message: "refused" } };
    expect(matrixTestRunOf(failed, 1, fixtureRoot())).toEqual({ kind: "spawn-failed", message: "invalid-runner-authority: refused" });
  });
});

describe("a command that takes the machine's memory", () => {
  it("is ended at once, though it ignores SIGTERM and its time is not up, and says what it held", async () => {
    const root = fixtureRoot();
    const started = Date.now();
    const result = await run(PRINTS_PID + NEVER_ENDS, { memory: onMachine(TINY_AND_FULL), terminationGraceMs: 15_000 }, { root });
    const error = stopped(result);
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(error.heldBytes).toBeGreaterThan(MB);
    expect(error.message).toMatch(/^the command held \d+\.\d GB while the machine was running out of memory, so it was stopped$/);
    expect(() => process.kill(Number(error.diagnostics.stdoutTail), 0)).toThrow("ESRCH");
    expect(matrixTestRunOf(result, 5, root)).toEqual({ kind: "out-of-memory", heldBytes: error.heldBytes });
  }, 30_000);

  it("is ended for what a process it started holds", async () => {
    const child = `const held = Buffer.alloc(${300 * MB}, 1); setInterval(() => held.length, 1000);`;
    const parent = `require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(child)}], { stdio: "ignore" }); ${NEVER_ENDS}`;
    // A quarter of this machine is more than the parent holds and less than its child does.
    const memory = onMachine({ total: 1_000 * MB, available: 0 });
    expect(stopped(await run(parent, { memory })).heldBytes).toBeGreaterThan(250 * MB);
  }, 30_000);
});

describe("what a command left running, once it has exited itself", () => {
  /** Exits, leaving a child that holds its output open for `ms`. */
  const leaves = (ms: number): string =>
    `require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, ${ms})"], { stdio: "inherit" }).unref(); process.exit(0);`;
  /** The machine is full from the second look on, by which time the command has exited. */
  const fullLater = (): MemoryPort => {
    let looks = 0;
    return { ...SYSTEM_MEMORY, machine: async () => ({ total: 4 * MB, available: ++looks < 3 ? 4 * MB : 0 }) };
  };

  it("is not signalled, and the run says so when it ends by itself", async () => {
    const error = stopped(await run(leaves(1_500), { memory: fullLater(), hardKillWaitMs: 10_000 }));
    expect(error.message).toMatch(/running out of memory, and it ended by itself$/);
  }, 30_000);

  it("fails the run, naming the memory, when it does not end", async () => {
    const result = await run(leaves(3_000), { memory: fullLater(), hardKillWaitMs: 100 });
    expect(result).toMatchObject({ ok: false, error: { kind: "termination-unconfirmed", message: expect.stringMatching(/^the command held \d+\.\d GB while the machine was running out of memory; .*signalling was refused/) } });
  }, 30_000);
});

describe("a command that does not", () => {
  const FINISHES = "setTimeout(() => {}, 900);";
  const finished = { ok: true, value: { execution: { kind: "observed", process: { exitCode: 0, timedOut: false } } } };

  it.each<[string, MemoryPort]>([
    ["memory is left", onMachine({ total: 4 * MB, available: 3 * MB })],
    ["another program holds the memory", onMachine({ total: 1024 ** 5, available: 0 })],
    ["the system does not say", { ...SYSTEM_MEMORY, machine: async () => null }],
    ["the system cannot be read", { ...SYSTEM_MEMORY, machine: async () => { throw new Error("EACCES"); } }],
  ])("runs to its end when %s", async (_when, memory) => {
    expect(await run(FINISHES, { memory })).toMatchObject(finished);
  });

  it("is no longer watched once it has ended", async () => {
    let looks = 0;
    await run(FINISHES, { memory: { ...SYSTEM_MEMORY, machine: async () => { looks++; return null; } } });
    const seen = looks;
    expect(seen).toBeGreaterThan(0);
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(looks).toBe(seen);
  });

  it("still ends at its time limit", async () => {
    const result = await run(NEVER_ENDS, { terminationGraceMs: 50 }, { timeoutMs: 600 });
    expect(result).toMatchObject({ ok: true, value: { execution: { process: { timedOut: true } } } });
  });
});

describe("the watch", () => {
  it("looks no more once it is stopped", async () => {
    let looks = 0;
    const watch = watchRunMemory(1, { machine: async () => { looks++; return null; }, processes: async () => [] });
    await expect.poll(() => looks, { timeout: 5_000 }).toBeGreaterThan(1);
    watch.stop();
    const seen = looks;
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(looks).toBe(seen);
  });

  it("looks no more when it is stopped during a look", async () => {
    let looks = 0;
    const answer = Promise.withResolvers<null>();
    const watch = watchRunMemory(1, { machine: () => { looks++; return answer.promise; }, processes: async () => [] });
    await expect.poll(() => looks, { timeout: 5_000 }).toBe(1);
    watch.stop();
    answer.resolve(null);
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(looks).toBe(1);
  });

  it("notes once that the memory cannot be read, and still stops the command when it can be again", async () => {
    let looks = 0;
    const notes: unknown[] = [];
    const denied = new Error("EACCES");
    const watch = watchRunMemory(7, {
      machine: async () => { if (++looks < 3) throw denied; return { total: 100, available: 0 }; },
      processes: async () => [{ group: 7, held: 60 }],
    }, (cause) => notes.push(cause));
    expect(await watch.exhausted).toBe(60);
    expect(notes).toEqual([denied]);
  });

  it("leaves out a process that ended after it was listed, and does not pass over any other failure to read one", async () => {
    const proc = fixtureRoot();
    for (const pid of ["7", "8"]) mkdirSync(join(proc, pid));
    writeFileSync(join(proc, "7", "status"), "NSpgid:\t7\nRssAnon:\t60 kB\nVmSwap:\t0 kB\n");
    expect(await linuxMemory(proc).processes()).toEqual([{ group: 7, held: 60 * 1024 }]);
    mkdirSync(join(proc, "8", "status"));
    await expect(linuxMemory(proc).processes()).rejects.toThrow("EISDIR");
  });

  it("reads this machine: its memory, and what this process's group holds", async () => {
    const machine = await SYSTEM_MEMORY.machine();
    expect(machine?.total).toBeGreaterThan(100 * MB);
    const group = Number(execFileSync("ps", ["-o", "pgid=", "-p", String(process.pid)], { encoding: "utf8" }));
    expect(heldByGroup(await SYSTEM_MEMORY.processes(), group)).toBeGreaterThan(10 * MB);
  });

  it.runIf(process.platform === "linux")("has the kernel take the command, and what it starts, before other programs", async () => {
    const reads = `setTimeout(() => process.stdout.write(require("node:child_process").execFileSync("cat", ["/proc/self/oom_score_adj"])), 300);`;
    // Run by the engine itself, this process has that preference already and its children would inherit it.
    const own = "/proc/self/oom_score_adj";
    const inherited = readFileSync(own, "utf8");
    writeFileSync(own, "0");
    try {
      expect(await run(reads, {})).toMatchObject({ ok: true, value: { execution: { diagnostics: { stdoutTail: "1000\n" } } } });
    } finally {
      writeFileSync(own, inherited);
    }
  });
});
