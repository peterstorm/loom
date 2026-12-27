/** Taking a run for one call and giving it back, over a real Run Directory and real processes (loom#539, ADR-0201). */

import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { chmodSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { HostProcessObservation } from "../../src/core/roster-liveness";
import { claimRunCall, runCallRecordPath, type RunCallPorts } from "../../src/orchestration/run-call";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";
import { refusal, value } from "../fixtures/parse-result";

const SOURCE = join(import.meta.dirname, "..", "..", "src", "orchestration", "run-call.ts");
const FIRST = Object.freeze({ operation: "resume", host: { pid: 11, start: { kind: "recorded", ticks: "1" } }, startedAtMs: 1_000 });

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
});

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
    const held = value(await claimRunCall(run, "resume", ports(11)));
    expect(held.after).toBeNull();
    expect(record()).toBe('{"schemaVersion":1,"operation":"resume","host":"host:11:1","startedAtMs":1000}');
    await held.release();
    expect(readdirSync(run)).toEqual([]);
  });

  it("is refused to a second call, whose refusal leaves the record as it was", async () => {
    const first = value(await claimRunCall(run, "resume", ports(11)));
    const before = record();
    expect(refusal(await claimRunCall(run, "decide", ports(22)))).toEqual({ kind: "running", holder: FIRST });
    expect(readdirSync(run)).toEqual(["call.json"]);
    expect(record()).toBe(before);
    await first.release();
    expect((await claimRunCall(run, "decide", ports(22))).ok).toBe(true);
  });

  it("goes to the next call when its holder is gone, and the late release of the first leaves it there", async () => {
    const first = value(await claimRunCall(run, "resume", ports(11)));
    expect(value(await claimRunCall(run, "decide", ports(22, { kind: "exited" }))).after).toEqual(FIRST);
    await first.release();
    expect(record()).toContain('"operation":"decide","host":"host:22:1"');
  });

  it("is refused when its record cannot be read as one, or not at all", async () => {
    writeFileSync(runCallRecordPath(run), "{");
    expect(refusal(await claimRunCall(run, "resume", ports(11)))).toEqual({ kind: "unreadable", reason: "it is not JSON" });
    rmSync(runCallRecordPath(run));
    mkdirSync(runCallRecordPath(run));
    expect(refusal(await claimRunCall(run, "resume", ports(11)))).toMatchObject({ kind: "unavailable", reason: expect.any(String) });
  });
});

describe("a Run Directory that takes no record", () => {
  it.skipIf(process.getuid?.() === 0)("goes on without one when it is read-only", async () => {
    chmodSync(run, 0o555);
    const held = value(await claimRunCall(run, "resume", ports(11)));
    await held.release();
    expect([held.after, readdirSync(run)]).toEqual([null, []]);
  });

  it("goes on without one when it is gone", async () => {
    const held = value(await claimRunCall(join(run, "gone"), "resume", ports(11)));
    await held.release();
    expect([held.after, readdirSync(run)]).toEqual([null, []]);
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
    expect(next.after).toMatchObject({ operation: "resume", host: { pid: holder?.child.pid } });
    expect(record()).toContain(`"host":"host:${process.pid}:`);
  }, 30_000);

  it.runIf(process.platform === "linux")("is not kept by another process that got the holder's pid", async () => {
    // This process runs, but it did not start when the recorded one did.
    writeFileSync(runCallRecordPath(run), JSON.stringify({ schemaVersion: 1, operation: "resume", host: `host:${process.pid}:1`, startedAtMs: 5 }));
    expect((await claimRunCall(run, "resume")).ok).toBe(true);
  });
});
