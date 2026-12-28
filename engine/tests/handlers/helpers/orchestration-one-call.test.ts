/** Every operation that works on a run does so as its one call (loom#539, ADR-0201), and what a restart does by the run's program (ADR-0204). */

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseAgentRequestAuthority } from "../../../src/core/orchestration-contract";
import { parseRunCall, renderRunCall, RUN_CALL_LOCK, type RunCall } from "../../../src/core/run-call";
import { orchestrationHandler } from "../../../src/handlers/helpers/orchestration";
import { currentHostIdentity } from "../../../src/machine/host-process";
import { buildContextPacket, encodeByteSection } from "../../../src/orchestration/context-packets";
import { runCallRecordPath } from "../../../src/orchestration/run-call";
import { createRunDirectory, type RunDirHandle } from "../../../src/orchestration/run-directory-handle";
import { resolveEmissionEnvironment } from "../../../src/utils/emission-environment";
import { withAnchoredDirectoryLock } from "../../../src/utils/no-follow-fs";
import { agentRequestAuthority } from "../../fixtures/agent-request-authority";
import { canonicalTempDir } from "../../fixtures/canonical-temp-dir";
import { EMPTY_TREE } from "../../fixtures/facade-parent";
import { restoring, stopAtReviewer, useInProcessReviews, type InProcessReview } from "../../fixtures/in-process-standalone-review";
import { narrowed, value } from "../../fixtures/parse-result";
import { groupId } from "../../fixtures/process-group-id";

const RUN = "run.one-call";
const NEXT = "run.one-call-next";
const ROOT = "<runs root>";
const REVIEW = JSON.stringify({ kind: "comments", files: ["a.ts"], dryRun: false });
const REQUEST = agentRequestAuthority(RUN);

let root = "";
let run: RunDirHandle;
/** The operation the record named each time something was printed. */
let heldWhilePrinting: unknown[] = [];

