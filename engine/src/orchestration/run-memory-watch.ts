/**
 * Watches what an engine-run command holds of the machine's memory while it
 * runs; `core/run-memory.ts` decides when that is too much.
 */
import { execFile } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { writeFileSync } from "node:fs";
import { totalmem } from "node:os";
import { promisify } from "node:util";
import {
  exhaustsMachine,
  heldByGroup,
  nearlyExhausted,
  parseMeminfo,
  parseProcessList,
  parseProcessStatus,
  type MachineMemory,
  type ProcessMemory,
} from "../core/run-memory";

/** What one look at the system tells. */
export type MemoryPort = Readonly<{
  machine: () => Promise<MachineMemory | null>;
  processes: () => Promise<readonly ProcessMemory[]>;
}>;

const LOOK_EVERY_MS = 250;

const linuxMemory: MemoryPort = {
  machine: async () => parseMeminfo(await readFile("/proc/meminfo", "utf8")),
  processes: async () => {
    const pids = (await readdir("/proc")).filter((name) => /^\d+$/u.test(name));
    // A process may end between the listing and its reading.
    const read = await Promise.all(pids.map((pid) => readFile(`/proc/${pid}/status`, "utf8").then(parseProcessStatus, () => null)));
    return read.filter((process) => process !== null);
  },
};

const listedMemory: MemoryPort = {
  machine: async () => ({ total: totalmem(), available: null }),
  processes: async () => parseProcessList((await promisify(execFile)("ps", ["-A", "-o", "pgid=,rss="], { maxBuffer: 16 * 1024 * 1024 })).stdout),
};

export const SYSTEM_MEMORY: MemoryPort = process.platform === "linux" ? linuxMemory : listedMemory;

/** What the command led by `leader` holds when it is to be stopped for it, and null otherwise. */
async function exhaustedBy(leader: number, memory: MemoryPort): Promise<number | null> {
  const machine = await memory.machine();
  if (machine === null || !nearlyExhausted(machine)) return null;
  const held = heldByGroup(await memory.processes(), leader);
  return exhaustsMachine(held, machine) ? held : null;
}

export type MemoryWatch = Readonly<{
  /** Settles with the bytes the command held once they exhaust the machine; stays open otherwise. */
  exhausted: Promise<number>;
  stop: () => void;
}>;

/** Look at the command led by `leader` until it exhausts the machine or `stop` is called. */
export function watchRunMemory(leader: number, memory: MemoryPort = SYSTEM_MEMORY): MemoryWatch {
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  const exhausted = new Promise<number>((resolve) => {
    const look = async (): Promise<void> => {
      // A system that cannot be read leaves the command running under its time limit, as before this watch existed.
      const held = await exhaustedBy(leader, memory).catch(() => null);
      if (held !== null) resolve(held);
      else if (!stopped) timer = setTimeout(look, LOOK_EVERY_MS);
    };
    timer = setTimeout(look, LOOK_EVERY_MS);
  });
  return { exhausted, stop: () => { stopped = true; clearTimeout(timer); } };
}

/**
 * Have the kernel take the command and what it starts before any other program,
 * should memory run out faster than the watch looks. Only Linux has this, and
 * a refusal costs only the preference.
 */
export function preferAsOutOfMemoryVictim(leader: number): void {
  if (process.platform !== "linux") return;
  try {
    writeFileSync(`/proc/${leader}/oom_score_adj`, "1000");
  } catch {
    // The command has already ended, or the system does not allow it.
  }
}
