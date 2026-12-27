/** Taking a run for one call and giving it back, over a real Run Directory and real processes (loom#539, ADR-0201). */

import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { chmodSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ClosedProcessGroupObservation, ProcessGroupId } from "../../src/core/process-group-members";
import type { HostIdentity, HostProcessObservation, HostStart } from "../../src/core/roster-liveness";
import { startedProcessIdentity } from "../../src/machine/host-process";
import { parseRunCall, renderRunCall, RUN_CALL_LOCK, type RunCall, type RunCallOperation, type StartedCommand } from "../../src/core/run-call";
import { claimRunCall, runCallRecordPath, type HeldRun, type RunCallPorts } from "../../src/orchestration/run-call";
import { withAnchoredDirectoryLock } from "../../src/utils/no-follow-fs";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";
import { refusal, value } from "../fixtures/parse-result";
import { groupId } from "../fixtures/process-group-id";

const SOURCE = join(import.meta.dirname, "..", "..", "src", "orchestration", "run-call.ts");
const FIRST: RunCall = { operation: "resume", host: { pid: 11, start: { kind: "recorded", ticks: "1" } }, startedAtMs: 1_000, commands: [] };
/** Root reads and writes whatever the mode says. */
const AS_ROOT = process.getuid?.() === 0;

let run = "";
const children: ChildProcess[] = [];

beforeEach(() => { run = canonicalTempDir("loom-run-call-"); });
afterEach(() => {
  for (const child of children.splice(0)) child.kill("SIGKILL");
  chmodSync(run, 0o755);
  rmSync(run, { recursive: true, force: true });
});

const record = (): string => readFileSync(runCallRecordPath(run), "utf8");
const ports = (pid: number, observed: HostProcessObservation = { kind: "running" }): RunCallPorts => ({
  now: () => pid === 11 ? 1_000 : 2_000,
  self: () => ({ pid, start: { kind: "recorded", ticks: "1" } }),
  observe: () => observed,
  observeGroup: () => ({ kind: "gone", reason: "absent" }),
});

/** Take the run for `operation`, on record; as this very process unless `by` says otherwise. */
async function claimed(operation: RunCallOperation, by?: RunCallPorts): Promise<Extract<HeldRun, { kind: "recorded" }>> {
  const held = value(await claimRunCall(run, operation, by));
  if (held.kind !== "recorded") throw new Error(`the call is not on record: ${held.reason}`);
  return held;
}

/** A process of its own that asks for the run, says whether it got it, and stays. */
async function claimant(): Promise<Readonly<{ child: ChildProcess; got: boolean }>> {
  const program = `const { claimRunCall } = await import(${JSON.stringify(SOURCE)});
    console.log((await claimRunCall(${JSON.stringify(run)}, "resume")).ok); setInterval(() => {}, 1000);`;
  const child = spawn("bun", ["-e", program], { stdio: ["ignore", "pipe", "inherit"] });
  children.push(child);
  const [said] = await once(child.stdout, "data");
  return { child, got: String(said).trim() === "true" };
}

describe("a run taken for one call", () => {
  it("names the call while it lasts, and leaves nothing behind", async () => {
    const held = await claimed("resume", ports(11));
    expect(held.why).toEqual({ kind: "free" });
    expect(record()).toBe('{"schemaVersion":1,"operation":"resume","host":"host:11:1","startedAtMs":1000}');
    await held.release();
    expect(readdirSync(run)).toEqual([]);
  });

  it("is refused to a second call, whose refusal leaves the record as it was", async () => {
    const first = await claimed("resume", ports(11));
    const before = record();
    expect(refusal(await claimRunCall(run, "decide", ports(22)))).toEqual({ kind: "running", holder: FIRST });
    expect(readdirSync(run)).toEqual(["call.json"]);
    expect(record()).toBe(before);
    await first.release();
    expect((await claimRunCall(run, "decide", ports(22))).ok).toBe(true);
  });

  it("goes to the next call when its holder is gone, and the late release of the first leaves it there", async () => {
    const first = await claimed("resume", ports(11));
    expect((await claimed("decide", ports(22, { kind: "exited" }))).why).toEqual({ kind: "holder-exited", holder: FIRST, left: [] });
    await first.release();
    expect(record()).toContain('"operation":"decide","host":"host:22:1"');
  });

  it("is given back without complaint when an operator removed the record meanwhile", async () => {
    const held = await claimed("resume", ports(11));
    rmSync(runCallRecordPath(run));
    await held.release();
    expect(readdirSync(run)).toEqual([]);
  });

  it("is not decided about while another call reads, decides and writes", async () => {
    let settled = false;
    const claim = await withAnchoredDirectoryLock(run, RUN_CALL_LOCK, async () => {
      const waiting = claimRunCall(run, "decide", ports(22)).finally(() => { settled = true; });
      await setTimeout(100);
      expect(settled).toBe(false);
      writeFileSync(runCallRecordPath(run), renderRunCall(FIRST));
      return { waiting };
    });
    expect(refusal(await claim.waiting)).toEqual({ kind: "running", holder: FIRST });
  });
});

