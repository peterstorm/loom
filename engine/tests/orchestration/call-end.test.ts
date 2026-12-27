/** The order in which a call that is told to end does so, over fake ports (loom#544, ADR-0201). */

import { setImmediate, setTimeout } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import type { EndingSignal } from "../../src/core/call-end";
import { createCallEnd, type CallEnd, type CommandControl } from "../../src/orchestration/call-end";
import { groupId } from "../fixtures/process-group-id";

/** A call whose signals the test sends. `log` is all that happened, in order. */
function call({ obeying = true } = {}): Readonly<{ end: CallEnd; send: (signal: EndingSignal) => void; heard: () => readonly string[]; log: string[] }> {
  const listeners = new Map<EndingSignal, () => void>();
  const log: string[] = [];
  const end = createCallEnd({
    processStatus: () => "SigIgn:\t0000000000000001\n",
    listen: (signal, listener) => { listeners.set(signal, listener); },
    unlisten: (signal, listener) => { if (listeners.get(signal) === listener) listeners.delete(signal); },
    say: (line) => { log.push(line); },
    exit: (status) => { log.push(`exit ${status}`); },
  });
  if (obeying) end.obeySignals();
  return { end, send: (signal) => { listeners.get(signal)?.(); }, heard: () => [...listeners.keys()], log };
}

const nothingLeft = (): null => null;
const ENDED = '{"kind":"call-ended-by-signal","signal":"SIGTERM","note":"the command it was running, if any, was ended too and decided nothing"}';
const endedWith = (left: string): string => '{"kind":"call-ended-by-signal","signal":"SIGTERM",' +
  `"note":"the command it was running, if any, decided nothing, and a command it started may still run: ${left}"}`;

/** A command that runs until it is cancelled, and then takes a moment to end. */
const untilCancelled = (log: string[]) => ({ cancel }: CommandControl): Promise<string> => new Promise((resolve) => {
  cancel.addEventListener("abort", () => {
    log.push("cancelled");
    void setTimeout(20).then(() => { log.push("command ended"); resolve("cancelled"); });
  });
});

describe("a call that no signal ends", () => {
  it("hands on what its commands and its work return, and listens only meanwhile", async () => {
    const { end, heard, log } = call();
    expect(heard()).toEqual([]);
    const seen: (readonly string[])[] = [];
    expect(await end.during({ ended: () => { log.push("duty"); } }, async () => {
      seen.push(heard());
      return end.command(async () => { seen.push(heard()); return 7; }, nothingLeft);
    })).toBe(7);
    expect(seen).toEqual([["SIGINT", "SIGTERM"], ["SIGINT", "SIGTERM"]]);
    expect(heard()).toEqual([]);
    expect(log).toEqual([]);
  });

  it("listens before the first step of each command", async () => {
    const { end, heard } = call();
    for (const name of ["first", "second"]) {
      const running = end.command(async () => name, nothingLeft);
      expect(heard()).toEqual(["SIGINT", "SIGTERM"]);
      expect(await running).toBe(name);
      expect(heard()).toEqual([]);
    }
  });

  it("never stops listening between the commands of a duty, for a signal would then end it at once", async () => {
    const changes: string[] = [];
    const end = createCallEnd({
      processStatus: () => null,
      listen: (signal) => { changes.push(`+${signal}`); },
      unlisten: (signal) => { changes.push(`-${signal}`); },
      say: () => {},
      exit: () => {},
    });
    end.obeySignals();
    await end.during({ ended: () => {} }, async () => {
      await end.command(async () => {}, nothingLeft);
      await end.command(async () => {}, nothingLeft);
    });
    expect(changes).toEqual(["+SIGHUP", "+SIGINT", "+SIGTERM", "-SIGHUP", "-SIGINT", "-SIGTERM"]);
  });

  it("hands on what they throw", async () => {
    const { end, heard } = call();
    await expect(end.command(async () => { throw new Error("no shell"); }, nothingLeft)).rejects.toThrow("no shell");
    await expect(end.during({ ended: () => {} }, async () => { throw new Error("no work"); })).rejects.toThrow("no work");
    expect(heard()).toEqual([]);
  });

  it("tells every duty the group a command got", async () => {
    const { end } = call();
    const told: string[] = [];
    await end.during({ started: (group) => { told.push(`outer ${group}`); }, ended: () => {} }, () =>
      end.during({ ended: () => {} }, () => end.command(async ({ started }) => { started(groupId(55)); }, nothingLeft)));
    expect(told).toEqual(["outer 55"]);
  });

  it("does not listen at all in a process that is not the engine's own", async () => {
    const { end, heard } = call({ obeying: false });
    await end.command(async () => { expect(heard()).toEqual([]); }, nothingLeft);
  });

  it("hands on what is observed, or what that throws", async () => {
    const { end } = call();
    expect(await end.unlessEnding(() => 7)).toBe(7);
    expect(await end.unlessEnding(async () => 8)).toBe(8);
    await expect(end.unlessEnding(() => { throw new Error("no Git"); })).rejects.toThrow("no Git");
  });

  it("knows for good why a command that has settled may still run", async () => {
    const { end } = call();
    expect(end.leftCommands()).toEqual([]);
    await end.command(async () => "stuck", (result) => `group 5 is ${result}`);
    await end.command(async () => "gone", nothingLeft);
    await end.command(async () => { throw new Error("lost it"); }, nothingLeft).catch(() => {});
    expect(end.leftCommands()).toEqual(["group 5 is stuck", "lost it"]);
  });
});

