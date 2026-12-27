/**
 * Whether a process group is still the one a command was started in, once the
 * process that led it has ended. Its number alone does not say so: a group
 * whose last process ends frees it. The kernel gives a number to no new process
 * while a process of that group is left, so one process seen in the group
 * before, and still in it, proves the group was there all along.
 *
 * Pure module: no I/O, no clock, no randomness.
 */

/**
 * The number of the process group of a command, which is the pid of the first
 * process in it. Never 0 or 1: to `kill`, group 0 is the caller's own, and
 * `-1` is every process it may signal.
 */
export type ProcessGroupId = number & Readonly<{ __brand: "ProcessGroupId" }>;

export const parseProcessGroupId = (raw: number | undefined): ProcessGroupId | null =>
  raw !== undefined && Number.isSafeInteger(raw) && raw > 1 ? raw as ProcessGroupId : null;

/** What is known of a group whose first process has ended. `recycled-leader`: another process has its number, which the kernel gives out only once the group is gone. */
export type ClosedProcessGroupObservation =
  | Readonly<{ kind: "gone"; reason: "absent" | "recycled-leader" }>
  | Readonly<{ kind: "surviving-descendants" }>
  | Readonly<{ kind: "unconfirmed"; reason: "foreign-eperm" }>
  | Readonly<{ kind: "error"; message: string }>;

/** One process of a group. The time it started tells it from a later process given the same id, as finely as the system gives that time: in clock ticks on Linux, in seconds from `ps`. */
export type GroupMember = Readonly<{ pid: number; started: string }>;

/** What a look at the processes of a group told. */
export type GroupLook =
  | Readonly<{ kind: "seen"; members: readonly GroupMember[] }>
  | Readonly<{ kind: "not-seen"; reason: string }>;

export type GroupContinuity =
  | Readonly<{ kind: "same-group" }>
  | Readonly<{ kind: "unproven"; reason: string }>;

const unproven = (reason: string): GroupContinuity => Object.freeze({ kind: "unproven", reason });

/** Whether a process seen `before`, while the group was certainly the command's, is in the group `now`. */
export function groupContinuity(before: GroupLook, now: GroupLook): GroupContinuity {
  if (before.kind === "not-seen") return unproven(before.reason);
  if (now.kind === "not-seen") return unproven(now.reason);
  return now.members.some(({ pid, started }) => before.members.some((member) => member.pid === pid && member.started === started))
    ? Object.freeze({ kind: "same-group" })
    : unproven("no process seen in it before is left in it");
}

/** A process and the group it is in. */
export type GroupedProcess = GroupMember & Readonly<{ group: number }>;

export const membersOf = (processes: readonly GroupedProcess[], group: number): readonly GroupMember[] =>
  processes.filter((process) => process.group === group).map(({ pid, started }) => Object.freeze({ pid, started }));

/** What Linux's `/proc/<pid>/stat` says of a process, or null when it is of another shape. */
export function parseProcessStat(text: string): GroupedProcess | null {
  // The second field is the program's name in brackets, which may itself hold spaces and brackets: the rest starts after the last one.
  const match = /^(\d+) \(.*\) \S (?:-?\d+) (\d+) (?:-?\d+ ){16}(\d+) /su.exec(text);
  return match === null ? null : Object.freeze({ pid: Number(match[1]), group: Number(match[2]), started: match[3] ?? "" });
}

/** What `ps -A -o pid=,pgid=,lstart=` prints; a line of another shape is left out. */
export const parseStartedList = (text: string): readonly GroupedProcess[] => text.split("\n").flatMap((line) => {
  const match = /^\s*(\d+)\s+(\d+)\s+(\S.*?)\s*$/u.exec(line);
  return match === null ? [] : [Object.freeze({ pid: Number(match[1]), group: Number(match[2]), started: match[3] ?? "" })];
});
