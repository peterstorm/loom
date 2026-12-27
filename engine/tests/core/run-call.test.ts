/** One engine call drives a run at a time: the record and the decision (loom#539, ADR-0201). */

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { ClosedProcessGroupObservation, ProcessGroupId } from "../../src/core/process-group-members";
import {
  commandsCarriedOver,
  decideRunCall,
  describeRunCallRefusal,
  isRunCallEntry,
  leftCommand,
  parseRunCall,
  renderRunCall,
  RUN_CALL_OPERATIONS,
  runCallTakeNotice,
  type LeftCommand,
  type RunCall,
  type RunCallObservation,
  type RunCallTake,
  type StartedCommand,
} from "../../src/core/run-call";
import type { HostProcessObservation, HostStart } from "../../src/core/roster-liveness";

const hostStarts: fc.Arbitrary<HostStart> = fc.oneof(
  fc.bigInt({ min: 0n, max: 10n ** 19n }).map((ticks): HostStart => ({ kind: "recorded", ticks: String(ticks) })),
  fc.constantFrom<HostStart[]>({ kind: "unrecorded", why: "platform" }, { kind: "unrecorded", why: "unreadable" }),
);
const calls: fc.Arbitrary<RunCall> = fc.record({
  operation: fc.constantFrom(...RUN_CALL_OPERATIONS),
  host: fc.record({ pid: fc.integer({ min: 1, max: 9_999_999_999 }), start: hostStarts }),
  startedAtMs: fc.integer({ min: 0, max: 8_640_000_000_000_000 }),
  commands: fc.array(fc.record({ pid: fc.integer({ min: 2, max: 9_999_999_999 }).map((pid) => pid as ProcessGroupId), start: hostStarts })),
});

const GROUP = 555 as ProcessGroupId;
const OTHER_GROUP = 666 as ProcessGroupId;
const COMMAND: StartedCommand = { pid: GROUP, start: { kind: "recorded", ticks: "88" } };
const OTHER_COMMAND: StartedCommand = { pid: OTHER_GROUP, start: { kind: "unrecorded", why: "platform" } };
const HOLDER: RunCall = {
  operation: "resume", host: { pid: 4242, start: { kind: "recorded", ticks: "77" } }, startedAtMs: Date.UTC(2026, 11, 27, 3, 11, 4), commands: [COMMAND, OTHER_COMMAND],
};
const RUNS: LeftCommand = { kind: "runs", group: GROUP };
const MAY_RUN: LeftCommand = { kind: "may-run", group: OTHER_GROUP, reason: "EIO" };
const WIRE = { schemaVersion: 1, operation: "resume", host: "host:4242:77", startedAtMs: 5 };

describe("the record of a call", () => {
  it("is read back as the call that was written, which can always be described", () => {
    fc.assert(fc.property(calls, (call) => {
      expect(parseRunCall(renderRunCall(call))).toEqual({ ok: true, value: call });
      expect(describeRunCallRefusal("run.a", { kind: "running", holder: call }, "/r/call.json")).toContain(`kill ${call.host.pid}`);
    }));
  });

  it.each([["empty", ""], ["blank", " \n"], ["zeroed by a power loss", "\0\0\0\0"]])("names no call when it is %s", (_what, text) => {
    expect(parseRunCall(text)).toEqual({ ok: true, value: null });
  });

  it.each([
    ["not JSON", "{", "it is not JSON"],
    ["not a record", "7", "it is not a call record this engine knows"],
    ["of another version", JSON.stringify({ ...WIRE, schemaVersion: 2 }), "it is not a call record this engine knows"],
    ["with a field more", JSON.stringify({ ...WIRE, token: "x" }), "it is not a call record this engine knows"],
    ["of an unknown operation", JSON.stringify({ ...WIRE, operation: "inspect" }), "it names no known operation or no process"],
    ["with a malformed process", JSON.stringify({ ...WIRE, host: "host:0:77" }), "it names no known operation or no process"],
    ["with a process that is no text", JSON.stringify({ ...WIRE, host: 4242 }), "it names no known operation or no process"],
    ["with a command that is no process", JSON.stringify({ ...WIRE, commands: ["host:555:88", "host:0:77"] }), "it does not say which commands the call ran"],
    ["with a command whose group kill takes for every process", JSON.stringify({ ...WIRE, commands: ["host:1:77"] }), "it does not say which commands the call ran"],
    ["with a command that is no text", JSON.stringify({ ...WIRE, commands: [555] }), "it does not say which commands the call ran"],
    ["with commands that are no list", JSON.stringify({ ...WIRE, commands: "host:555:88" }), "it does not say which commands the call ran"],
    ["with a time that is no number", JSON.stringify({ ...WIRE, startedAtMs: "5" }), "it does not say when the call started"],
    ["with a time between milliseconds", JSON.stringify({ ...WIRE, startedAtMs: 5.5 }), "it does not say when the call started"],
    ["with a time before 1970", JSON.stringify({ ...WIRE, startedAtMs: -1 }), "it does not say when the call started"],
    ["with a time no date holds", JSON.stringify({ ...WIRE, startedAtMs: 8_640_000_000_000_001 }), "it does not say when the call started"],
  ])("is refused when it is %s", (_what, text, error) => {
    expect(parseRunCall(text)).toEqual({ ok: false, error });
  });

  it("is told from the other entries of a Run Directory, with its lock and the leaves both are written through", () => {
    const own = ["call.json", "call.json.tmp-1-2-x", "call.lock", "call.lock.recovery", "call.lock.tomb-1-2-x"];
    expect([...own, "program.json", "call", "call.jsonl", "recall.json"].filter(isRunCallEntry)).toEqual(own);
  });
});

