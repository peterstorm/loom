/**
 * When an engine-run command takes the machine's memory. A mutant can turn a
 * loop into one that allocates for ever; the kernel then kills whatever it
 * picks, another program of the user's as likely as the command. The engine
 * stops the command first.
 *
 * Pure module: no I/O, no clock, no randomness.
 */

/**
 * One process as the system lists it. `held` is the memory its end gives back, in
 * bytes: on Linux its own memory, swapped out or not. `ps` knows only what is
 * resident, so there swapped or compressed memory is missing and a page two
 * processes share counts twice.
 */
export type ProcessMemory = Readonly<{ group: number; held: number }>;

/** The machine's memory in bytes. `available` is null where the system does not say how much a program could still get. */
export type MachineMemory = Readonly<{ total: number; available: number | null }>;

/** What a command's process group holds, which is what stopping the command gives back. */
export const heldByGroup = (processes: readonly ProcessMemory[], group: number): number =>
  processes.reduce((held, process) => process.group === group ? held + process.held : held, 0);

/** Whether less than a tenth of the memory is left, which is when it matters who holds the rest. So it may be where the system does not say. */
export const nearlyExhausted = ({ total, available }: MachineMemory): boolean => available === null || available * 10 < total;

/**
 * Whether a command holding `held` is to be stopped: the machine is nearly out
 * and the command holds more than a quarter of it. A command that holds less
 * is not what fills the machine. Where what is left is unknown, the command is
 * stopped at three quarters.
 */
export const exhaustsMachine = (held: number, machine: MachineMemory): boolean =>
  machine.available === null ? held * 4 > machine.total * 3 : nearlyExhausted(machine) && held * 4 > machine.total;

/** The value in bytes of a `Name:  123 kB` line, or null when there is none. */
function kilobytes(text: string, name: string): number | null {
  const value = new RegExp(`^${name}:\\s+(\\d+) kB$`, "mu").exec(text)?.[1];
  return value === undefined ? null : Number(value) * 1024;
}

/** What Linux's `/proc/meminfo` says, or null when it does not say it. */
export function parseMeminfo(text: string): MachineMemory | null {
  const total = kilobytes(text, "MemTotal");
  return total === null ? null : Object.freeze({ total, available: kilobytes(text, "MemAvailable") });
}

/** What Linux's `/proc/<pid>/status` says of a process, or null for one without memory of its own (a kernel thread, a zombie) or without a `NSpgid` line. */
export function parseProcessStatus(text: string): ProcessMemory | null {
  // In nested process namespaces the first id is the one the reader knows.
  const group = /^NSpgid:\s+(\d+)/mu.exec(text)?.[1];
  const resident = kilobytes(text, "RssAnon");
  return group === undefined || resident === null ? null
    : Object.freeze({ group: Number(group), held: resident + (kilobytes(text, "VmSwap") ?? 0) });
}

/** What `ps -A -o pgid=,rss=` prints; a line of another shape is left out. */
export const parseProcessList = (text: string): readonly ProcessMemory[] => text.split("\n").flatMap((line) => {
  const [, group, resident] = /^\s*(\d+)\s+(\d+)\s*$/u.exec(line) ?? [];
  return group === undefined || resident === undefined ? [] : [Object.freeze({ group: Number(group), held: Number(resident) * 1024 })];
});

/** `bytes` as an operator reads it. */
export const gigabytes = (bytes: number): string => `${(bytes / 1024 ** 3).toFixed(1)} GB`;
