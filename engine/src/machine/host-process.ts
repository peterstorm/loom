/**
 * The host process of a roster entry (ADR-0123): who wrote the entry, and
 * whether that process still runs. Pi writes its roster entries from the
 * process that serves them (the parent for a dispatched subagent call, the
 * child for its own Write Grant), and keeps no transcript the engine can read,
 * so the process is the only liveness evidence a Pi entry has (loom#227).
 *
 * A pid alone can be reused once its process exits, so on Linux the identity
 * carries the process's start time (field 22 of `/proc/<pid>/stat`, in clock
 * ticks since boot) and a running pid with another start time is a different
 * process: the host has exited. Elsewhere the start is `unrecorded` for the
 * platform and the pid alone answers. A Linux start time that cannot be read
 * is recorded as `unreadable` and said on stderr, because the entry's pid
 * reuse is then unguarded.
 *
 * The signal, the `/proc` read and the warning are ports, so every errno the
 * observation can meet is testable without a process that produces it.
 */

import { readFileSync } from "node:fs";
import { describeCause } from "../utils/describe-cause";
import type { HostIdentity, HostProcessObservation, HostStart } from "../core/roster-liveness";

/** What observing a host process touches. */
export type HostProcessPorts = Readonly<{
  platform: NodeJS.Platform;
  /** The pid of the process recording its own identity. */
  selfPid: number;
  /** `process.kill(pid, 0)`: throws ESRCH when no process holds the pid, EPERM when one does that may not be signalled. */
  signal: (pid: number) => void;
  /** The text of `/proc/<pid>/stat`. */
  readStat: (pid: number) => string;
  warn: (line: string) => void;
}>;

const PROCESS_PORTS: HostProcessPorts = Object.freeze({
  platform: process.platform,
  selfPid: process.pid,
  signal: (pid: number) => {
    process.kill(pid, 0);
  },
  readStat: (pid: number) => readFileSync(`/proc/${pid}/stat`, "utf8"),
  warn: (line: string) => {
    process.stderr.write(line);
  },
});

const errnoOf = (cause: unknown): unknown =>
  cause instanceof Error && "code" in cause ? cause.code : undefined;

/** Field 22 of a `/proc/<pid>/stat` line: the process's start time. The command name (field 2) may hold spaces and parentheses, so fields are counted after its last `)`. */
function startTimeOf(stat: string): string | null {
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  const start = fields[19];
  return start !== undefined && /^[0-9]{1,20}$/u.test(start) ? start : null;
}

type StartRead =
  | Readonly<{ kind: "start"; ticks: string }>
  | Readonly<{ kind: "gone" }>
  | Readonly<{ kind: "unreadable"; reason: string }>;

function readStartTime(pid: number, ports: HostProcessPorts): StartRead {
  let stat: string;
  try {
    stat = ports.readStat(pid);
  } catch (cause) {
    return errnoOf(cause) === "ENOENT" ? { kind: "gone" } : { kind: "unreadable", reason: describeCause(cause) };
  }
  const ticks = startTimeOf(stat);
  return ticks === null ? { kind: "unreadable", reason: `cannot parse /proc/${pid}/stat` } : { kind: "start", ticks };
}

function recordedStart(ports: HostProcessPorts): HostStart {
  if (ports.platform !== "linux") return { kind: "unrecorded", why: "platform" };
  const read = readStartTime(ports.selfPid, ports);
  if (read.kind === "start") return { kind: "recorded", ticks: read.ticks };
  const reason = read.kind === "unreadable" ? read.reason : `/proc/${ports.selfPid}/stat is missing`;
  ports.warn(
    `loom: cannot read the start time of host process ${ports.selfPid} (${reason}); ` +
      "its roster entries cannot be told apart from a process that later reuses the pid\n",
  );
  return { kind: "unrecorded", why: "unreadable" };
}

/** This process, as a roster entry's host column records it. */
export function currentHostIdentity(ports: HostProcessPorts = PROCESS_PORTS): HostIdentity {
  return Object.freeze({ pid: ports.selfPid, start: Object.freeze(recordedStart(ports)) });
}

/** A process this one just started, to be told from a later one with its pid. Says nothing when its start time cannot be read: whoever reads the identity sees that. */
export const startedProcessIdentity = (pid: number, ports: HostProcessPorts = PROCESS_PORTS): HostIdentity =>
  currentHostIdentity({ ...ports, selfPid: pid, warn: () => {} });

/** Whether a roster entry's host process still runs. Never throws: what cannot be observed is `unobservable`. */
export function observeHostProcess(host: HostIdentity, ports: HostProcessPorts = PROCESS_PORTS): HostProcessObservation {
  try {
    ports.signal(host.pid);
  } catch (cause) {
    const code = errnoOf(cause);
    if (code === "ESRCH") return { kind: "exited" };
    if (code !== "EPERM") return { kind: "unobservable", reason: describeCause(cause) };
  }
  if (host.start.kind === "unrecorded") return { kind: "running" };
  const expected = host.start.ticks;
  const read = readStartTime(host.pid, ports);
  switch (read.kind) {
    case "gone":
      return { kind: "exited" };
    case "unreadable":
      return { kind: "unobservable", reason: read.reason };
    case "start":
      return read.ticks === expected ? { kind: "running" } : { kind: "exited" };
    default: {
      const unreachable: never = read;
      return unreachable;
    }
  }
}