describe("what is left of a command", () => {
  const GONE: ClosedProcessGroupObservation = { kind: "gone", reason: "absent" };
  const OTHERS = "its first process has ended, and others are in the group";
  const mayRun = (reason: string): LeftCommand => ({ kind: "may-run", group: GROUP, reason });

  it.each<[HostProcessObservation, HostStart["kind"], ClosedProcessGroupObservation, LeftCommand | null]>([
    [{ kind: "running" }, "recorded", GONE, RUNS],
    [{ kind: "running" }, "unrecorded", GONE, mayRun("when process 555 started is not on record")],
    [{ kind: "unobservable", reason: "EIO" }, "recorded", GONE, mayRun("EIO")],
    [{ kind: "unobservable", reason: "EIO" }, "unrecorded", GONE, mayRun("EIO")],
    [{ kind: "exited" }, "recorded", GONE, null],
    [{ kind: "exited" }, "unrecorded", GONE, null],
    [{ kind: "exited" }, "recorded", { kind: "gone", reason: "recycled-leader" }, null],
    [{ kind: "exited" }, "recorded", { kind: "surviving-descendants" }, mayRun(OTHERS)],
    [{ kind: "exited" }, "recorded", { kind: "unconfirmed", reason: "foreign-eperm" }, mayRun(OTHERS)],
    [{ kind: "exited" }, "recorded", { kind: "error", message: "EINVAL" }, mayRun("EINVAL")],
  ])("when its first process is %j, its start %s, and its group %j", (first, start, whole, left) => {
    const command: StartedCommand = { pid: GROUP, start: start === "recorded" ? COMMAND.start : OTHER_COMMAND.start };
    expect(leftCommand(command, first, whole)).toEqual(left);
  });
});

describe("the commands of the call before", () => {
  it.each<[RunCallTake, readonly StartedCommand[]]>([
    [{ kind: "free" }, []],
    [{ kind: "forced-past-unreadable", reason: "it is not JSON" }, []],
    [{ kind: "forced-past-unobservable", holder: HOLDER, reason: "EIO" }, [COMMAND, OTHER_COMMAND]],
    [{ kind: "holder-exited", holder: HOLDER, left: [] }, []],
    [{ kind: "holder-exited", holder: HOLDER, left: [MAY_RUN] }, [OTHER_COMMAND]],
    [{ kind: "holder-exited", holder: HOLDER, left: [RUNS, MAY_RUN] }, [COMMAND, OTHER_COMMAND]],
  ])("stay on record unless they are known to be gone: %j", (why, carried) => {
    expect(commandsCarriedOver(why)).toEqual(carried);
  });
});