describe("a record that cannot be read", () => {
  const unreadable: readonly (readonly [string, () => void, RegExp])[] = [
    ["is not a call record", () => { writeFileSync(runCallRecordPath(run), "{"); }, /^it is not JSON$/u],
    ["is too long for one", () => { writeFileSync(runCallRecordPath(run), " ".repeat(4_097)); }, /exceeds 4096 byte limit/u],
    ["is a symlink", () => { symlinkSync("nowhere", runCallRecordPath(run)); }, /ELOOP/u],
    ...(AS_ROOT ? [] : [["may not be read", () => { writeFileSync(runCallRecordPath(run), renderRunCall(FIRST), { mode: 0o000 }); }, /EACCES/u] as const]),
  ];

  it.each(unreadable)("because it %s refuses the call, and gives way to abandon, which replaces it", async (_what, leave, reason) => {
    leave();
    expect(refusal(await claimRunCall(run, "resume", ports(11)))).toEqual({ kind: "unreadable", reason: expect.stringMatching(reason) });
    const forced = await claimed("abandon", ports(22));
    expect(forced.why).toEqual({ kind: "forced-past-unreadable", reason: expect.stringMatching(reason) });
    expect(record()).toContain('"operation":"abandon"');
    await forced.release();
    expect(readdirSync(run)).toEqual([]);
  });

  it("because it is a directory refuses the call, and abandon goes on without a record", async () => {
    mkdirSync(runCallRecordPath(run));
    expect(refusal(await claimRunCall(run, "resume", ports(11)))).toMatchObject({ kind: "unreadable" });
    expect(value(await claimRunCall(run, "abandon", ports(11)))).toEqual({
      kind: "unrecorded", why: { kind: "forced-past-unreadable", reason: expect.any(String) }, reason: expect.stringMatching(/EISDIR|ENOTEMPTY|EEXIST/u),
    });
    expect(readdirSync(run)).toEqual(["call.json"]);
  });
});

