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
import { groupId } from "../../fixtures/process-group-id";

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
const commandsOnRecord = () => value(parseRunCall(readFileSync(recordPath(), "utf8")))?.commands ?? [];

/** The modules of a call that has not ended yet. */
async function freshCall() {
  const { CALL_END } = await import("../../../src/orchestration/call-end");
  const { asTheRunsOneCall } = await import("../../../src/handlers/helpers/one-run-call");
  return { CALL_END, asTheRunsOneCall };
}

const until = (cancel: AbortSignal): Promise<void> => new Promise((resolve) => { cancel.addEventListener("abort", () => { resolve(); }); });

/** A command of the project that says `up` and stays. */
function staying(timeoutMs: number, executable = "node") {
  execFileSync("git", ["-C", root, "init", "-q"]);
  writeFileSync(join(root, "stays.mjs"), 'import { writeFileSync } from "node:fs";\nwriteFileSync("up", "");\nsetInterval(() => {}, 1000);\n');
  const check = value(parseAuthorizedWaveCompletionCheck({ kind: "project-command", checkId: "project:stays", scope: "wave",
    executable, args: ["stays.mjs"], cwd: ".", timeoutMs, reportPolicy: { kind: "not-required" } }));
  if (check.kind !== "project-command") throw new Error("not a command of the project");
  return check;
}

describe("a call that has a run", () => {
  it("hands the run it has to its work, marked as claimed", async () => {
    const { asTheRunsOneCall } = await freshCall();
    const marks: unknown[] = [];
    await asTheRunsOneCall({ handle }, "resume", async (claimed) => {
      expect(claimed.handle).toBe(handle);
      marks.push(...Object.getOwnPropertySymbols(claimed).map((mark) => [mark.description, Reflect.get(claimed, mark)]));
      return { kind: "allow" };
    });
    expect(marks).toEqual([["loom.claimed-run", true]]);
  });

  it("puts no command on record that did not start", async () => {
    const { asTheRunsOneCall } = await freshCall();
    const { runCompletionCheck } = await import("../../../src/orchestration/completion-check-runner");
    const seen: unknown[] = [];
    await asTheRunsOneCall({ handle }, "resume", async () => {
      seen.push(value(await runCompletionCheck(staying(1_000, "absent/node"), canonicalRoot(root))).checkResult.outcome, commandsOnRecord());
      return { kind: "allow" };
    });
    expect(seen).toEqual([{ kind: "spawn-failed", message: "spawn returned no process id" }, []]);
  });

  it("puts each command it starts on record, and removes the record afterwards", async () => {
    const { CALL_END, asTheRunsOneCall } = await freshCall();
    const seen: unknown[] = [];
    await asTheRunsOneCall({ handle }, "resume", async () => {
      seen.push(commandsOnRecord());
      for (const pid of [process.ppid, process.pid]) {
        await CALL_END.command(async ({ started }) => { started(groupId(pid)); }, () => null);
        seen.push(commandsOnRecord().map((command) => [command.pid, observeHostProcess(command).kind]));
      }
      return { kind: "allow" };
    });
    // Neither of these two is ever gone, so the second does not replace the first.
    expect(seen).toEqual([[], [[process.ppid, "running"]], [[process.ppid, "running"], [process.pid, "running"]]]);
    expect(existsSync(recordPath())).toBe(false);
    expect(said).toEqual([]);
  });

  it("goes on when a command cannot be put on record, and says what that leaves open", async () => {
    const { CALL_END, asTheRunsOneCall } = await freshCall();
    await asTheRunsOneCall({ handle }, "resume", async () => {
      rmSync(recordPath());
      mkdirSync(recordPath());
      await CALL_END.command(async ({ started }) => { started(groupId(process.pid)); }, () => null);
      rmSync(recordPath(), { recursive: true });
      return { kind: "allow" };
    });
    expect(said.map((line) => JSON.parse(line))).toEqual([{ kind: "run-call-command-unrecorded", runId: "run.ends", group: process.pid, reason: expect.any(String),
      note: "should this call be killed outright, the next one cannot tell whether the command in this process group still runs" }]);
  });

  it("does not bring back a record an operator removed, and says that the command is on none", async () => {
    const { CALL_END, asTheRunsOneCall } = await freshCall();
    await asTheRunsOneCall({ handle }, "resume", async () => {
      rmSync(recordPath());
      await CALL_END.command(async ({ started }) => { started(groupId(process.pid)); }, () => null);
      expect(existsSync(recordPath())).toBe(false);
      return { kind: "allow" };
    });
    expect(said.map((line) => JSON.parse(line))).toEqual([expect.objectContaining({ kind: "run-call-command-unrecorded", group: process.pid,
      reason: "the record is no longer this call's" })]);
  });

  it.each([
    ["returns", async () => ({ kind: "allow" } as const)],
    ["throws", async () => { throw new Error("stdout is closed"); }],
  ])("keeps the run on record when a command of it may still run and its work %s", async (_what, finish) => {
    const { CALL_END, asTheRunsOneCall } = await freshCall();
    await asTheRunsOneCall({ handle }, "resume", async () => {
      await CALL_END.command(async ({ started }) => { started(groupId(process.pid)); }, () => "group 5 is stuck");
      await CALL_END.command(async () => {}, () => null);
      return finish();
    }).catch(() => {});
    expect(commandsOnRecord().map(({ pid }) => pid)).toEqual([process.pid]);
  });

  it("keeps the run on record after a command of the project whose group is not known to be gone", async () => {
    const { CALL_END, asTheRunsOneCall } = await freshCall();
    const { runCompletionCheck } = await import("../../../src/orchestration/completion-check-runner");
    const kill = process.kill.bind(process);
    vi.spyOn(process, "kill").mockImplementation((pid, signal) => pid < 0 && signal === 0 ? true : kill(pid, signal));
    const check = staying(200);
    const results: unknown[] = [];
    await asTheRunsOneCall({ handle }, "resume", async () => {
      results.push(await runCompletionCheck(check, canonicalRoot(root), { hardKillWaitMs: 50 }));
      return { kind: "allow" };
    });
    expect(results).toEqual([{ ok: false, error: expect.objectContaining({ kind: "termination-unconfirmed", message: CALL_END.leftCommands().join() }) }]);
    expect(CALL_END.leftCommands()).toEqual([expect.stringContaining("process-tree containment failed")]);
    expect(commandsOnRecord()).toHaveLength(1);
  });

  it("without a record says only that, whatever it runs", async () => {
    const { CALL_END, asTheRunsOneCall } = await freshCall();
    mkdirSync(recordPath());
    await asTheRunsOneCall({ handle }, "abandon", async () => {
      await CALL_END.command(async ({ started }) => { started(groupId(process.pid)); }, () => null);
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
    const check = staying(10_000);
    void asTheRunsOneCall({ handle }, "resume", async () => {
      await runCompletionCheck(check, canonicalRoot(root));
      return { kind: "allow" };
    });
    while (!existsSync(join(root, "up"))) await setTimeout(10);
    const commands = commandsOnRecord();
    expect(commands.map((command) => observeHostProcess(command))).toEqual([{ kind: "running" }]);
    signal();
    expect(await status).toBe(143);
    expect(commands.map((command) => observeHostProcess(command))).toEqual([{ kind: "exited" }]);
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
      await CALL_END.command(async ({ cancel, started }) => { started(groupId(process.pid)); signal(); await until(cancel); }, () => left);
      return { kind: "allow" };
    }).finally(() => { returned = true; });
    expect(await status).toBe(143);
    expect(existsSync(recordPath())).toBe(isKept);
    expect(returned).toBe(false);
  });
});