describe("whether another call may take the run", () => {
  const recorded = (process: Extract<RunCallObservation, { kind: "recorded" }>["process"]): RunCallObservation =>
    ({ kind: "recorded", call: HOLDER, process });
  const driving = RUN_CALL_OPERATIONS.filter((operation) => operation !== "abandon");

  it.each(RUN_CALL_OPERATIONS)("%s takes a free run and one whose holder has ended, and never one whose holder runs", (operation) => {
    expect(decideRunCall(operation, { kind: "none" })).toEqual({ kind: "take", why: { kind: "free" } });
    expect(decideRunCall(operation, { kind: "holder-exited", call: HOLDER, left: [] }))
      .toEqual({ kind: "take", why: { kind: "holder-exited", holder: HOLDER, left: [] } });
    expect(decideRunCall(operation, recorded({ kind: "running" }))).toEqual({ kind: "refuse", refusal: { kind: "running", holder: HOLDER } });
  });

  it.each(driving)("%s waits for a person when the holder cannot be told", (operation) => {
    expect(decideRunCall(operation, recorded({ kind: "unobservable", reason: "EIO" })))
      .toEqual({ kind: "refuse", refusal: { kind: "unobservable", holder: HOLDER, reason: "EIO" } });
    expect(decideRunCall(operation, { kind: "unreadable", reason: "it is not JSON" }))
      .toEqual({ kind: "refuse", refusal: { kind: "unreadable", reason: "it is not JSON" } });
  });

  it.each(driving)("%s does not go beside a command the lost call left, or may have left", (operation) => {
    for (const left of [[RUNS], [MAY_RUN], [RUNS, MAY_RUN]]) {
      expect(decideRunCall(operation, { kind: "holder-exited", call: HOLDER, left }))
        .toEqual({ kind: "refuse", refusal: { kind: "command-left", holder: HOLDER, left } });
    }
  });

  it("abandon ends a run whose lost call left a command", () => {
    expect(decideRunCall("abandon", { kind: "holder-exited", call: HOLDER, left: [RUNS] }))
      .toEqual({ kind: "take", why: { kind: "holder-exited", holder: HOLDER, left: [RUNS] } });
  });

  it("abandon ends a run whose holder cannot be told", () => {
    expect(decideRunCall("abandon", recorded({ kind: "unobservable", reason: "EIO" })))
      .toEqual({ kind: "take", why: { kind: "forced-past-unobservable", holder: HOLDER, reason: "EIO" } });
    expect(decideRunCall("abandon", { kind: "unreadable", reason: "it is not JSON" }))
      .toEqual({ kind: "take", why: { kind: "forced-past-unreadable", reason: "it is not JSON" } });
  });
});

describe("what is said of a run taken from another call", () => {
  const named = { runId: "run.a", operation: "resume", pid: 4242, since: "2026-12-27T03:11:04.000Z" };

  it.each<[RunCallTake, object | null]>([
    [{ kind: "free" }, null],
    [{ kind: "holder-exited", holder: HOLDER, left: [] },
      { kind: "run-call-taken-over", ...named, note: "that call ended without giving the run back" }],
    [{ kind: "holder-exited", holder: HOLDER, left: [RUNS, MAY_RUN] },
      { kind: "run-call-taken-over", ...named,
        note: "that call ended without giving the run back; a command of this run still runs in process group 555; `kill -- -555` ends it; " +
          "a command of this run may still run in process group 666 (EIO); `pgrep -l -g 666` lists the group, and `kill -- -666` ends it" }],
    [{ kind: "forced-past-unobservable", holder: HOLDER, reason: "EIO" },
      { kind: "run-call-forced", ...named, reason: "EIO", note: "whether that call has ended cannot be told; it may still be working on the run" }],
    [{ kind: "forced-past-unreadable", reason: "it is not JSON" },
      { kind: "run-call-forced", runId: "run.a", reason: "it is not JSON",
        note: "the record of the call that has the run cannot be read; a call may still be working on the run" }],
  ])("claims no more than is known: %j", (why, notice) => {
    expect(runCallTakeNotice("run.a", why)).toEqual(notice);
  });
});

describe("a refusal in words", () => {
  const said = "run run.a takes one call at a time, and nothing was changed: ";
  const holder = "`resume` (process 4242, since 2026-12-27T03:11:04.000Z)";

  it.each([
    [{ kind: "running", holder: HOLDER }, `${holder} is still working on it. Wait for that call to finish. If it hangs, end it with \`kill 4242\`, ` +
      "which ends the check it runs too, then repeat this command. If process 4242 is not that call, remove /r/call.json"],
    [{ kind: "command-left", holder: HOLDER, left: [RUNS] },
      `${holder} ended without giving the run back, and a command of this run still runs in process group 555; \`kill -- -555\` ends it. ` +
      "Wait for it to end, or end it, then repeat this command. If the processes in that group are not the command's, remove /r/call.json"],
    [{ kind: "command-left", holder: HOLDER, left: [RUNS, MAY_RUN] },
      `${holder} ended without giving the run back, and a command of this run still runs in process group 555; \`kill -- -555\` ends it; ` +
      "a command of this run may still run in process group 666 (EIO); `pgrep -l -g 666` lists the group, and `kill -- -666` ends it. " +
      "Wait for it to end, or end it, then repeat this command. If the processes in that group are not the command's, remove /r/call.json"],
    [{ kind: "unobservable", holder: HOLDER, reason: "EIO" },
      `${holder} has it, and whether that process still runs cannot be told (EIO). Once you know it has ended, remove /r/call.json`],
    [{ kind: "unreadable", reason: "it is not JSON" },
      "the record of the call that has it cannot be read: it is not JSON. Once you know that no call works on this run, remove /r/call.json"],
    [{ kind: "unavailable", reason: "ENOSPC" }, "whether another call has it cannot be recorded in /r/call.json: ENOSPC"],
  ] as const)("names the holder and the way out: %j", (refusal, why) => {
    expect(describeRunCallRefusal("run.a", refusal, "/r/call.json")).toBe(`${said}${why}`);
  });
});
