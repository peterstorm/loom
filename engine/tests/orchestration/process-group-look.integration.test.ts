/**
 * A command whose leader ends on SIGTERM while a process it started does not
 * (loom#279): the runner ends that process too, but only when it can prove the
 * group is still the command's. The processes are real, and so is their
 * listing except where a case replaces it.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseAuthorizedWaveCompletionCheck } from "../../src/core/completion-suite";
import { runProjectCommandAt, type CompletionCheckRunnerOptions } from "../../src/orchestration/completion-check-runner";
import { linuxGroups, listedGroups, lookAtGroup, SYSTEM_GROUPS, witnessGroup, type GroupMembersPort } from "../../src/orchestration/process-group-look";
import { SYSTEM_MEMORY } from "../../src/orchestration/run-memory-watch";
import { parseCanonicalRepositoryRoot } from "../../src/utils/workspace-digest";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";

const roots: string[] = [];
const left: number[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const pid of left.splice(0)) { try { process.kill(pid, "SIGKILL"); } catch { /* the runner ended it */ } }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function temp(): string {
  const root = canonicalTempDir("loom-group-look-");
  roots.push(root);
  return root;
}

const alive = (pid: number): boolean => { try { return process.kill(pid, 0); } catch { return false; } };

/** The worker ignores SIGTERM; its parent, the leader, writes both ids to `started` once the worker is ready, and ends on SIGTERM. */
const WORKER = `process.on("SIGTERM", () => {}); process.send("ready"); process.on("disconnect", () => {}); setInterval(() => {}, 1000);`;
const LEADER = `const worker = require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(WORKER)}], { stdio: ["ignore", "ignore", "ignore", "ipc"] });
worker.once("message", () => require("node:fs").writeFileSync("started", process.pid + " " + worker.pid));
process.on("SIGTERM", () => process.exit(0)); setInterval(() => {}, 1000);`;

type Started = Readonly<{ leader: number; worker: number }>;

/** The leader run until the runner stops it, at its time limit unless `options` say otherwise: what the runner said, and the worker's id. */
async function stopped(options: (started: () => Started | null) => CompletionCheckRunnerOptions) {
  const directory = temp();
  writeFileSync(join(directory, "leader.cjs"), LEADER);
  const root = parseCanonicalRepositoryRoot(directory);
  const parsed = parseAuthorizedWaveCompletionCheck({
    kind: "project-command", checkId: "project:leader", scope: "wave", executable: "node", args: ["leader.cjs"],
    cwd: ".", timeoutMs: 1_500, reportPolicy: { kind: "not-required" },
  });
  if (!root.ok || !parsed.ok || parsed.value.kind !== "project-command") throw new Error("the fixture command was refused");
  const started = (): Started | null => {
    const file = join(directory, "started");
    const [leader, worker] = existsSync(file) ? readFileSync(file, "utf8").split(" ").map(Number) : [];
    return leader === undefined || worker === undefined ? null : { leader, worker };
  };
  const result = await runProjectCommandAt(parsed.value, root.value, options(started));
  const ids = started();
  if (ids === null) throw new Error(`the leader started no worker: ${JSON.stringify(result)}`);
  left.push(ids.worker);
  return { result, worker: ids.worker };
}

describe("a worker that outlives the leader of its command", () => {
  it("is ended with it, and the run counts as timed out", async () => {
    const { result, worker } = await stopped(() => ({}));
    expect(result).toMatchObject({ ok: true, value: { execution: { kind: "observed", process: { exitCode: 0, timedOut: true } } } });
    expect(alive(worker)).toBe(false);
  }, 30_000);

  it.each<[string, () => GroupMembersPort, string]>([
    ["the processes cannot be listed", () => async () => { throw new Error("EACCES"); }, "the processes in it could not be listed: EACCES"],
    ["none seen before is left", () => { let looks = 0; return async () => (++looks === 1 ? [] : SYSTEM_GROUPS()); }, "no process seen in it before is left in it"],
  ])("is not signalled when %s, and the refusal says so", async (_when, groupMembers, reason) => {
    const { result, worker } = await stopped(() => ({ groupMembers: groupMembers() }));
    expect(result).toMatchObject({ ok: false, error: { kind: "termination-unconfirmed", message: expect.stringContaining(`SIGKILL escalation is refused: ${reason}`) } });
    expect(alive(worker)).toBe(true);
  }, 30_000);
});

