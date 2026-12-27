/** Every operation that works on a run does so as its one call (loom#539, ADR-0201). */

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseAgentRequestAuthority } from "../../../src/core/orchestration-contract";
import { renderRunCall, type RunCall } from "../../../src/core/run-call";
import { orchestrationHandler } from "../../../src/handlers/helpers/orchestration";
import { currentHostIdentity } from "../../../src/machine/host-process";
import { buildContextPacket, encodeByteSection } from "../../../src/orchestration/context-packets";
import { runCallRecordPath } from "../../../src/orchestration/run-call";
import { createRunDirectory, type RunDirHandle } from "../../../src/orchestration/run-directory-handle";
import { resolveEmissionEnvironment } from "../../../src/utils/emission-environment";
import { agentRequestAuthority } from "../../fixtures/agent-request-authority";
import { canonicalTempDir } from "../../fixtures/canonical-temp-dir";
import { EMPTY_TREE } from "../../fixtures/facade-parent";
import { value } from "../../fixtures/parse-result";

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
const LIVE = (): RunCall => ({ operation: "resume", host: currentHostIdentity(), startedAtMs: 5 });
const occupy = (runId: string, by: RunCall = LIVE()): void => {
  writeFileSync(runCallRecordPath(join(root, runId)), renderRunCall(by));
};

function everyByte(directory: string): Readonly<Record<string, string>> {
  return Object.fromEntries(readdirSync(directory, { recursive: true, encoding: "utf8" }).sort()
    .map((name) => [name, statSync(join(directory, name)).isDirectory() ? "directory" : readFileSync(join(directory, name), "base64")]));
}

async function reserveRequest(): Promise<void> {
  const section = value(encodeByteSection("one-call-fixture", "one call"));
  const packet = value(buildContextPacket({ requestId: REQUEST.requestId, role: REQUEST.role, requiredSkill: "none",
    outputContract: "raw capture", fixedContext: [section], variableContext: [] }));
  value(await run.publishContext(packet));
  value(await run.reserveRequest(value(parseAgentRequestAuthority({ ...REQUEST, contextDigest: packet.digest }))));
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
  ])("%s is refused, names the holder, and leaves every byte as it was", async (_operation, args, stdin) => {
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

  it("restarts no run into itself, as before", async () => {
    await registerWaveGate();
    expect(await orchestrate("", at("restart", "--new-run", RUN)))
      .toEqual({ kind: "error", message: "Wave Gate restart requires a distinct fresh run directory" });
  });

  it("takes over from a call that ended without finishing, and says so", async () => {
    const said: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation((text) => { said.push(String(text)); return true; });
    occupy(RUN, { ...LIVE(), host: { pid: process.pid, start: { kind: "recorded", ticks: "1" } } });
    expect(await orchestrate("", at("resume"))).toEqual({ kind: "allow" });
    expect(said.map((line) => JSON.parse(line))).toEqual([{ kind: "run-call-taken-over", runId: RUN, operation: "resume", pid: process.pid,
      since: "1970-01-01T00:00:00.005Z", note: "that call ended without finishing; a check it started may still run" }]);
  });

  it("answers as it would when its record cannot be removed, and says so", async () => {
    const said: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation((text) => { said.push(String(text)); return true; });
    const replaceTheRecord = (): void => {
      rmSync(runCallRecordPath(run.runDirectory));
      mkdirSync(runCallRecordPath(run.runDirectory));
    };
    expect(await orchestrate("", at("resume"), replaceTheRecord)).toEqual({ kind: "allow" });
    expect(said.map((line) => JSON.parse(line))).toEqual([{ kind: "run-call-not-released", runId: RUN, reason: expect.any(String) }]);
  });
});
