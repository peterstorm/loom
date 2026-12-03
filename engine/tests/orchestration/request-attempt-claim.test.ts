/**
 * The Request Attempt Claim at the run directory (loom#258): the one seam both
 * harnesses register a spawned attempt through. The issue's evidence — one
 * Wave reviewer request spawned twice across two hand-spawned chunks and
 * accepted silently — is a second correlator for one request; it is now
 * refused, naming the attempt it met, while the same child seen again stays
 * idempotent. A withdrawn claim is kept, never erased, so the next spawn
 * supersedes a named child.
 */
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import { agentRequestAuthority } from "../fixtures/agent-request-authority";
import { createRunDirectory, judgeSpawn, type RunDirHandle } from "../../src/orchestration/run-directory-handle";
import type { AgentRequestAuthority } from "../../src/core/orchestration-contract";
import { judgeAttemptChild, parseAttemptSpawn, PROSPECTIVE_SPAWN, sameSpawn, type AttemptSpawn } from "../../src/core/request-attempt";

const cleanup: string[] = [];

afterEach(() => {
  for (const path of cleanup.splice(0)) {
    // A test that made a slot read-only gives it back before removal.
    if (existsSync(path)) chmodSync(path, 0o755);
    rmSync(path, { recursive: true, force: true });
  }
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

const child = (harness: "pi" | "claude", nativeId: string): AttemptSpawn => {
  const parsed = parseAttemptSpawn(harness, nativeId);
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.value;
};

const PI_ONE = child("pi", "pi-roster-1");
const PI_TWO = child("pi", "pi-roster-2");
const CLAUDE_ONE = child("claude", "agent-44");

const slotDirectory = (directory: string, request: AgentRequestAuthority): string =>
  join(directory, "transcripts", request.slotId);

const claimFile = (directory: string, request: AgentRequestAuthority): string =>
  join(slotDirectory(directory, request), `attempt-${request.attempt}.spawned`);

const storedClaim = (directory: string, request: AgentRequestAuthority): unknown =>
  JSON.parse(readFileSync(claimFile(directory, request), "utf8"));

describe("recordHarnessCorrelator claims the attempt it records", () => {
  it("records the first child as the attempt's live claim", async () => {
    const { handle, request, directory } = await reservedRun();
    expect(handle.readRequestAttempt(request)).toEqual({ ok: true, value: { kind: "unspawned" } });

    expect((await handle.recordHarnessCorrelator(correlator(request, PI_ONE))).ok).toBe(true);

    expect(handle.readRequestAttempt(request)).toEqual({ ok: true, value: { kind: "live", spawn: PI_ONE } });
    expect(storedClaim(directory, request)).toEqual({ requestId: request.requestId, harness: "pi", nativeId: "pi-roster-1", standing: "live" });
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

    const duplicate = await handle.recordHarnessCorrelator(correlator(request, child("claude", "agent-45")));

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
    writeFileSync(claimFile(directory, request),
      JSON.stringify({ requestId: request.requestId, harness: "pi", nativeId: PI_ONE.nativeId, standing: "live" }));

    expect((await handle.recordHarnessCorrelator(correlator(request, PI_ONE))).ok).toBe(true);
    expect(handle.readHarnessCorrelator("pi", PI_ONE.nativeId)).toMatchObject({ ok: true, value: { requestId: request.requestId } });
  });

  it("admits exactly one of many concurrent children", async () => {
    const { handle, request } = await reservedRun();
    const children = Array.from({ length: 6 }, (_, index) => child("pi", `pi-race-${index}`));

    const outcomes = await Promise.all(children.map((spawn) => handle.recordHarnessCorrelator(correlator(request, spawn))));

    expect(outcomes.filter(({ ok }) => ok)).toHaveLength(1);
  });

  it("re-observes an ended child after its re-spawn claimed, and the re-spawn keeps the attempt", async () => {
    // Property counterexample (CI run 47120991836): the ended child's correlator
    // is seen again after the re-spawn claimed (a Claude foreground child's
    // PostToolUse lands after its SubagentStop withdrew a retriable failure).
    const { handle, request } = await reservedRun();
    expect((await handle.recordHarnessCorrelator(correlator(request, PI_TWO))).ok).toBe(true);
    expect((await handle.withdrawAttemptClaim(request, PI_TWO)).ok).toBe(true);
    expect((await handle.recordHarnessCorrelator(correlator(request, PI_ONE))).ok).toBe(true);
    const respawned = { ok: true, value: { kind: "live", spawn: PI_ONE } };

    expect(await handle.recordHarnessCorrelator(correlator(request, PI_TWO))).toMatchObject({ ok: true });

    // Seen again, never admitted again: the attempt has one live child, the
    // ended one answers nothing, and no further child may spawn.
    expect(handle.readRequestAttempt(request)).toEqual(respawned);
    expect(judgeAttemptChild({ kind: "live", spawn: PI_ONE }, PI_TWO)).toMatchObject({ kind: "superseded", holder: PI_ONE });
    expect((await handle.withdrawAttemptClaim(request, PI_TWO)).ok).toBe(false);
    expect((await handle.recordHarnessCorrelator(correlator(request, CLAUDE_ONE))).ok).toBe(false);
    expect(judgeSpawn(handle, request, PROSPECTIVE_SPAWN)).toMatchObject({ ok: true, value: { kind: "refused",
      duplicate: { kind: "live", spawn: PI_ONE } } });
    expect(handle.readRequestAttempt(request)).toEqual(respawned);

    expect((await handle.rejectCapture(request, "refused")).ok).toBe(true);
    expect(handle.readRequestAttempt(request)).toMatchObject({ ok: true, value: { kind: "rejected", spawn: PI_ONE } });
  });

  /**
   * Model-based, against the real run directory: however spawns, withdrawals,
   * captures and rejections interleave, a new child is admitted only once the
   * child before it has withdrawn, and only the live holder's withdrawal lands.
   * A child whose correlator is already recorded is seen again, never spawned
   * again: its record is idempotent and leaves the attempt exactly as it was,
   * so a re-spawn's claim survives its ended predecessor's late re-observation.
   */
  it("admits a new child only after the last one withdrew, over any sequence of events", async () => {
    const pool: readonly AttemptSpawn[] = [PI_ONE, PI_TWO, CLAUDE_ONE];
    const event = fc.oneof(
      fc.constantFrom(...pool).map((spawn) => ({ kind: "spawn" as const, spawn })),
      fc.constantFrom(...pool).map((spawn) => ({ kind: "withdraw" as const, spawn })),
      fc.constant({ kind: "capture" as const }),
      fc.constant({ kind: "reject" as const }),
    );
    await fc.assert(fc.asyncProperty(fc.array(event, { minLength: 1, maxLength: 8 }), async (events) => {
      const { handle, request } = await reservedRun();
      const correlated: AttemptSpawn[] = [];
      let holder: AttemptSpawn | null = null;
      let open = true;
      let settled: "captured" | "rejected" | null = null;
      for (const next of events) {
        if (next.kind === "capture") {
          if (settled === null && (await handle.captureTranscript(request, [...Buffer.from("RESULT")])).ok) settled = "captured";
        } else if (next.kind === "reject") {
          if (settled === null && (await handle.rejectCapture(request, "refused")).ok) settled = "rejected";
        } else if (next.kind === "withdraw") {
          const withdrawn = await handle.withdrawAttemptClaim(request, next.spawn);
          const holds = holder !== null && sameSpawn(holder, next.spawn);
          // Only another child's live claim is refused; everything else is a no-op or the withdrawal.
          expect(withdrawn.ok).toBe(settled !== null || open || holds);
          if (settled === null && holds) open = true;
        } else if (correlated.some((seen) => sameSpawn(seen, next.spawn))) {
          const before = handle.readRequestAttempt(request);
          expect((await handle.recordHarnessCorrelator(correlator(request, next.spawn))).ok).toBe(true);
          expect(handle.readRequestAttempt(request)).toEqual(before);
        } else {
          const recorded = await handle.recordHarnessCorrelator(correlator(request, next.spawn));
          expect(recorded.ok).toBe(open && settled === null);
          if (recorded.ok) {
            correlated.push(next.spawn);
            holder = next.spawn;
            open = false;
          }
        }
        // The attempt names at most one child, and it is live only while no other child may spawn.
        const attempt = handle.readRequestAttempt(request);
        if (settled !== null) expect(attempt).toMatchObject({ ok: true, value: { kind: settled, spawn: holder } });
        else if (holder === null) expect(attempt).toEqual({ ok: true, value: { kind: "unspawned" } });
        else expect(attempt).toEqual({ ok: true, value: { kind: open ? "withdrawn" : "live", spawn: holder } });
      }
    }), { numRuns: 25 });
  });
});

describe("readRequestAttempt parses the slot, never guesses", () => {
  it("refuses a claim that names another request", async () => {
    const { handle, request, directory } = await reservedRun();
    writeFileSync(claimFile(directory, request),
      JSON.stringify({ requestId: "wave-request:other:1", harness: "pi", nativeId: "x", standing: "live" }));

    expect(handle.readRequestAttempt(request)).toEqual({ ok: false, error: expect.objectContaining({ field: "attempt",
      message: `attempt claim for request ${request.requestId} is malformed or belongs to different authority` }) });
    expect((await handle.recordHarnessCorrelator(correlator(request, PI_ONE))).ok).toBe(false);
  });

  it.each([
    ["no standing", { harness: "pi", nativeId: "x" }],
    ["an unknown standing", { harness: "pi", nativeId: "x", standing: "released" }],
    ["the parent harness spelling", { harness: "claude-code", nativeId: "x", standing: "live" }],
    ["an empty child id", { harness: "pi", nativeId: "", standing: "live" }],
    ["an extra field", { harness: "pi", nativeId: "x", standing: "live", note: 1 }],
  ])("refuses a claim with %s as malformed", async (_label, fields) => {
    const { handle, request, directory } = await reservedRun();
    writeFileSync(claimFile(directory, request), JSON.stringify({ requestId: request.requestId, ...fields }));

    expect(handle.readRequestAttempt(request)).toMatchObject({ ok: false, error: { field: "attempt",
      message: expect.stringContaining("is malformed or belongs to different authority") } });
  });

  it("refuses a claim that is not JSON, saying it cannot be read", async () => {
    const { handle, request, directory } = await reservedRun();
    writeFileSync(claimFile(directory, request), "{not json");

    expect(handle.readRequestAttempt(request)).toMatchObject({ ok: false, error: { field: "attempt",
      message: expect.stringContaining(`attempt claim for request ${request.requestId} cannot be read`) } });
  });

  it("refuses a slot holding both a captured transcript and a capture rejection as corrupt", async () => {
    const { handle, request, directory } = await reservedRun();
    await handle.recordHarnessCorrelator(correlator(request, PI_ONE));
    await handle.captureTranscript(request, [...Buffer.from("RESULT")]);
    writeFileSync(join(slotDirectory(directory, request), "attempt-1.rejected"), "{}");

    expect(handle.readRequestAttempt(request)).toEqual({ ok: false, error: expect.objectContaining({ field: "attempt",
      message: `request ${request.requestId} attempt 1 holds both a captured transcript and a capture rejection; the slot is corrupt` }) });
  });
});

describe("withdrawAttemptClaim", () => {
  it("keeps an undispatched child's claim as withdrawn, so the request can be spawned again", async () => {
    const { handle, request, directory } = await reservedRun();
    await handle.recordHarnessCorrelator(correlator(request, PI_ONE));

    expect(await handle.withdrawAttemptClaim(request, PI_ONE)).toEqual({ ok: true, value: undefined });

    expect(handle.readRequestAttempt(request)).toEqual({ ok: true, value: { kind: "withdrawn", spawn: PI_ONE } });
    expect(storedClaim(directory, request)).toMatchObject({ nativeId: "pi-roster-1", standing: "withdrawn" });
    expect((await handle.recordHarnessCorrelator(correlator(request, PI_TWO))).ok).toBe(true);
    // The re-spawn replaces the claim: the attempt now names its new child.
    expect(handle.readRequestAttempt(request)).toEqual({ ok: true, value: { kind: "live", spawn: PI_TWO } });
  });

  it("is idempotent: an absent or already withdrawn claim has nothing to withdraw", async () => {
    const { handle, request } = await reservedRun();
    expect((await handle.withdrawAttemptClaim(request, PI_ONE)).ok).toBe(true);
    await handle.recordHarnessCorrelator(correlator(request, PI_ONE));
    expect((await handle.withdrawAttemptClaim(request, PI_ONE)).ok).toBe(true);
    expect((await handle.withdrawAttemptClaim(request, PI_ONE)).ok).toBe(true);
    expect(handle.readRequestAttempt(request)).toEqual({ ok: true, value: { kind: "withdrawn", spawn: PI_ONE } });
  });

  it("refuses to withdraw another child's claim", async () => {
    const { handle, request } = await reservedRun();
    await handle.recordHarnessCorrelator(correlator(request, PI_ONE));

    expect(await handle.withdrawAttemptClaim(request, PI_TWO)).toMatchObject({ ok: false, error: { field: "attempt", message:
      `request ${request.requestId} attempt 1 is claimed by Pi child pi-roster-1, not Pi child pi-roster-2; no child withdraws another's claim` } });
    expect(handle.readRequestAttempt(request)).toEqual({ ok: true, value: { kind: "live", spawn: PI_ONE } });
  });

  it("leaves a settled attempt and its claim untouched: nothing awaits a spawn", async () => {
    const { handle, request } = await reservedRun();
    await handle.recordHarnessCorrelator(correlator(request, PI_ONE));
    await handle.captureTranscript(request, [...Buffer.from("RESULT")]);

    expect(await handle.withdrawAttemptClaim(request, PI_ONE)).toEqual({ ok: true, value: undefined });
    expect(handle.readRequestAttempt(request)).toEqual({ ok: true, value: { kind: "captured", spawn: PI_ONE } });
  });

  it("reports a withdrawal it cannot write, leaving the claim live", async () => {
    const { handle, request, directory } = await reservedRun();
    await handle.recordHarnessCorrelator(correlator(request, PI_ONE));
    const slot = slotDirectory(directory, request);
    cleanup.unshift(slot);
    chmodSync(slot, 0o555);

    expect(await handle.withdrawAttemptClaim(request, PI_ONE)).toMatchObject({ ok: false, error: { field: "attempt",
      message: expect.stringContaining(`cannot withdraw request ${request.requestId} attempt 1 claim safely`) } });
    expect(handle.readRequestAttempt(request)).toEqual({ ok: true, value: { kind: "live", spawn: PI_ONE } });
  });
});

describe("judgeSpawn: the one read-only spawn judgment", () => {
  it("admits, refuses with the claim's own words, or fails closed on an unreadable attempt", async () => {
    const { handle, request, directory } = await reservedRun();
    expect(judgeSpawn(handle, request, PROSPECTIVE_SPAWN)).toEqual({ ok: true, value: { kind: "admit" } });

    await handle.recordHarnessCorrelator(correlator(request, PI_ONE));
    expect(judgeSpawn(handle, request, PROSPECTIVE_SPAWN)).toMatchObject({ ok: true, value: { kind: "refused",
      duplicate: { kind: "live", spawn: PI_ONE }, message: expect.stringContaining("already has a live attempt (Pi child pi-roster-1)") } });

    writeFileSync(claimFile(directory, request), "{not json");
    expect(judgeSpawn(handle, request, PROSPECTIVE_SPAWN)).toEqual({ ok: false, error: expect.stringMatching(
      new RegExp(`^cannot tell whether issued request ${request.requestId} attempt 1 is already spawned: attempt claim for request`)) });
  });
});
