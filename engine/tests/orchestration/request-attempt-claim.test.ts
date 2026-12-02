/**
 * The Request Attempt Claim at the run directory (loom#258): the one seam both
 * harnesses register a spawned attempt through. The issue's evidence — one
 * Wave reviewer request spawned twice across two hand-spawned chunks and
 * accepted silently — is a second correlator for one request; it is now
 * refused, naming the attempt it met, while the same child seen again stays
 * idempotent.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import { agentRequestAuthority } from "../fixtures/agent-request-authority";
import { createRunDirectory, type RunDirHandle } from "../../src/orchestration/run-directory-handle";
import type { AgentRequestAuthority } from "../../src/core/orchestration-contract";
import type { AttemptSpawn } from "../../src/core/request-attempt";

const cleanup: string[] = [];

afterEach(() => {
  for (const path of cleanup.splice(0)) rmSync(path, { recursive: true, force: true });
});

const RUN_ID = "run.attempt-claim";

async function reservedRun(): Promise<Readonly<{ directory: string; request: AgentRequestAuthority; handle: RunDirHandle }>> {
  const runsRoot = mkdtempSync(join(tmpdir(), "loom-attempt-claim-"));
  cleanup.push(runsRoot);
  const directory = join(runsRoot, RUN_ID);
  mkdirSync(directory, { recursive: true });
  const opened = createRunDirectory(runsRoot, directory);
  if (!opened.ok) throw new Error(opened.error.message);
  const request = agentRequestAuthority(RUN_ID, {
    requestId: "wave-request:91ed0068:1",
    slotId: "slot-44",
    attempt: 1,
    role: "type-design-analyzer",
    contextDigest: createHash("sha256").update("context-44").digest("hex"),
    outputSlot: { kind: "fixed-artifact-slot", path: "transcripts/slot-44/attempt-1.raw" },
  });
  const reserved = await opened.value.reserveRequest(request);
  if (!reserved.ok) throw new Error(reserved.error.message);
  return { directory, request, handle: opened.value };
}

const correlator = (request: AgentRequestAuthority, spawn: AttemptSpawn) => ({
  schemaVersion: 1 as const,
  harness: spawn.harness,
  nativeId: spawn.nativeId,
  requestId: request.requestId,
  role: request.role,
  attempt: request.attempt,
});

const PI_ONE: AttemptSpawn = { harness: "pi", nativeId: "pi-roster-1" };
const PI_TWO: AttemptSpawn = { harness: "pi", nativeId: "pi-roster-2" };
const CLAUDE_ONE: AttemptSpawn = { harness: "claude", nativeId: "agent-44" };

const claimFile = (directory: string, request: AgentRequestAuthority): string =>
  join(directory, "transcripts", request.slotId, `attempt-${request.attempt}.spawned`);

describe("recordHarnessCorrelator claims the attempt it records", () => {
  it("records the first child as the attempt's live claim", async () => {
    const { handle, request, directory } = await reservedRun();
    expect(handle.readRequestAttempt(request)).toEqual({ ok: true, value: { kind: "unspawned" } });

    expect((await handle.recordHarnessCorrelator(correlator(request, PI_ONE))).ok).toBe(true);

    expect(handle.readRequestAttempt(request)).toEqual({ ok: true, value: { kind: "live", spawn: PI_ONE } });
    expect(existsSync(claimFile(directory, request))).toBe(true);
  });

  it("refuses a second child of a live attempt and records no correlator for it", async () => {
    const { handle, request } = await reservedRun();
    await handle.recordHarnessCorrelator(correlator(request, PI_ONE));

    const duplicate = await handle.recordHarnessCorrelator(correlator(request, PI_TWO));

    expect(duplicate).toMatchObject({ ok: false, error: { field: "attempt", message:
      "duplicate spawn refused: issued request wave-request:91ed0068:1 attempt 1 already has a live attempt " +
      "(Pi child pi-roster-1); wait for that child to finish — a request is spawned once" } });
    expect(handle.readHarnessCorrelator("pi", PI_TWO.nativeId)).toEqual({ ok: true, value: null });
  });

  it("refuses a child of the other harness too: one attempt has one child across harnesses", async () => {
    const { handle, request } = await reservedRun();
    await handle.recordHarnessCorrelator(correlator(request, PI_ONE));

    const duplicate = await handle.recordHarnessCorrelator(correlator(request, CLAUDE_ONE));

    expect(duplicate).toMatchObject({ ok: false, error: { message: expect.stringContaining("already has a live attempt (Pi child pi-roster-1)") } });
  });

  it("re-observing the same child is idempotent, before and after its capture", async () => {
    const { handle, request } = await reservedRun();
    // A Claude foreground spawn: SubagentStop records, then captures, then
    // PostToolUse records the same correlator again.
    expect((await handle.recordHarnessCorrelator(correlator(request, CLAUDE_ONE))).ok).toBe(true);
    expect((await handle.recordHarnessCorrelator(correlator(request, CLAUDE_ONE))).ok).toBe(true);
    expect((await handle.captureTranscript(request, [...Buffer.from("RESULT")])).ok).toBe(true);
    expect((await handle.recordHarnessCorrelator(correlator(request, CLAUDE_ONE))).ok).toBe(true);

    expect(handle.readRequestAttempt(request)).toEqual({ ok: true, value: { kind: "captured", spawn: CLAUDE_ONE } });
  });

  it("refuses a new child of a captured attempt", async () => {
    const { handle, request } = await reservedRun();
    await handle.recordHarnessCorrelator(correlator(request, CLAUDE_ONE));
    await handle.captureTranscript(request, [...Buffer.from("RESULT")]);

    const duplicate = await handle.recordHarnessCorrelator(correlator(request, { harness: "claude", nativeId: "agent-45" }));

    expect(duplicate).toMatchObject({ ok: false, error: { message: expect.stringContaining("is already captured (Claude Code child agent-44)") } });
  });

  it("refuses a new child of a terminally rejected attempt, naming the rejection and the way forward", async () => {
    const { handle, request } = await reservedRun();
    await handle.recordHarnessCorrelator(correlator(request, PI_ONE));
    expect((await handle.rejectCapture(request, "no final payload")).ok).toBe(true);

    const duplicate = await handle.recordHarnessCorrelator(correlator(request, PI_TWO));

    expect(duplicate).toMatchObject({ ok: false, error: { message: expect.stringContaining(
      "is terminally rejected (Pi child pi-roster-1: no final payload); resume issues attempt 2 as a new request id") } });
    expect(handle.readRequestAttempt(request)).toEqual({
      ok: true,
      value: { kind: "rejected", spawn: PI_ONE, diagnostic: "no final payload" },
    });
  });

  it("completes a correlator whose claim landed before a crash lost the correlator write", async () => {
    const { handle, request, directory } = await reservedRun();
    writeFileSync(claimFile(directory, request), JSON.stringify({ requestId: request.requestId, harness: "pi", nativeId: PI_ONE.nativeId }));

    expect((await handle.recordHarnessCorrelator(correlator(request, PI_ONE))).ok).toBe(true);
    expect(handle.readHarnessCorrelator("pi", PI_ONE.nativeId)).toMatchObject({ ok: true, value: { requestId: request.requestId } });
  });

  it("refuses to read a claim that names another request", async () => {
    const { handle, request, directory } = await reservedRun();
    writeFileSync(claimFile(directory, request), JSON.stringify({ requestId: "wave-request:other:1", harness: "pi", nativeId: "x" }));

    expect(handle.readRequestAttempt(request)).toMatchObject({ ok: false, error: { field: "attempt" } });
    expect((await handle.recordHarnessCorrelator(correlator(request, PI_ONE))).ok).toBe(false);
  });

  it("admits exactly one of many concurrent children", async () => {
    const { handle, request } = await reservedRun();
    const children = Array.from({ length: 6 }, (_, index): AttemptSpawn => ({ harness: "pi", nativeId: `pi-race-${index}` }));

    const outcomes = await Promise.all(children.map((spawn) => handle.recordHarnessCorrelator(correlator(request, spawn))));

    expect(outcomes.filter(({ ok }) => ok)).toHaveLength(1);
  });

  it("admits at most one child over any sequence of spawns, re-observations, captures and rejections", async () => {
    const pool: readonly AttemptSpawn[] = [PI_ONE, PI_TWO, CLAUDE_ONE];
    const event = fc.oneof(
      fc.constantFrom(...pool).map((spawn) => ({ kind: "spawn" as const, spawn })),
      fc.constant({ kind: "capture" as const }),
      fc.constant({ kind: "reject" as const }),
    );
    await fc.assert(fc.asyncProperty(fc.array(event, { minLength: 1, maxLength: 8 }), async (events) => {
      const { handle, request } = await reservedRun();
      const admitted = new Set<string>();
      for (const next of events) {
        if (next.kind === "capture") await handle.captureTranscript(request, [...Buffer.from("RESULT")]);
        else if (next.kind === "reject") await handle.rejectCapture(request, "refused");
        else if ((await handle.recordHarnessCorrelator(correlator(request, next.spawn))).ok) {
          admitted.add(`${next.spawn.harness}:${next.spawn.nativeId}`);
        }
      }
      expect(admitted.size).toBeLessThanOrEqual(1);
    }), { numRuns: 25 });
  });
});

describe("withdrawAttemptClaim", () => {
  it("withdraws an undispatched child's claim, so the request can be spawned again", async () => {
    const { handle, request } = await reservedRun();
    await handle.recordHarnessCorrelator(correlator(request, PI_ONE));

    expect(await handle.withdrawAttemptClaim(request, PI_ONE)).toEqual({ ok: true, value: undefined });

    expect(handle.readRequestAttempt(request)).toEqual({ ok: true, value: { kind: "unspawned" } });
    expect((await handle.recordHarnessCorrelator(correlator(request, PI_TWO))).ok).toBe(true);
  });

  it("is idempotent: an absent claim is already withdrawn", async () => {
    const { handle, request } = await reservedRun();
    expect((await handle.withdrawAttemptClaim(request, PI_ONE)).ok).toBe(true);
  });

  it("refuses to withdraw another child's claim", async () => {
    const { handle, request } = await reservedRun();
    await handle.recordHarnessCorrelator(correlator(request, PI_ONE));

    expect(await handle.withdrawAttemptClaim(request, PI_TWO)).toMatchObject({ ok: false, error: { message: expect.stringContaining("claimed by pi child pi-roster-1") } });
    expect(handle.readRequestAttempt(request)).toEqual({ ok: true, value: { kind: "live", spawn: PI_ONE } });
  });

  it("refuses to withdraw the claim of a settled attempt", async () => {
    const { handle, request } = await reservedRun();
    await handle.recordHarnessCorrelator(correlator(request, PI_ONE));
    await handle.captureTranscript(request, [...Buffer.from("RESULT")]);

    expect(await handle.withdrawAttemptClaim(request, PI_ONE)).toMatchObject({ ok: false, error: { message: expect.stringContaining("is captured; a settled attempt keeps its claim") } });
  });
});
