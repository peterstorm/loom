/**
 * The host process of a Pi roster entry (ADR-0123, loom#227): its pid and
 * kernel start time identify the process exactly, so a dead Pi host is gone
 * and a process that later reuses its pid is never taken for it. The kill and
 * /proc reads are injected, so every errno the shell can meet is pinned here.
 */
import { describe, expect, it } from "vitest";
import {
  currentHostIdentity,
  observeHostProcess,
  startedProcessIdentity,
  type HostProcessPorts,
} from "../../src/machine/host-process";
import type { HostIdentity } from "../../src/core/roster-liveness";

const errno = (code: string): NodeJS.ErrnoException => Object.assign(new Error(`${code}: fixture`), { code });
const throwing = (code: string) => (): never => {
  throw errno(code);
};

/** A `/proc/<pid>/stat` line: `pid (comm) state` then fields 4..21, then field 22 (the start time). */
const statLine = (pid: number, comm: string, start: string): string =>
  `${pid} (${comm}) S ${Array.from({ length: 18 }, (_unused, index) => index + 1).join(" ")} ${start} 4096 77 18446744073709551615\n`;

const ports = (overrides: Partial<HostProcessPorts> = {}): HostProcessPorts & { warnings: string[] } => {
  const warnings: string[] = [];
  return {
    platform: "linux",
    selfPid: 4242,
    signal: () => undefined,
    readStat: (pid) => statLine(pid, "node", "98765"),
    warn: (line) => {
      warnings.push(line);
    },
    ...overrides,
    warnings,
  };
};

const RECORDED: HostIdentity = { pid: 4242, start: { kind: "recorded", ticks: "98765" } };
const UNRECORDED: HostIdentity = { pid: 4242, start: { kind: "unrecorded", why: "unreadable" } };

describe("observeHostProcess", () => {
  it("is running while the pid exists and its start time matches", () => {
    expect(observeHostProcess(RECORDED, ports())).toEqual({ kind: "running" });
  });

  it("is exited when the pid cannot be signalled because no process holds it (ESRCH)", () => {
    expect(observeHostProcess(RECORDED, ports({ signal: throwing("ESRCH") }))).toEqual({ kind: "exited" });
  });

  it("counts a pid it may not signal (EPERM) as existing, and checks its start time", () => {
    expect(observeHostProcess(RECORDED, ports({ signal: throwing("EPERM") }))).toEqual({ kind: "running" });
    expect(observeHostProcess(UNRECORDED, ports({ signal: throwing("EPERM") }))).toEqual({ kind: "running" });
  });

  it("is exited when another process reuses the pid: its start time differs", () => {
    expect(observeHostProcess(RECORDED, ports({ readStat: (pid) => statLine(pid, "bash", "11111") }))).toEqual({ kind: "exited" });
  });

  it("is exited when the process ends between the signal and the read (ENOENT)", () => {
    expect(observeHostProcess(RECORDED, ports({ readStat: throwing("ENOENT") }))).toEqual({ kind: "exited" });
  });

  it("is unobservable when the stat cannot be read, or the signal fails some other way", () => {
    expect(observeHostProcess(RECORDED, ports({ readStat: throwing("EACCES") })))
      .toEqual({ kind: "unobservable", reason: "EACCES: fixture" });
    expect(observeHostProcess(RECORDED, ports({ signal: throwing("EINVAL") })))
      .toEqual({ kind: "unobservable", reason: "EINVAL: fixture" });
    expect(observeHostProcess(RECORDED, ports({ readStat: () => "garbage" })))
      .toEqual({ kind: "unobservable", reason: "cannot parse /proc/4242/stat" });
  });

  it("reads field 22 after the last parenthesis, whatever spaces and parentheses the command name holds", () => {
    for (const comm of ["node", "my proc", "a) b (c", ")(", "pi (subagent) worker"]) {
      expect(observeHostProcess(RECORDED, ports({ readStat: (pid) => statLine(pid, comm, "98765") }))).toEqual({ kind: "running" });
      expect(observeHostProcess(RECORDED, ports({ readStat: (pid) => statLine(pid, comm, "98766") }))).toEqual({ kind: "exited" });
    }
  });

  it("cannot tell a reused pid from its host without a recorded start time: it answers running", () => {
    expect(observeHostProcess(UNRECORDED, ports({ readStat: (pid) => statLine(pid, "bash", "11111") }))).toEqual({ kind: "running" });
  });

  it("observes this very process as running, through the real ports", () => {
    expect(observeHostProcess(currentHostIdentity())).toEqual({ kind: "running" });
  });
});

describe("startedProcessIdentity", () => {
  it("records the pid and start time of the process it is given", () => {
    expect(startedProcessIdentity(77, ports({ readStat: (pid) => statLine(pid, "node", String(pid * 2)) })))
      .toEqual({ pid: 77, start: { kind: "recorded", ticks: "154" } });
  });

  it("marks an unreadable start time without the roster's warning", () => {
    const observed = ports({ readStat: throwing("EACCES") });
    expect(startedProcessIdentity(77, observed)).toEqual({ pid: 77, start: { kind: "unrecorded", why: "unreadable" } });
    expect(observed.warnings).toEqual([]);
  });
});

describe("currentHostIdentity", () => {
  it("records this process's pid and start time", () => {
    const observed = ports();
    expect(currentHostIdentity(observed)).toEqual(RECORDED);
    expect(observed.warnings).toEqual([]);
  });

  it("records a platform without /proc as such, silently", () => {
    const observed = ports({ platform: "darwin", readStat: throwing("ENOENT") });
    expect(currentHostIdentity(observed)).toEqual({ pid: 4242, start: { kind: "unrecorded", why: "platform" } });
    expect(observed.warnings).toEqual([]);
  });

  it("marks an unreadable start time and says so, because pid reuse is then unguarded", () => {
    const observed = ports({ readStat: throwing("EACCES") });
    expect(currentHostIdentity(observed)).toEqual(UNRECORDED);
    expect(observed.warnings).toEqual([
      "loom: cannot read the start time of host process 4242 (EACCES: fixture); its roster entries cannot be told apart from a process that later reuses the pid\n",
    ]);
  });

  it("marks an unparseable start time the same way", () => {
    const observed = ports({ readStat: () => "garbage" });
    expect(currentHostIdentity(observed)).toEqual(UNRECORDED);
    expect(observed.warnings).toHaveLength(1);
  });
});
