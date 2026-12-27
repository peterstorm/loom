/** What a call that has a run owes it when a signal ends the call, with real commands (loom#544, ADR-0201). */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseAuthorizedWaveCompletionCheck } from "../../../src/core/completion-suite";
import { observeHostProcess } from "../../../src/machine/host-process";
import { parseRunCall } from "../../../src/core/run-call";
import { runCallRecordPath } from "../../../src/orchestration/run-call";
import { createRunDirectory, type RunDirHandle } from "../../../src/orchestration/run-directory-handle";
import { canonicalTempDir } from "../../fixtures/canonical-temp-dir";
import { obeyed } from "../../fixtures/ended-call";
import { canonicalRoot } from "../../fixtures/owner-verification-repo";
import { value } from "../../fixtures/parse-result";

let root = "";
let handle: RunDirHandle;
let said: string[] = [];

beforeEach(() => {
  root = canonicalTempDir("loom-one-run-call-");
  handle = value(createRunDirectory(root, "run.ends"));
  said = [];
  vi.spyOn(process.stderr, "write").mockImplementation((text) => { said.push(String(text)); return true; });
  vi.resetModules();
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

const recordPath = (): string => runCallRecordPath(handle.runDirectory);
const commandOnRecord = () => value(parseRunCall(readFileSync(recordPath(), "utf8")))?.command ?? null;

/** The modules of a call that has not ended yet. */
async function freshCall() {
  const { CALL_END } = await import("../../../src/orchestration/call-end");
  const { asTheRunsOneCall } = await import("../../../src/handlers/helpers/one-run-call");
  return { CALL_END, asTheRunsOneCall };
}

const until = (cancel: AbortSignal): Promise<void> => new Promise((resolve) => { cancel.addEventListener("abort", () => { resolve(); }); });

describe("a call that has a run", () => {
  it("puts each command it starts on record, and removes the record afterwards", async () => {
    const { CALL_END, asTheRunsOneCall } = await freshCall();
    const seen: unknown[] = [];
    await asTheRunsOneCall({ handle }, "resume", async () => {
      seen.push(commandOnRecord());
      for (const pid of [process.ppid, process.pid]) {
        await CALL_END.command(async ({ started }) => { started(pid); }, () => null);
        const command = commandOnRecord();
        seen.push([command?.pid, command === null ? null : observeHostProcess(command).kind]);
      }
      return { kind: "allow" };
    });
    expect(seen).toEqual([null, [process.ppid, "running"], [process.pid, "running"]]);
    expect(existsSync(recordPath())).toBe(false);
    expect(said).toEqual([]);
  });

  it("goes on when a command cannot be put on record, and says what that leaves open", async () => {
    const { CALL_END, asTheRunsOneCall } = await freshCall();
    await asTheRunsOneCall({ handle }, "resume", async () => {
      rmSync(recordPath());
      mkdirSync(recordPath());
      await CALL_END.command(async ({ started }) => { started(process.pid); }, () => null);
      rmSync(recordPath(), { recursive: true });
      return { kind: "allow" };
    });
    expect(said.map((line) => JSON.parse(line))).toEqual([{ kind: "run-call-command-unrecorded", runId: "run.ends", group: process.pid, reason: expect.any(String),
      note: "should this call be killed outright, the next one cannot tell whether the command in this process group still runs" }]);
  });

  it("does not bring back a record an operator removed", async () => {
    const { CALL_END, asTheRunsOneCall } = await freshCall();
    await asTheRunsOneCall({ handle }, "resume", async () => {
      rmSync(recordPath());
      await CALL_END.command(async ({ started }) => { started(process.pid); }, () => null);
      expect(existsSync(recordPath())).toBe(false);
      return { kind: "allow" };
    });
  });

  it("without a record says only that, whatever it runs", async () => {
    const { CALL_END, asTheRunsOneCall } = await freshCall();
    mkdirSync(recordPath());
    await asTheRunsOneCall({ handle }, "abandon", async () => {
      await CALL_END.command(async ({ started }) => { started(process.pid); }, () => null);
      return { kind: "allow" };
    });
    expect(said.map((line) => JSON.parse(line).kind)).toEqual(["run-call-forced", "run-call-unrecorded"]);
  });

  it("listens for signals only as long as it lasts", async () => {
    const { CALL_END, asTheRunsOneCall } = await freshCall();
    const before = process.listenerCount("SIGTERM");
    obeyed(CALL_END);
    await asTheRunsOneCall({ handle }, "resume", async () => {
      expect(process.listenerCount("SIGTERM")).toBe(before + 1);
      return { kind: "allow" };
    });
    expect(process.listenerCount("SIGTERM")).toBe(before);
  });

  it("ends a command of the project, which was on record, and gives the run back", async () => {
    const { CALL_END, asTheRunsOneCall } = await freshCall();
    const { runCompletionCheck } = await import("../../../src/orchestration/completion-check-runner");
    const { signal, status } = obeyed(CALL_END);
    execFileSync("git", ["-C", root, "init", "-q"]);
    writeFileSync(join(root, "stays.mjs"), 'import { writeFileSync } from "node:fs";\nwriteFileSync("up", "");\nsetInterval(() => {}, 1000);\n');
    const check = value(parseAuthorizedWaveCompletionCheck({ kind: "project-command", checkId: "project:stays", scope: "wave",
      executable: "node", args: ["stays.mjs"], cwd: ".", timeoutMs: 10_000, reportPolicy: { kind: "not-required" } }));
    if (check.kind !== "project-command") throw new Error("not a command of the project");
    void asTheRunsOneCall({ handle }, "resume", async () => {
      await runCompletionCheck(check, canonicalRoot(root));
      return { kind: "allow" };
    });
    while (!existsSync(join(root, "up"))) await setTimeout(10);
    const command = commandOnRecord();
    expect(command === null ? null : observeHostProcess(command)).toEqual({ kind: "running" });
    signal();
    expect(await status).toBe(143);
    expect(command === null ? null : observeHostProcess(command)).toEqual({ kind: "exited" });
    expect(existsSync(recordPath())).toBe(false);
  });

  it.each([
    ["gives the run back when a signal ends it", null, false],
    ["keeps the run on record when its command may still run", "group 5 is stuck", true],
  ])("%s", async (_what, left, isKept) => {
    const { CALL_END, asTheRunsOneCall } = await freshCall();
    const { signal, status } = obeyed(CALL_END);
    let returned = false;
    void asTheRunsOneCall({ handle }, "resume", async () => {
      await CALL_END.command(async ({ cancel, started }) => { started(process.pid); signal(); await until(cancel); }, () => left);
      return { kind: "allow" };
    }).finally(() => { returned = true; });
    expect(await status).toBe(143);
    expect(existsSync(recordPath())).toBe(isKept);
    expect(returned).toBe(false);
  });
});
