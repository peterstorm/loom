/**
 * The spec-check retry appendix is the PROTECTED rejection record, proven
 * against the durable transcript that the record itself names as its source.
 *
 * The defect this pins: the appendix used to be the State File's `error` field
 * read at re-issue time — protected, but a current-state read with no proof
 * that the bytes still produce it. The observation keeps the recorded text
 * (byte stability for an already-issued retry) and refuses when the record and
 * the transcript disagree, so a child is never told to fix a defect its own
 * bytes do not have.
 */
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { agentRequestAuthority } from "../fixtures/agent-request-authority";
import { value } from "../fixtures/parse-result";
import { createRunDirectory, type RunDirHandle } from "../../src/orchestration/run-directory-handle";
import type { AgentRequestAuthority } from "../../src/core/orchestration-contract";
import { parseSpecCheckOutput, reconcileSpecCheck } from "../../src/core/spec-check";
import { parseSettledFloor, unprojectedFloor } from "../../src/core/requirement-coverage";
import type { SpecCheckFloorAuthority } from "../../src/core/requirement-coverage";
import { observeSpecCheckRetry } from "../../src/handlers/helpers/programs/retry-appendix-observation";
import type { EvidenceFailedSpecCheck, SpecCheck } from "../../src/types";

const cleanup: string[] = [];
afterEach(() => {
  for (const path of cleanup.splice(0)) rmSync(path, { recursive: true, force: true });
});

const WAVE = 3;
const RUN_AT = "2026-11-28T00:00:00.000Z";
const ATTEMPT_ONE_REJECTION = "SPEC_CHECK_WAVE marker not found - re-run /wave-gate";
const digest = (seed: string): string => createHash("sha256").update(seed).digest("hex");

/** The captured attempt-1 spec-check output that produced the rejection. */
const REJECTED_TRANSCRIPT = "no footer here at all";
/** A different defect, so a re-derivation disagrees with the record above. */
const OTHER_TRANSCRIPT = `SPEC_CHECK_WAVE: ${WAVE}\nSPEC_CHECK_CRITICAL_COUNT: 0\nSPEC_CHECK_HIGH_COUNT: 0\nSPEC_CHECK_VERDICT: PASSED`;

/** One run directory with the attempt-1 spec-check request reserved and its
 *  transcript captured — the only durable record either observation reads. */
async function stagedSpecCheck(transcript: string): Promise<Readonly<{
  handle: RunDirHandle;
  attemptOne: AgentRequestAuthority;
  attemptTwo: AgentRequestAuthority;
}>> {
  const runsRoot = mkdtempSync(join(tmpdir(), "loom-spec-check-observation-"));
  cleanup.push(runsRoot);
  const directory = join(runsRoot, "run.spec-check-observation");
  mkdirSync(directory, { recursive: true });
  const handle = value(createRunDirectory(runsRoot, directory));
  const attemptOne = agentRequestAuthority(handle.runId, {
    requestId: "request:spec-check:1",
    slotId: "slot-spec-check",
    program: "wave-gate",
    role: "spec-check-invoker",
    attempt: 1,
    contextDigest: digest("spec-check-context"),
  });
  const attemptTwo = agentRequestAuthority(handle.runId, {
    requestId: "request:spec-check:2",
    slotId: "slot-spec-check",
    program: "wave-gate",
    role: "spec-check-invoker",
    attempt: 2,
    contextDigest: digest("spec-check-retry-context"),
  });
  for (const authority of [attemptOne, attemptTwo]) value(await handle.reserveRequest(authority));
  value(await handle.captureTranscript(attemptOne, Array.from(new TextEncoder().encode(transcript))));
  return { handle, attemptOne, attemptTwo };
}

/** The protected record the discovering pass wrote for `transcript`. */
function recordedRejection(transcript: string): EvidenceFailedSpecCheck {
  const resolution = reconcileSpecCheck(parseSpecCheckOutput(transcript), WAVE, RUN_AT, unprojectedFloor("no projection in this fixture"));
  if (resolution.kind !== "evidence-failed") throw new Error("fixture transcript must be refused");
  return resolution.specCheck;
}

/** A floor a clean footer satisfies, so "the bytes are now accepted" is reachable. */
const ACCEPTING_FLOOR: SpecCheckFloorAuthority = (() => {
  const floor = parseSettledFloor({ kind: "legacy-settled", count: 0 });
  if (floor === null) throw new Error("legacy-settled floor fixture refused");
  return floor;
})();