describe("a call that a signal ends", () => {
  it("cancels its command, waits for it, does its duties from the inside out, and exits with the signal's status", async () => {
    const { end, send, log } = call();
    const goesOn = (): void => { log.push("went on"); };
    void end.during({ ended: () => { log.push("outer duty"); } }, () =>
      end.during({ ended: async () => { await setImmediate(); log.push("inner duty"); } }, () =>
        end.command(untilCancelled(log), nothingLeft))).finally(goesOn);
    await setImmediate();
    send("SIGTERM");
    send("SIGINT"); // An impatient second one.
    await setTimeout(60);
    expect(log).toEqual(["cancelled", "command ended", "inner duty", "outer duty", ENDED, "exit 143"]);
  });

  it("starts no further command, and lets nothing go on that asks first", async () => {
    const { end, send, log } = call();
    void end.during({ ended: () => {} }, () => setTimeout(1_000));
    send("SIGINT");
    void end.command(async () => { log.push("started"); }, nothingLeft).finally(() => { log.push("command returned"); });
    void end.unlessEnding(() => 7).then(() => { log.push("recorded"); });
    await setTimeout(30);
    expect(log).toEqual([ENDED.replace("SIGTERM", "SIGINT"), "exit 130"]);
  });

  it.each([
    ["shows", () => "what the same Ctrl-C broke"],
    ["throws", () => { throw new Error("what the same Ctrl-C broke"); }],
  ])("hands on nothing that an observation %s while the signal waits to be heard", async (_what, show) => {
    const { end, send, log } = call();
    void end.during({ ended: () => {} }, () => end.unlessEnding(() => {
      globalThis.setImmediate(() => { send("SIGTERM"); });
      return show();
    }).finally(() => { log.push("went on"); }));
    await setTimeout(30);
    expect(log).toEqual([ENDED, "exit 143"]);
  });

  it("does not hand on what a command decided while the signal waited to be heard", async () => {
    const { end, send, log } = call();
    // The signal's listener runs at the next turn, after the promises of the finished command.
    void end.command(async () => { globalThis.setImmediate(() => { send("SIGTERM"); }); return "failed for the same Ctrl-C"; }, nothingLeft)
      .then(() => { log.push("recorded"); });
    await setTimeout(30);
    expect(log).toEqual([ENDED, "exit 143"]);
  });

  it.each([
    ["says so", async () => "stuck", "group 5 is stuck"],
    ["throws", async () => { throw new Error("lost it"); }, "lost it"],
  ])("lets its duties, and the operator, know of a command that %s and may still run", async (_what, result, reason) => {
    const { end, send, log } = call();
    void end.during({ ended: () => { log.push(`left: ${end.leftCommands().join()}`); } }, () =>
      end.command<string>(async ({ cancel }) => {
        await new Promise((resolve) => { cancel.addEventListener("abort", resolve); });
        return result();
      }, () => "group 5 is stuck"));
    await setImmediate();
    send("SIGTERM");
    await setTimeout(30);
    expect(log).toEqual([`left: ${reason}`, endedWith(reason), "exit 143"]);
  });

  it("still tells of a command that settled before the signal, beside the one it cancels", async () => {
    const { end, send, log } = call();
    void end.during({ ended: () => { log.push(`left: ${end.leftCommands().join()}`); } }, async () => {
      await end.command(async () => {}, () => "group 5 is stuck");
      await end.command(untilCancelled(log), nothingLeft);
    });
    await setTimeout(30);
    send("SIGTERM");
    await setTimeout(60);
    expect(log).toEqual(["cancelled", "command ended", "left: group 5 is stuck", endedWith("group 5 is stuck"), "exit 143"]);
  });

  it("says which duty failed, does the others, and still exits", async () => {
    const { end, send, log } = call();
    void end.during({ ended: () => { log.push("outer duty"); } }, () =>
      end.during({ ended: () => { throw new Error("EBUSY"); } }, () => setTimeout(1_000)));
    await setImmediate();
    send("SIGTERM");
    await setTimeout(30);
    expect(log).toEqual(['{"kind":"call-end-incomplete","reason":"EBUSY"}', "outer duty", ENDED, "exit 143"]);
  });
});
