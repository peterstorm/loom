/** What a call's end does to its own process, with the files and the exit faked (loom#544, ADR-0201). */

import { afterEach, describe, expect, it, vi } from "vitest";
import { PROCESS_PORTS } from "../../src/orchestration/call-end";

const files = vi.hoisted(() => ({ read: vi.fn<(...args: readonly unknown[]) => string>(), write: vi.fn<(...args: readonly unknown[]) => number>() }));
vi.mock("node:fs", async (original) => ({ ...await original<typeof import("node:fs")>(), readFileSync: files.read, writeSync: files.write }));

const fails = (): never => { throw new Error("EIO"); };

afterEach(() => {
  vi.restoreAllMocks();
  files.read.mockReset();
  files.write.mockReset();
});

describe("the process of a call", () => {
  it("reads which signals it ignores, and knows of none where the system does not say", () => {
    files.read.mockReturnValueOnce("SigIgn:\t1\n").mockImplementationOnce(fails);
    expect(PROCESS_PORTS.processStatus()).toBe("SigIgn:\t1\n");
    expect(PROCESS_PORTS.processStatus()).toBeNull();
    expect(files.read.mock.calls).toEqual([["/proc/self/status", "utf8"], ["/proc/self/status", "utf8"]]);
  });

  it("hears a signal from when it listens until it stops", () => {
    const heard = vi.fn<() => void>();
    PROCESS_PORTS.listen("SIGHUP", heard);
    expect(process.listeners("SIGHUP")).toContain(heard);
    PROCESS_PORTS.unlisten("SIGHUP", heard);
    expect(process.listeners("SIGHUP")).not.toContain(heard);
  });

  it("writes its last line to stderr at once, and goes on when nobody can read it", () => {
    files.write.mockReturnValueOnce(1).mockImplementationOnce(fails);
    PROCESS_PORTS.say("the end");
    PROCESS_PORTS.say("the end again");
    expect(files.write.mock.calls).toEqual([[process.stderr.fd, "the end\n"], [process.stderr.fd, "the end again\n"]]);
  });

  it("exits with the status it is given", () => {
    const exit = vi.spyOn(process, "exit").mockImplementation(fails);
    expect(() => { PROCESS_PORTS.exit(143); }).toThrow("EIO");
    expect(exit.mock.calls).toEqual([[143]]);
  });
});
