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
 * process: the host has exited. Elsewhere the start is unknown and the pid
 * alone answers.
 */

import { readFileSync } from "node:fs";
import type { HostIdentity, HostProcessObservation } from "../core/roster-liveness";

const describeCause = (cause: unknown): string => cause instanceof Error ? cause.message : String(cause);

/** Field 22 of a `/proc/<pid>/stat` line: the process's start time. The command name (field 2) may hold spaces and parentheses, so fields are counted after its last `)`. */
function startTimeOf(stat: string): string | null {
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  const start = fields[19];
  return start !== undefined && /^[0-9]{1,20}$/u.test(start) ? start : null;
}

type StartRead = Readonly<{ kind: "start"; start: string | null }> | Readonly<{ kind: "gone" }> | Readonly<{ kind: "unreadable"; reason: string }>;

function readStartTime(pid: number): StartRead {
  try {
    return { kind: "start", start: startTimeOf(readFileSync(`/proc/${pid}/stat`, "utf8")) };
  } catch (cause) {
    return (cause as NodeJS.ErrnoException).code === "ENOENT"
      ? { kind: "gone" }
      : { kind: "unreadable", reason: describeCause(cause) };
  }
}

/** This process, as a roster entry's host column records it. */
export function currentHostIdentity(): HostIdentity {
  if (process.platform !== "linux") return Object.freeze({ pid: process.pid, start: null });
  const read = readStartTime(process.pid);
  return Object.freeze({ pid: process.pid, start: read.kind === "start" ? read.start : null });
}

/** Whether a roster entry's host process still runs. Never throws: what cannot be observed is `unobservable`. */
export function observeHostProcess(host: HostIdentity): HostProcessObservation {
  try {
    process.kill(host.pid, 0);
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return { kind: "exited" };
    if (code !== "EPERM") return { kind: "unobservable", reason: describeCause(cause) };
  }
  if (host.start === null) return { kind: "running" };
  const read = readStartTime(host.pid);
  switch (read.kind) {
    case "gone":
      return { kind: "exited" };
    case "unreadable":
      return { kind: "unobservable", reason: read.reason };
    case "start":
      if (read.start === null) return { kind: "unobservable", reason: `cannot parse /proc/${host.pid}/stat` };
      return read.start === host.start ? { kind: "running" } : { kind: "exited" };
    default: {
      const unreachable: never = read;
      return unreachable;
    }
  }
}
