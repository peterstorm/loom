/** Whether a group is still the command's once its leader has ended, and what the system's own text says of a process. */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  groupContinuity, membersOf, parseProcessGroupId, parseProcessStat, parseStartedList, type GroupLook, type GroupMember,
} from "../../src/core/process-group-members";

const seen = (...members: readonly GroupMember[]): GroupLook => ({ kind: "seen", members });
const worker: GroupMember = { pid: 42, started: "900" };

describe("groupContinuity", () => {
  it("proves the group by one process that was in it before and still is", () => {
    expect(groupContinuity(seen({ pid: 41, started: "899" }, worker), seen({ pid: 50, started: "950" }, worker))).toEqual({ kind: "same-group" });
  });

  it("does not take a new process under an old id for the old one", () => {
    const refused = { kind: "unproven", reason: "no process seen in it before is left in it" };
    expect(groupContinuity(seen(worker), seen({ ...worker, started: "901" }))).toEqual(refused);
    expect(groupContinuity(seen(worker), seen({ ...worker, pid: 43 }))).toEqual(refused);
    expect(groupContinuity(seen(worker), seen())).toEqual(refused);
  });

  it("proves nothing from a look that saw nothing, and says which", () => {
    const blind = (reason: string): GroupLook => ({ kind: "not-seen", reason });
    expect(groupContinuity(blind("before"), seen(worker))).toEqual({ kind: "unproven", reason: "before" });
    expect(groupContinuity(seen(worker), blind("now"))).toEqual({ kind: "unproven", reason: "now" });
  });

  it("property: is the same whichever look came first, and never proves a group none of whose processes was seen before", () => {
    const member = fc.record({ pid: fc.integer({ min: 1, max: 4 }), started: fc.constantFrom("1", "2") });
    const members = fc.array(member, { maxLength: 4 });
    fc.assert(fc.property(members, members, (before, now) => {
      const { kind } = groupContinuity(seen(...before), seen(...now));
      expect(groupContinuity(seen(...now), seen(...before)).kind).toBe(kind);
      const names = new Set(before.map(({ pid, started }) => `${pid}@${started}`));
      expect(kind === "unproven").toBe(now.every(({ pid, started }) => !names.has(`${pid}@${started}`)));
    }));
  });
});

describe("the number of a command's group", () => {
  it.each([
    [2, 2], [4_194_304, 4_194_304],
    [1, null], [0, null], [-1, null], [2.5, null], [Number.NaN, null], [Number.POSITIVE_INFINITY, null], [undefined, null],
  ])("is never one that kill takes for other processes: %s", (raw, parsed) => {
    expect(parseProcessGroupId(raw)).toBe(parsed);
  });
});

describe("what the system says of a process", () => {
  it("reads Linux's stat line, whatever the program calls itself", () => {
    const stat = (name: string) => `1348158 (${name}) R 1348154 1348150 1348154 0 -1 4194304 314 0 0 0 0 0 0 0 20 0 1 0 59039371 17354752 1224\n`;
    for (const name of ["head", "a b", "x) R 1 2 3", "new\nline"]) {
      expect(parseProcessStat(stat(name))).toEqual({ pid: 1348158, group: 1348150, started: "59039371" });
    }
    for (const text of ["", "7 (short) S 1 7", "x (head) R 1 7"]) expect(parseProcessStat(text)).toBeNull();
  });

  it("reads what ps lists, and leaves out a line of another shape", () => {
    expect(parseStartedList("    1     1 Thu Dec 17 11:13:06 2026\n 12345  6789 Thu Dec 24 07:10:27 2026  \nps: a warning\n\n")).toEqual([
      { pid: 1, group: 1, started: "Thu Dec 17 11:13:06 2026" },
      { pid: 12345, group: 6789, started: "Thu Dec 24 07:10:27 2026" },
    ]);
  });

  it("takes the processes of one group", () => {
    expect(membersOf([{ ...worker, group: 7 }, { pid: 43, started: "901", group: 8 }], 7)).toEqual([worker]);
  });
});