describe("a Run Directory that takes no record", () => {
  it("goes on without one when it is gone", async () => {
    expect(value(await claimRunCall(join(run, "gone"), "resume", ports(11))))
      .toEqual({ kind: "unrecorded", why: { kind: "free" }, reason: expect.stringContaining("ENOENT") });
    expect(readdirSync(run)).toEqual([]);
  });

  it("refuses the call when the lock cannot be taken in a directory that does take files", async () => {
    mkdirSync(join(run, RUN_CALL_LOCK));
    expect(refusal(await claimRunCall(run, "resume", ports(11)))).toEqual({ kind: "unavailable", reason: expect.any(String) });
    expect(readdirSync(run)).toEqual([RUN_CALL_LOCK]);
  });

  it("refuses the call when the record of one that ended cannot be replaced there", async () => {
    writeFileSync(runCallRecordPath(run), renderRunCall(FIRST));
    // A directory takes the record's place after it was read, so the new one cannot be moved there.
    const observe = (): HostProcessObservation => {
      rmSync(runCallRecordPath(run));
      mkdirSync(runCallRecordPath(run));
      return { kind: "exited" };
    };
    expect(refusal(await claimRunCall(run, "resume", { ...ports(22), observe }))).toEqual({ kind: "unavailable", reason: expect.any(String) });
  });

  it("refuses the call when its path is no directory", async () => {
    writeFileSync(join(run, "file"), "", { mode: 0o755 });
    expect(refusal(await claimRunCall(join(run, "file"), "resume", ports(11)))).toEqual({ kind: "unavailable", reason: expect.stringContaining("ENOTDIR") });
  });

  describe.skipIf(AS_ROOT)("because it is read-only", () => {
    it("goes on without one when there is none, and says why", async () => {
      chmodSync(run, 0o555);
      expect(value(await claimRunCall(run, "resume", ports(11))))
        .toEqual({ kind: "unrecorded", why: { kind: "free" }, reason: expect.stringContaining("EACCES") });
    });

    it("still refuses beside a call that runs, and not after one that ended", async () => {
      writeFileSync(runCallRecordPath(run), renderRunCall(FIRST));
      chmodSync(run, 0o555);
      expect(refusal(await claimRunCall(run, "resume", ports(22)))).toEqual({ kind: "running", holder: FIRST });
      expect(value(await claimRunCall(run, "resume", ports(22, { kind: "exited" }))))
        .toEqual({ kind: "unrecorded", why: { kind: "holder-exited", holder: FIRST, left: [] }, reason: expect.stringContaining("EACCES") });
    });

    it.runIf(process.platform === "linux")("keeps no descriptor of it", async () => {
      chmodSync(run, 0o555);
      await claimRunCall(run, "resume", ports(11));
      const open = readdirSync("/proc/self/fd").flatMap((fd) => {
        try {
          return [readlinkSync(`/proc/self/fd/${fd}`)];
        } catch {
          return []; // The descriptor of this very listing is closed by now.
        }
      });
      expect(open).not.toContain(run);
    });

    it("refuses the call when it cannot be searched either, for it may hold a record", async () => {
      chmodSync(run, 0o000);
      expect(refusal(await claimRunCall(run, "resume", ports(11)))).toEqual({ kind: "unreadable", reason: expect.stringContaining("EACCES") });
    });
  });
});

describe("a command whose call is gone", () => {
  /** A process group of its own: its first process, which stays or leaves a `sleep` behind and ends. */
  async function group(stays: boolean): Promise<ChildProcess> {
    const child = spawn("sh", ["-c", stays ? "echo up; exec sleep 60" : "sleep 60 >/dev/null & echo up"], { detached: true, stdio: ["ignore", "pipe", "inherit"] });
    const ended = once(child, "exit");
    await once(child.stdout, "data");
    if (!stays) await ended;
    return child;
  }
  const RECORDED: HostStart = { kind: "recorded", ticks: "1" };
  const started = (pid: ProcessGroupId): StartedCommand => ({ pid, start: startedProcessIdentity(pid).start });
  /** Record a call that has ended, with the `commands` it left on record. */
  const lost = (...commands: readonly StartedCommand[]): RunCall => {
    const call: RunCall = { operation: "resume", host: { pid: process.pid, start: RECORDED }, startedAtMs: 5, commands };
    writeFileSync(runCallRecordPath(run), renderRunCall(call));
    return call;
  };

  it.runIf(process.platform === "linux")("is not joined by another call while it runs, and is not ended by it", async () => {
    const child = await group(true);
    const pid = groupId(child.pid);
    const holder = lost(started(pid));
    expect(refusal(await claimRunCall(run, "resume"))).toEqual({ kind: "command-left", holder, left: [{ kind: "runs", group: pid }] });
    expect((await claimed("abandon")).why).toEqual({ kind: "holder-exited", holder, left: [{ kind: "runs", group: pid }] });
    expect(child.exitCode ?? child.signalCode).toBeNull();

    lost(started(pid));
    const ended = once(child, "exit");
    process.kill(-pid, "SIGKILL");
    await ended;
    expect((await claimRunCall(run, "resume")).ok).toBe(true);
  });

  it("may still run when only its first process has ended", async () => {
    const pid = groupId((await group(false)).pid);
    const holder = lost({ pid, start: RECORDED });
    expect(refusal(await claimRunCall(run, "resume"))).toEqual({ kind: "command-left", holder,
      left: [{ kind: "may-run", group: pid, reason: "its first process has ended, and others are in the group" }] });
    process.kill(-pid, "SIGKILL");
  });

  it.runIf(process.platform === "linux")("is gone when a later process has its pid", async () => {
    lost({ pid: groupId(process.pid), start: RECORDED });
    expect((await claimRunCall(run, "resume")).ok).toBe(true);
  });

  it("stays on record when `abandon` goes past it, unlike one that is gone", async () => {
    const [gone, left] = [{ pid: groupId(71), start: RECORDED }, { pid: groupId(72), start: RECORDED }];
    lost(gone, left);
    const observeGroup = (group: ProcessGroupId): ClosedProcessGroupObservation =>
      group === left.pid ? { kind: "surviving-descendants" } : { kind: "gone", reason: "absent" };
    await claimed("abandon", { ...ports(22, { kind: "exited" }), observeGroup });
    expect(value(parseRunCall(record()))).toEqual({ operation: "abandon", host: ports(22).self(), startedAtMs: 2_000, commands: [left] });
  });
});

