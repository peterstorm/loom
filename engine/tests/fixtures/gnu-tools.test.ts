import { describe, expect, it } from "vitest";
import { didPrint } from "./gnu-tools";

const ran = { status: 0, signal: null, stdout: "ran\n", stderr: "" };
const failure = (code: string): NodeJS.ErrnoException => Object.assign(new Error(code), { code });

describe("whether a tool is GNU's is asked of what it does", () => {
  it("yes: it prints what GNU's prints", () => expect(didPrint(ran, "ran\n")).toBe(true));

  it.each([
    ["is missing", { ...ran, status: null, stdout: "", error: failure("ENOENT") }],
    ["knows no such option (BSD)", { ...ran, status: 1, stdout: "", stderr: "xargs: illegal option -- d\nusage: xargs [-0opt]" }],
    ["knows no such option (busybox)", { ...ran, status: 1, stdout: "", stderr: "xargs: unrecognized option: d" }],
    ["knows no such command (BSD)", { ...ran, status: 1, stdout: "", stderr: "sed: 1: \"1e echo ran\": invalid command code e" }],
  ])("no: it %s", (_why, run) => expect(didPrint(run, "ran\n")).toBe(false));

  it.each([
    ["was stopped", { ...ran, status: null, signal: "SIGTERM" as const, error: failure("ETIMEDOUT") }],
    ["may not be started", { ...ran, status: null, stdout: "", error: failure("EACCES") }],
    ["could not start its own command", { ...ran, status: 127, stdout: "", stderr: "xargs: echo: No such file or directory" }],
    ["prints something else", { ...ran, stdout: "other\n" }],
  ])("no answer, so it throws: it %s", (_why, run) => expect(() => didPrint(run, "ran\n")).toThrow("cannot tell"));
});
