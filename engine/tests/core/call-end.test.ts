/** Which signals end an engine call, and what it says and answers then (loom#544, ADR-0201). */

import { describe, expect, it } from "vitest";
import { callEndedLine, exitStatusOf, signalsToObey } from "../../src/core/call-end";

const statusIgnoring = (mask: string): string => `Name:\tbun\nSigBlk:\t0000000000000007\nSigIgn:\t${mask}\nSigCgt:\t0000000000004007\n`;

describe("the signals a call obeys", () => {
  it.each([
    ["none is ignored", statusIgnoring("0000000000001000"), ["SIGHUP", "SIGINT", "SIGTERM"]],
    ["nohup started it", statusIgnoring("0000000000000001"), ["SIGINT", "SIGTERM"]],
    ["a shell started it in the background", statusIgnoring("0000000000000006"), ["SIGHUP", "SIGTERM"]],
    ["SIGTERM is ignored", statusIgnoring("0000000000004000"), ["SIGHUP", "SIGINT"]],
    ["there is no /proc", null, ["SIGHUP", "SIGINT", "SIGTERM"]],
    ["/proc does not say", "Name:\tbun\n", ["SIGHUP", "SIGINT", "SIGTERM"]],
  ])("are those it was not started to ignore, when %s", (_when, status, obeyed) => {
    expect(signalsToObey(status)).toEqual(obeyed);
  });

  it("each have the exit status a shell gives them", () => {
    expect([exitStatusOf("SIGHUP"), exitStatusOf("SIGINT"), exitStatusOf("SIGTERM")]).toEqual([129, 130, 143]);
  });
});

describe("the last line of an ended call", () => {
  it.each([
    [[], "the command it was running, if any, was ended too and decided nothing"],
    [["group 5 did not end", "EPERM"], "the command it was running, if any, decided nothing, and a command it started may still run: group 5 did not end; EPERM"],
  ])("claims no more than is known of what is left: %j", (left, note) => {
    expect(JSON.parse(callEndedLine("SIGINT", left))).toEqual({ kind: "call-ended-by-signal", signal: "SIGINT", note });
  });
});
