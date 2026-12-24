/** When an engine-run command is stopped for the machine's memory, and what the system's own text says of it. */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  exhaustsMachine,
  gigabytes,
  heldByGroup,
  nearlyExhausted,
  parseMeminfo,
  parseProcessList,
  parseProcessStatus,
} from "../../src/core/run-memory";

const GB = 1024 ** 3;

describe("exhaustsMachine", () => {
  it.each<[string, number, number, number | null, boolean]>([
    ["the command took what is gone", 23, 32, 1, true],
    ["there is memory left", 23, 32, 8, false],
    ["another program holds the memory", 2, 32, 1, false],
    ["exactly a tenth is left", 23, 30, 3, false],
    ["the command holds exactly a quarter", 8, 32, 1, false],
    ["what is left is unknown and the command holds most of it", 25, 32, null, true],
    ["what is left is unknown and the command holds exactly three quarters", 24, 32, null, false],
  ])("when %s", (_when, held, total, available, expected) => {
    expect(exhaustsMachine(held * GB, { total: total * GB, available: available === null ? null : available * GB })).toBe(expected);
  });

  it("property: never stops a command while more than a tenth is left, and holding more never spares it", () => {
    const size = fc.integer({ min: 1, max: 1_000 });
    fc.assert(fc.property(size, size, size, size, (total, left, held, more) => {
      const machine = { total, available: Math.min(left, total) };
      if (machine.available > total / 10) expect(exhaustsMachine(held, machine)).toBe(false);
      if (exhaustsMachine(held, machine)) {
        expect(nearlyExhausted(machine)).toBe(true);
        expect(exhaustsMachine(held + more, machine)).toBe(true);
      }
    }));
  });
});

describe("heldByGroup", () => {
  it("adds up the group's processes and no other's", () => {
    const processes = [{ group: 7, held: 1 }, { group: 8, held: 10 }, { group: 7, held: 100 }];
    expect(heldByGroup(processes, 7)).toBe(101);
    expect(heldByGroup(processes, 9)).toBe(0);
  });
});

describe("what the system says", () => {
  const status = (lines: readonly string[]): string => `Name:\tnode\n${lines.join("\n")}\nThreads:\t7\n`;

  it("reads /proc/meminfo", () => {
    expect(parseMeminfo("MemTotal:       1000 kB\nMemFree:         20 kB\nMemAvailable:    300 kB\n")).toEqual({ total: 1_024_000, available: 307_200 });
    expect(parseMeminfo("MemTotal:       1000 kB\n")).toEqual({ total: 1_024_000, available: null });
    expect(parseMeminfo("nothing of the kind")).toBeNull();
  });

  it("reads /proc/<pid>/status, swapped-out memory included", () => {
    expect(parseProcessStatus(status(["NSpgid:\t42", "RssAnon:\t  100 kB", "VmSwap:\t  50 kB"]))).toEqual({ group: 42, held: 153_600 });
    expect(parseProcessStatus(status(["NSpgid:\t42\t1", "RssAnon:\t  100 kB"]))).toEqual({ group: 42, held: 102_400 });
  });

  it("leaves out a process with no memory of its own, or no group", () => {
    expect(parseProcessStatus(status(["NSpgid:\t0"]))).toBeNull();
    expect(parseProcessStatus(status(["RssAnon:\t  100 kB"]))).toBeNull();
  });

  it("reads a ps listing, leaving out lines of another shape", () => {
    expect(parseProcessList("  42  100\n 7 0\nPGID RSS\n1 2 3\n\n")).toEqual([{ group: 42, held: 102_400 }, { group: 7, held: 0 }]);
  });

  it("writes bytes as gigabytes", () => {
    expect(gigabytes(23.04 * GB)).toBe("23.0 GB");
  });
});