describe("a command the call starts", () => {
  const groupsOnRecord = (): readonly number[] | undefined => value(parseRunCall(record()))?.commands.map(({ pid }) => pid);

  it("goes on record beside those before it that are not known to be gone", async () => {
    const present = new Set<number>();
    const observe = (host: HostIdentity): HostProcessObservation => present.has(host.pid) ? { kind: "unobservable", reason: "EIO" } : { kind: "exited" };
    const held = await claimed("resume", { ...ports(11), observe });
    present.add(71);
    expect(held.ranCommand(groupId(71))).toBeNull();
    expect(held.ranCommand(groupId(72))).toBeNull();
    expect(groupsOnRecord()).toEqual([71, 72]);
    present.delete(71);
    present.add(72);
    expect(held.ranCommand(groupId(73))).toBeNull();
    expect(groupsOnRecord()).toEqual([72, 73]);
    await held.release();
    expect(readdirSync(run)).toEqual([]);
  });

  it("stays off a record that is no longer the call's, which says so and still gives back its own", async () => {
    const held = await claimed("resume", ports(11));
    const own = record();
    writeFileSync(runCallRecordPath(run), "another call");
    expect(held.ranCommand(groupId(71))).toBe("the record is no longer this call's");
    expect(record()).toBe("another call");
    writeFileSync(runCallRecordPath(run), own);
    await held.release();
    expect(readdirSync(run)).toEqual([]);
  });

  it("says why it cannot go on record, and the call still gives back what is there", async () => {
    const held = await claimed("resume", ports(11));
    const own = record();
    rmSync(runCallRecordPath(run));
    mkdirSync(runCallRecordPath(run));
    expect(held.ranCommand(groupId(71))).toMatch(/\S/u);
    rmSync(runCallRecordPath(run), { recursive: true });
    writeFileSync(runCallRecordPath(run), own);
    await held.release();
    expect(readdirSync(run)).toEqual([]);
  });
});

describe("real processes", () => {
  it("lets one of several that ask at once have the run, and the next one once that is killed", async () => {
    const asked = await Promise.all([claimant(), claimant(), claimant(), claimant()]);
    const [holder, ...others] = asked.filter(({ got }) => got);
    expect(others).toEqual([]);
    expect(refusal(await claimRunCall(run, "decide"))).toMatchObject({ kind: "running", holder: { operation: "resume", host: { pid: holder?.child.pid } } });

    const ended = holder === undefined ? Promise.reject(new Error("no process got the run")) : once(holder.child, "exit");
    holder?.child.kill("SIGKILL");
    await ended;
    const next = value(await claimRunCall(run, "decide"));
    expect(next.why).toMatchObject({ kind: "holder-exited", holder: { operation: "resume", host: { pid: holder?.child.pid } } });
    expect(record()).toContain(`"host":"host:${process.pid}:`);
  }, 30_000);

  it.runIf(process.platform === "linux")("is not kept by another process that got the holder's pid", async () => {
    // This process runs, but it did not start when the recorded one did.
    writeFileSync(runCallRecordPath(run), JSON.stringify({ schemaVersion: 1, operation: "resume", host: `host:${process.pid}:1`, startedAtMs: 5 }));
    expect((await claimRunCall(run, "resume")).ok).toBe(true);
  });
});