describe("observeSpecCheckRetry", () => {
  it("keeps the recorded rejection when its own durable transcript still produces it", async () => {
    const { handle, attemptOne, attemptTwo } = await stagedSpecCheck(REJECTED_TRANSCRIPT);
    const record = recordedRejection(REJECTED_TRANSCRIPT);
    expect(record.error).toBe(ATTEMPT_ONE_REJECTION);
    expect(observeSpecCheckRetry({
      handle, record, floor: unprojectedFloor("no projection in this fixture"),
      authority: attemptTwo, attemptOne, wave: WAVE,
    })).toEqual({ ok: true, value: { kind: "spec-check-retry", reason: ATTEMPT_ONE_REJECTION } });
  });

  it("refuses when the protected record and its transcript name different defects", async () => {
    const { handle, attemptOne, attemptTwo } = await stagedSpecCheck(OTHER_TRANSCRIPT);
    const record = recordedRejection(REJECTED_TRANSCRIPT);
    const observed = observeSpecCheckRetry({
      handle, record, floor: unprojectedFloor("no projection in this fixture"),
      authority: attemptTwo, attemptOne, wave: WAVE,
    });
    expect(observed.ok).toBe(false);
    if (observed.ok) return;
    expect(observed.error).toContain("the retry cannot name both");
    expect(observed.error).toContain(ATTEMPT_ONE_REJECTION);
  });

  it("refuses a rejection record beside a transcript that is now accepted evidence", async () => {
    const { handle, attemptOne, attemptTwo } = await stagedSpecCheck(OTHER_TRANSCRIPT);
    const record = recordedRejection(REJECTED_TRANSCRIPT);
    const observed = observeSpecCheckRetry({
      handle, record, floor: ACCEPTING_FLOOR,
      authority: attemptTwo, attemptOne, wave: WAVE,
    });
    expect(observed.ok).toBe(false);
    if (observed.ok) return;
    expect(observed.error).toContain("is accepted evidence, not the rejection");
  });

  it("uses a settled-floor or projection-unavailable record as recorded: those causes are not a parse of the bytes", async () => {
    const { handle, attemptOne, attemptTwo } = await stagedSpecCheck(REJECTED_TRANSCRIPT);
    // A record whose cause the transcript cannot reproduce: no transcript read
    // is even attempted, because the record already says the bytes are not its
    // source (the same line `specCheckNeedsReapplication` draws).
    const settledFloorRecord: SpecCheck = Object.freeze({
      wave: WAVE,
      run_at: RUN_AT,
      verdict: "EVIDENCE_CAPTURE_FAILED" as const,
      error: "spec-check reported 0 CRITICAL but the Requirement Coverage Projection settled 2",
      cause: "settled-floor" as const,
    });
    expect(observeSpecCheckRetry({
      handle, record: settledFloorRecord, floor: ACCEPTING_FLOOR,
      authority: attemptTwo, attemptOne, wave: WAVE,
    })).toEqual({ ok: true, value: { kind: "spec-check-retry", reason: settledFloorRecord.error } });
  });

  it("refuses when no protected rejection record exists for the Wave", async () => {
    const { handle, attemptOne, attemptTwo } = await stagedSpecCheck(REJECTED_TRANSCRIPT);
    const observed = observeSpecCheckRetry({
      handle, record: undefined, floor: ACCEPTING_FLOOR,
      authority: attemptTwo, attemptOne, wave: WAVE,
    });
    expect(observed.ok).toBe(false);
    if (observed.ok) return;
    expect(observed.error).toContain("no recorded spec-check rejection");
  });

  it("refuses a request that is not a Wave spec-check retry", async () => {
    const { handle, attemptOne, attemptTwo } = await stagedSpecCheck(REJECTED_TRANSCRIPT);
    const observed = observeSpecCheckRetry({
      handle, record: recordedRejection(REJECTED_TRANSCRIPT), floor: ACCEPTING_FLOOR,
      authority: { ...attemptTwo, attempt: 1 }, attemptOne, wave: WAVE,
    });
    expect(observed.ok).toBe(false);
    if (observed.ok) return;
    expect(observed.error).toContain("is not a Wave spec-check retry");
  });
});