describe("when the group is looked at", () => {
  /** The signals sent to a group so far, probes left out. */
  function signalsSent(): readonly unknown[] {
    const sent: unknown[] = [];
    const kill = process.kill.bind(process);
    vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
      if (pid < 0 && signal !== 0) sent.push(signal);
      return kill(pid, signal);
    });
    return sent;
  }

  it("is before the first signal, and again before the second", async () => {
    const sent = signalsSent();
    const before: (readonly unknown[])[] = [];
    await stopped(() => ({ groupMembers: () => { before.push([...sent]); return SYSTEM_GROUPS(); } }));
    expect(before).toEqual([[], ["SIGTERM"]]);
    expect(sent).toEqual(["SIGTERM", "SIGKILL"]);
  }, 30_000);

  it("signals nothing once the leader has ended during the first look", async () => {
    const sent = signalsSent();
    const { result, worker } = await stopped((started) => ({ hardKillWaitMs: 100, groupMembers: async () => {
      const ids = started();
      if (ids === null) throw new Error("the leader has not started its worker");
      process.kill(ids.leader, "SIGKILL");
      await expect.poll(() => alive(ids.leader), { interval: 5 }).toBe(false);
      return SYSTEM_GROUPS();
    } }));
    expect(result).toMatchObject({ ok: false, error: { kind: "termination-unconfirmed", message: expect.stringContaining("post-exit signalling was refused") } });
    expect(sent).toEqual([]);
    expect(alive(worker)).toBe(true);
  }, 30_000);

  it("is never for a command that takes the machine's memory: it and its worker are ended at once", async () => {
    let looks = 0;
    const { result, worker } = await stopped((started) => ({
      memory: { ...SYSTEM_MEMORY, machine: async () => ({ total: 1, available: started() === null ? 1 : 0 }) },
      groupMembers: async () => { looks++; return []; },
    }));
    expect(result).toMatchObject({ ok: false, error: { kind: "memory-exhausted" } });
    expect(alive(worker)).toBe(false);
    expect(looks).toBe(0);
  }, 30_000);

  it("holds up the end of the command no longer than a listing may take", async () => {
    const { result } = await stopped(() => ({ groupMembers: () => new Promise(() => {}) }));
    expect(result).toMatchObject({ ok: false, error: { message: expect.stringContaining("refused: the processes in it could not be listed within 2000 ms") } });
  }, 30_000);
});

describe("a witness", () => {
  it("proves nothing when the leader ended while it looked", async () => {
    const same = async () => [{ pid: 42, group: 7, started: "900" }];
    expect(await (await witnessGroup(7, () => true, same)).continuity()).toEqual({ kind: "same-group" });
    expect(await (await witnessGroup(7, () => false, same)).continuity())
      .toEqual({ kind: "unproven", reason: "its leader ended while the processes in it were being listed" });
  });
});

describe("a look at a group", () => {
  it("reads Linux's own files on Linux, which give the start in clock ticks, and asks `ps` elsewhere", async () => {
    const own = (await SYSTEM_GROUPS()).find(({ pid }) => pid === process.pid);
    expect(own?.started).toMatch(process.platform === "linux" ? /^\d+$/u : /:/u);
  });

  it("leaves no timer behind once the listing answered", async () => {
    vi.useFakeTimers();
    try {
      expect(await lookAtGroup(7, async () => [])).toEqual({ kind: "seen", members: [] });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each<[string, GroupMembersPort]>([["the system's own way", SYSTEM_GROUPS], ["ps", listedGroups]])("finds this process by %s, the same each time", async (_way, port) => {
    const own = (await port()).find(({ pid }) => pid === process.pid);
    if (own === undefined) throw new Error("this process is not listed");
    const { group, ...member } = own;
    for (let looks = 0; looks < 2; looks++) {
      expect(await lookAtGroup(group, port)).toMatchObject({ kind: "seen", members: expect.arrayContaining([member]) });
    }
  });

  it("leaves out a process that ended after it was listed, and does not pass over any other failure to read one", async () => {
    const proc = temp();
    for (const pid of ["7", "8", "self"]) mkdirSync(join(proc, pid));
    writeFileSync(join(proc, "7", "stat"), "7 (sh) S 1 7 7 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 900 0 0\n");
    expect(await lookAtGroup(7, linuxGroups(proc))).toEqual({ kind: "seen", members: [{ pid: 7, started: "900" }] });
    mkdirSync(join(proc, "8", "stat"));
    expect(await lookAtGroup(7, linuxGroups(proc))).toMatchObject({ kind: "not-seen", reason: expect.stringContaining("EISDIR") });
  });
});