beforeEach(() => {
  root = canonicalTempDir("loom-one-call-");
  run = value(createRunDirectory(root, RUN));
  heldWhilePrinting = [];
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

const operationOnRecord = (): unknown => JSON.parse(readFileSync(runCallRecordPath(run.runDirectory), "utf8")).operation;

/** Ask the façade, with this test's runs root for `ROOT`. */
const orchestrate = (stdin: string, args: readonly string[], whenPrinting = (): void => { heldWhilePrinting.push(operationOnRecord()); }) =>
  orchestrationHandler(() => ({
    environment: resolveEmissionEnvironment({ env: {}, bindingDir: root }),
    routeGateFacts: () => { throw new Error("no Pi parent asks"); },
    probe: () => { throw new Error("no route is probed"); },
    output: { stdout: whenPrinting, stderr: () => {} },
    reviewRequestExpanders: new Set(),
    observeTree: EMPTY_TREE,
  }))(stdin, args.map((argument) => argument === ROOT ? root : argument));

const at = (operation: string, ...more: readonly string[]): string[] => [operation, "--runs-root", ROOT, "--run", RUN, ...more];

/** Another call that still runs: this process stands for it. */
const LIVE = (): RunCall => ({ operation: "resume", host: currentHostIdentity(), startedAtMs: 5, commands: [] });
const occupy = (runId: string, by: RunCall = LIVE()): void => {
  writeFileSync(runCallRecordPath(join(root, runId)), renderRunCall(by));
};

/** What is said on stderr from now on, one entry per write. */
function stderrLines(): readonly string[] {
  const said: string[] = [];
  vi.spyOn(process.stderr, "write").mockImplementation((text) => { said.push(String(text)); return true; });
  return said;
}

function everyByte(directory: string): Readonly<Record<string, string>> {
  return Object.fromEntries(readdirSync(directory, { recursive: true, encoding: "utf8" }).sort()
    .map((name) => [name, statSync(join(directory, name)).isDirectory() ? "directory" : readFileSync(join(directory, name), "base64")]));
}

async function reserveRequest(program: "wave-gate" | "standalone-review" = "wave-gate"): Promise<void> {
  const section = value(encodeByteSection("one-call-fixture", "one call"));
  const packet = value(buildContextPacket({ requestId: REQUEST.requestId, role: REQUEST.role, requiredSkill: "none",
    outputContract: "raw capture", fixedContext: [section], variableContext: [] }));
  value(await run.publishContext(packet));
  value(await run.reserveRequest(value(parseAgentRequestAuthority({ ...REQUEST, program, contextDigest: packet.digest }))));
}

const registerWaveGate = async (): Promise<void> => {
  value(await run.registerProgram({ schemaVersion: 1, kind: "wave-gate", input: { wave: 1 }, taskIds: ["T1"], authorityDigest: "a".repeat(64) }));
};

const SUBMIT = at("submit", "--request", REQUEST.requestId, "--slot", REQUEST.slotId, "--attempt", "1");
const DECIDE = at("decide", "--request", "decision:1");

describe("a second call", () => {
  it.each([
    ["start", ["start", "standalone-review", ...at("start").slice(1)], REVIEW],
    ["resume", at("resume"), ""],
    ["decide", DECIDE, '{"kind":"approve"}'],
    ["submit", SUBMIT, "reviewer bytes"],
    ["restart", at("restart", "--new-run", NEXT), ""],
    ["abandon", at("abandon", "--reason", "it hangs"), ""],
    ["recover-orphan", ["recover-orphan", "--runs-root", ROOT, "--run-id", "run.lost", "--wave", "1", "--digest", "a".repeat(64), "--new-run", RUN], ""],
  ])("%s is refused, names the holder, and leaves every byte as it was", async (operation, args, stdin) => {
    // What a restart does depends on the program, so it reads that before it takes the run.
    if (operation === "restart") await registerWaveGate();
    await reserveRequest();
    occupy(RUN);
    const before = everyByte(root);
    expect(await orchestrate(stdin, args)).toEqual({ kind: "error", message: expect.stringMatching(
      new RegExp(`^run ${RUN} takes one call at a time, and nothing was changed: \`resume\` \\(process ${process.pid}, since 1970-01-01T00:00:00\\.005Z\\)`, "u")) });
    expect(everyByte(root)).toEqual(before);
    expect(heldWhilePrinting).toEqual([]);
  });

  it("is refused to a restart whose replacement another call has, which gives the first run back", async () => {
    await registerWaveGate();
    value(createRunDirectory(root, NEXT));
    occupy(NEXT);
    expect(await orchestrate("", at("restart", "--new-run", NEXT)))
      .toEqual({ kind: "error", message: expect.stringContaining(`run ${NEXT} takes one call at a time`) });
    expect(existsSync(runCallRecordPath(run.runDirectory))).toBe(false);
  });

  it("does not stop the captures of the run's agents", async () => {
    await reserveRequest();
    occupy(RUN);
    expect(await run.recordHarnessCorrelator({ schemaVersion: 1, harness: "claude", nativeId: "agent-1", requestId: REQUEST.requestId,
      role: REQUEST.role, attempt: 1 })).toMatchObject({ ok: true });
  });

  it.each([
    ["correlate", at("correlate", "--request", REQUEST.requestId, "--harness", "claude", "--native-id", "agent-1", "--agent", REQUEST.role)],
    ["inspect", at("inspect")],
  ])("%s does not wait for the run, and leaves it with its holder", async (_operation, args) => {
    vi.spyOn(process.stdout, "write").mockReturnValue(true);
    await reserveRequest();
    occupy(RUN);
    expect(await orchestrate("", args)).toEqual({ kind: "allow" });
    expect(readFileSync(runCallRecordPath(run.runDirectory), "utf8")).toBe(renderRunCall(LIVE()));
  });
});

describe("what a restart does", () => {
  useInProcessReviews();
  const exhausted = restoring(stopAtReviewer);
  const restartOf = ({ handle }: InProcessReview, ...more: readonly string[]): string[] =>
    ["restart", "--runs-root", dirname(handle.runDirectory), "--run", handle.runId, ...more];

  it("goes on with a standalone review in its own run, which it has until its answer is printed (ADR-0204)", async () => {
    const { of, slot } = await exhausted();
    const record = runCallRecordPath(of.handle.runDirectory);
    const held: unknown[] = [];
    expect(await orchestrate("", restartOf(of), () => { held.push(value(parseRunCall(readFileSync(record, "utf8")))?.operation); })).toEqual({ kind: "allow" });
    expect(held).toEqual(["restart"]);
    expect(existsSync(record)).toBe(false);
    expect(value(of.handle.readIssuedRequests()).map(({ slotId, attempt }) => [slotId, attempt]).sort())
      .toEqual([[slot.slotId, 1], [slot.slotId, 2], [`${slot.slotId}:restart-1`, 1]]);
  });

  it("is refused for a standalone review that another call has, or that is to go on in another run, and changes nothing", async () => {
    const { of } = await exhausted();
    const before = everyByte(of.handle.runDirectory);
    expect(await orchestrate("", restartOf(of, "--new-run", NEXT))).toEqual({ kind: "error", message:
      "a standalone review is restarted in its own run, so restart takes no --new-run for it: its accepted answers are bound to the run they were given in (ADR-0204)" });
    expect(everyByte(of.handle.runDirectory)).toEqual(before);
    writeFileSync(runCallRecordPath(of.handle.runDirectory), renderRunCall(LIVE()));
    const occupied = everyByte(of.handle.runDirectory);
    expect(await orchestrate("", restartOf(of))).toEqual({ kind: "error", message: expect.stringContaining(`run ${of.handle.runId} takes one call at a time`) });
    expect(everyByte(of.handle.runDirectory)).toEqual(occupied);
  });

  it("needs a new run for a Wave Gate", async () => {
    await registerWaveGate();
    expect(await orchestrate("", at("restart"))).toEqual({ kind: "error", message: "restart requires --runs-root, --run, and --new-run" });
  });

  const NO_RESTART = "restart requires a registered Wave Gate run or standalone review";
  it.each([
    ["nothing", null, NO_RESTART],
    ["a program that has no restart", { schemaVersion: 1, kind: "remediation", input: { sourceRunsRoot: "/runs", sourceRun: "run.source", supportPaths: [] } }, NO_RESTART],
    ["a program that is not valid", { schemaVersion: 1, kind: "wave-gate", input: { wave: 0 } }, expect.stringMatching(/^registered orchestration program is invalid: \S/u)],
  ])("is refused for a run that registered %s", async (_what, program, message) => {
    if (program !== null) value(await run.registerProgram(program));
    expect(await orchestrate("", at("restart", "--new-run", NEXT))).toEqual({ kind: "error", message });
    expect(existsSync(join(root, NEXT))).toBe(false);
  });

  it("is refused for a run whose registration cannot be read, and for no run", async () => {
    mkdirSync(join(run.runDirectory, "program.json"));
    expect(await orchestrate("", at("restart", "--new-run", NEXT))).toEqual({ kind: "error", message: expect.stringMatching(/^orchestration program registration is unreadable: \S/u) });
    expect(await orchestrate("", ["restart"])).toEqual({ kind: "error", message: expect.stringContaining("--run") });
  });

  it("is told by the usage text, for both programs", async () => {
    const { message } = narrowed("a refusal", await orchestrate("", []), (result) => result.kind === "error");
    expect(message).toContain("start creates it, and restart/recover-orphan create --new-run; the runs-root must exist.");
    expect(message).toContain("  restart --runs-root <root> --run <exhausted-wave-run> --new-run <fresh-run-directory>\n"
      + "  restart --runs-root <root> --run <exhausted-standalone-review>\n"
      + "          (gives each reviewer or verifier whose both attempts were refused a fresh slot in the same run, and goes on;\n"
      + "          accepted answers stay; refused when no slot is exhausted)\n");
  });
});

describe("a run abandoned between the moment it is bound and the moment it is taken", () => {
  it("is not advanced", async () => {
    const { resumed } = await withAnchoredDirectoryLock(run.runDirectory, RUN_CALL_LOCK, async () => {
      const waiting = orchestrate("", at("resume"));
      await setTimeout(100);
      value(await run.abandonRun({ supersededBy: null, reason: "it hangs" }));
      return { resumed: waiting };
    });
    expect(await resumed).toEqual({ kind: "error", message: expect.stringMatching(/^run run\.one-call was abandoned \(not superseded\): it hangs\./u) });
    expect(heldWhilePrinting).toEqual([]);
    expect(existsSync(runCallRecordPath(run.runDirectory))).toBe(false);
  });

  it("is not advanced when its abandonment cannot be read", async () => {
    writeFileSync(join(run.runDirectory, "abandoned.json"), "[]");
    expect(await orchestrate("", at("resume"))).toEqual({ kind: "error", message: "run abandonment marker is malformed" });
  });

  it("can be abandoned again in the same words", async () => {
    vi.spyOn(process.stdout, "write").mockReturnValue(true);
    vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const abandon = at("abandon", "--reason", "it hangs");
    expect(await orchestrate("", abandon)).toEqual({ kind: "allow" });
    expect(await orchestrate("", abandon)).toEqual({ kind: "allow" });
  });
});

describe("the one call", () => {
  it.each([["resume", at("resume"), ""], ["decide", DECIDE, '{"kind":"reject"}'], ["submit", SUBMIT, "reviewer bytes"]])(
    "%s has the run until its answer is printed, and then gives it back", async (operation, args, stdin) => {
      await reserveRequest();
      expect(await orchestrate(stdin, args)).toEqual({ kind: "allow" });
      expect(heldWhilePrinting).toEqual([operation]);
      expect(existsSync(runCallRecordPath(run.runDirectory))).toBe(false);
    });

  it("starts and resumes a registered program, and gives the run back each time", async () => {
    // The review is of a file of the repository the tests run in; it writes only to the run.
    const review = JSON.stringify({ kind: "comments", files: ["engine/package.json"], dryRun: false });
    expect(await orchestrate(review, ["start", "standalone-review", ...at("start").slice(1)])).toEqual({ kind: "allow" });
    expect(await orchestrate("", at("resume"))).toEqual({ kind: "allow" });
    expect(heldWhilePrinting).toEqual(["start", "resume"]);
    expect(existsSync(runCallRecordPath(run.runDirectory))).toBe(false);
  });

  it("says why an orphan could not be recovered, and gives the new run back", async () => {
    expect(await orchestrate("", ["recover-orphan", "--runs-root", ROOT, "--run-id", "run.lost", "--wave", "1", "--digest", "a".repeat(64), "--new-run", RUN]))
      .toEqual({ kind: "error", message: expect.stringMatching(/\S/u) });
    expect(existsSync(runCallRecordPath(run.runDirectory))).toBe(false);
  });

  it("has the run while a submission drives a Wave Gate on, and then gives it back", async () => {
    await registerWaveGate();
    await reserveRequest("standalone-review");
    expect(await orchestrate("reviewer bytes", SUBMIT)).toEqual({ kind: "allow" });
    expect(heldWhilePrinting).toEqual(["submit"]);
    expect(existsSync(runCallRecordPath(run.runDirectory))).toBe(false);
  });

  it("restarts no run into itself, as before", async () => {
    await registerWaveGate();
    expect(await orchestrate("", at("restart", "--new-run", RUN)))
      .toEqual({ kind: "error", message: "Wave Gate restart requires a distinct fresh run directory" });
  });

  it("takes over from a call that ended without giving the run back, and says so", async () => {
    const said = stderrLines();
    occupy(RUN, { ...LIVE(), host: { pid: process.pid, start: { kind: "recorded", ticks: "1" } } });
    expect(await orchestrate("", at("resume"))).toEqual({ kind: "allow" });
    expect(said.map((line) => JSON.parse(line))).toEqual([{ kind: "run-call-taken-over", runId: RUN, operation: "resume", pid: process.pid,
      since: "1970-01-01T00:00:00.005Z", note: "that call ended without giving the run back" }]);
  });

  it.runIf(process.platform === "linux").each([
    ["is refused, for its new run is the run itself", ["--reason", "it hangs", "--superseded-by", RUN], true],
    ["is refused, for its reason is blank", ["--reason", " "], true],
    ["is written", ["--reason", "it hangs"], false],
  ])("goes past a command a lost call left, which stays on record until the abandonment is there: it %s", async (_what, args, isKept) => {
    vi.spyOn(process.stdout, "write").mockReturnValue(true);
    vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const command = { pid: groupId(process.pid), start: currentHostIdentity().start };
    occupy(RUN, { ...LIVE(), host: { pid: process.pid, start: { kind: "recorded", ticks: "1" } }, commands: [command] });
    expect((await orchestrate("", at("abandon", ...args))).kind).toBe(isKept ? "error" : "allow");
    expect(existsSync(runCallRecordPath(run.runDirectory))).toBe(isKept);
    if (isKept) expect(value(parseRunCall(readFileSync(runCallRecordPath(run.runDirectory), "utf8")))?.commands).toEqual([command]);
  });

  it("keeps a command a lost call left on record when the abandonment cannot be written", async () => {
    vi.spyOn(process.stderr, "write").mockReturnValue(true);
    mkdirSync(join(run.runDirectory, "abandoned.json"));
    const command = { pid: groupId(process.pid), start: { kind: "unrecorded", why: "platform" } } as const;
    occupy(RUN, { ...LIVE(), host: { pid: process.pid, start: { kind: "recorded", ticks: "1" } }, commands: [command] });
    expect((await orchestrate("", at("abandon", "--reason", "it hangs"))).kind).toBe("error");
    expect(value(parseRunCall(readFileSync(runCallRecordPath(run.runDirectory), "utf8")))).toMatchObject({ operation: "abandon", commands: [command] });
  });

  it("gives the run back when its work throws", async () => {
    const heldWhenItThrew: unknown[] = [];
    await expect(orchestrate("", at("resume"), () => {
      heldWhenItThrew.push(operationOnRecord());
      throw new Error("stdout is closed");
    })).rejects.toThrow("stdout is closed");
    expect(heldWhenItThrew).toEqual(["resume"]);
    expect(existsSync(runCallRecordPath(run.runDirectory))).toBe(false);
  });

  it("abandons past a record nobody can read or replace, and says what that leaves open", async () => {
    vi.spyOn(process.stdout, "write").mockReturnValue(true);
    const said = stderrLines();
    mkdirSync(runCallRecordPath(run.runDirectory));
    expect(await orchestrate("", at("abandon", "--reason", "it hangs"))).toEqual({ kind: "allow" });
    expect(said.slice(0, 2).map((line) => JSON.parse(line))).toEqual([
      { kind: "run-call-forced", runId: RUN, reason: expect.any(String),
        note: "the record of the call that has the run cannot be read; a call may still be working on the run" },
      { kind: "run-call-unrecorded", runId: RUN, reason: expect.any(String),
        note: "this call is not on record, so another call on the run is not refused meanwhile" },
    ]);
    expect(run.readAbandonment()).toMatchObject({ ok: true, value: { reason: "it hangs" } });
  });

  it("answers as it would when its record cannot be removed, and says so", async () => {
    const said = stderrLines();
    const replaceTheRecord = (): void => {
      rmSync(runCallRecordPath(run.runDirectory));
      mkdirSync(runCallRecordPath(run.runDirectory));
    };
    expect(await orchestrate("", at("resume"), replaceTheRecord)).toEqual({ kind: "allow" });
    expect(said.map((line) => JSON.parse(line))).toEqual([{ kind: "run-call-not-released", runId: RUN, reason: expect.any(String) }]);
  });
});
