/**
 * A retry appendix is the words a DURABLE rejection record produces when it is
 * re-observed — never a sentence a later resume remembered, and never a generic
 * notice standing in for a record that exists.
 *
 * The defect this pins: the standalone retry diagnostic lived on the checkpoint
 * (a copy the codec itself authenticates nothing about) and the Wave reviewer
 * retry fell back to a fixed unattributed notice. Both are remembered prose
 * where the journal and the frozen retry packet hold the discovering pass's own
 * words, byte-exact across engine revisions. Each arm here names its record, or
 * refuses and says which record is missing.
 */
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { agentRequestAuthority } from "../fixtures/agent-request-authority";
import { value } from "../fixtures/parse-result";
import { specCheckFooter } from "../fixtures/spec-check-footer";
import { createRunDirectory, openRegisteredRunDirectory, type RunDirHandle } from "../../src/orchestration/run-directory-handle";
import { appendixText } from "../../src/core/issued-request-task";
import type { IssuedSpawnEmissionRoute } from "../../src/core/issued-emission-capability";
import type { AgentRequestAuthority } from "../../src/core/orchestration-contract";
import { parseSpecCheckOutput, reconcileSpecCheck } from "../../src/core/spec-check";
import { parseSettledFloor, unprojectedFloor } from "../../src/core/requirement-coverage";
import type { SpecCheckFloorAuthority } from "../../src/core/requirement-coverage";
import {
  observeIssuedRetryAppendix,
  observeRefutationRetry,
  observeRunRetryAppendix,
  observeSpecCheckRetry,
  observeStandaloneRetry,
} from "../../src/handlers/helpers/programs/retry-appendix-observation";
import { standaloneRequestId } from "../../src/handlers/helpers/programs/standalone-requests";
import { encodeByteSection } from "../../src/core/context-packets";
import { STANDALONE_REVIEWER_PROTOCOL_V3 } from "../../src/core/standalone-lineage-contract";
import { parseRequestId } from "../../src/core/orchestration-contract/identity";
import { nativeLegacyRepository, startNativeLegacyReviewIn } from "../fixtures/standalone-native-history";
import { appendRefutationRejection } from "../../src/handlers/helpers/programs/refutation-requests";
import type { ProgramEventRecord } from "../../src/orchestration/program-journal";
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
const OTHER_TRANSCRIPT = specCheckFooter({ wave: WAVE });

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

/** One standalone reviewer's attempt-1/attempt-2 authorities, both reserved. */
async function stagedStandalone(): Promise<Readonly<{
  handle: RunDirHandle;
  attemptOne: AgentRequestAuthority;
  attemptTwo: AgentRequestAuthority;
}>> {
  const runsRoot = mkdtempSync(join(tmpdir(), "loom-standalone-observation-"));
  cleanup.push(runsRoot);
  const directory = join(runsRoot, "run.standalone-observation");
  mkdirSync(directory, { recursive: true });
  const handle = value(createRunDirectory(runsRoot, directory));
  const request = (attempt: 1 | 2) => agentRequestAuthority(handle.runId, {
    requestId: `request:standalone:${attempt}`,
    slotId: "slot-standalone",
    program: "standalone-review",
    role: "code-reviewer",
    attempt,
    contextDigest: digest(`standalone-context:${attempt}`),
  });
  const attemptOne = request(1);
  const attemptTwo = request(2);
  for (const authority of [attemptOne, attemptTwo]) value(await handle.reserveRequest(authority));
  return { handle, attemptOne, attemptTwo };
}

/** The journal append `appendStandaloneRejection` makes before the drive commits
 *  the attempt-2 transition: the reviewing pass's own sentence for the refusal. */
function rejectionEvent(
  handle: RunDirHandle,
  authority: AgentRequestAuthority,
  diagnostic: unknown,
  ordinal = 0,
): ProgramEventRecord {
  return {
    schemaVersion: 1,
    sequence: 0,
    dedupKey: `standalone-result-rejected:${digest(`${authority.requestId}:${String(ordinal)}`)}`,
    recordedAtMs: Date.now(),
    event: {
      kind: "standalone-result-rejected",
      runId: handle.runId,
      requestId: authority.requestId,
      slotId: authority.slotId,
      attempt: authority.attempt,
      diagnostic,
    },
  };
}

const RECORDED_REJECTION = "code-reviewer: CRITICAL_COUNT marker not found";

describe("observeStandaloneRetry", () => {
  it("names the defect the discovering pass appended to the run journal", async () => {
    const { handle, attemptOne, attemptTwo } = await stagedStandalone();
    await handle.appendEvent(rejectionEvent(handle, attemptOne, RECORDED_REJECTION));
    expect(await observeStandaloneRetry({ handle, authority: attemptTwo, attemptOne, protocolVersion:2 }))
      .toEqual({ ok: true, value: { kind: "standalone-retry", diagnostic: RECORDED_REJECTION, protocolVersion: 2 } });
  });

  it("prefers the journal record over the capture runtime's tombstone", async () => {
    const { handle, attemptOne, attemptTwo } = await stagedStandalone();
    await handle.appendEvent(rejectionEvent(handle, attemptOne, RECORDED_REJECTION));
    value(await handle.rejectCapture(attemptOne, "no-final-payload: result carried no final text payload"));
    const observed = await observeStandaloneRetry({ handle, authority: attemptTwo, attemptOne, protocolVersion:3 });
    expect(observed).toEqual({ ok: true, value: {
      kind: "standalone-retry", diagnostic: RECORDED_REJECTION, protocolVersion: 3,
    } });
  });

  it("falls back to the capture tombstone for a run whose journal predates the event", async () => {
    const { handle, attemptOne, attemptTwo } = await stagedStandalone();
    const tombstone = "no-final-payload: result carried no final text payload";
    value(await handle.rejectCapture(attemptOne, tombstone));
    expect(await observeStandaloneRetry({ handle, authority: attemptTwo, attemptOne, protocolVersion:1 }))
      .toEqual({ ok: true, value: { kind: "standalone-retry", diagnostic: tombstone, protocolVersion: 1 } });
  });

  it("refuses two rejection records for one request rather than choosing between them", async () => {
    const { handle, attemptOne, attemptTwo } = await stagedStandalone();
    await handle.appendEvent(rejectionEvent(handle, attemptOne, RECORDED_REJECTION, 0));
    await handle.appendEvent(rejectionEvent(handle, attemptOne, "a different defect", 1));
    const observed = await observeStandaloneRetry({ handle, authority: attemptTwo, attemptOne, protocolVersion:2 });
    expect(observed.ok).toBe(false);
    if (observed.ok) return;
    expect(observed.error).toContain("exactly one rejection is expected");
  });

  it("refuses a rejection record that carries no diagnostic", async () => {
    const { handle, attemptOne, attemptTwo } = await stagedStandalone();
    await handle.appendEvent(rejectionEvent(handle, attemptOne, "   "));
    const observed = await observeStandaloneRetry({ handle, authority: attemptTwo, attemptOne, protocolVersion:2 });
    expect(observed.ok).toBe(false);
    if (observed.ok) return;
    expect(observed.error).toContain("carries no diagnostic");
  });

  it("refuses when neither durable record exists, naming both that were read", async () => {
    const { handle, attemptOne, attemptTwo } = await stagedStandalone();
    const observed = await observeStandaloneRetry({ handle, authority: attemptTwo, attemptOne, protocolVersion:2 });
    expect(observed.ok).toBe(false);
    if (observed.ok) return;
    expect(observed.error).toContain("no standalone-result-rejected journal event");
    expect(observed.error).toContain("no capture-rejection tombstone");
  });

  it("refuses a request that is not a standalone reviewer retry", async () => {
    const { handle, attemptOne } = await stagedStandalone();
    const observed = await observeStandaloneRetry({ handle, authority: attemptOne, attemptOne, protocolVersion:2 });
    expect(observed.ok).toBe(false);
    if (observed.ok) return;
    expect(observed.error).toContain("is not a standalone reviewer retry");
  });
});

/** One refutation verifier's attempt-1/attempt-2 authorities, both reserved. */
async function stagedRefutation(): Promise<Readonly<{
  handle: RunDirHandle;
  attemptOne: AgentRequestAuthority;
  retry: AgentRequestAuthority;
}>> {
  const runsRoot = mkdtempSync(join(tmpdir(), "loom-refutation-observation-"));
  cleanup.push(runsRoot);
  const directory = join(runsRoot, "run.refutation-observation");
  mkdirSync(directory, { recursive: true });
  const handle = value(createRunDirectory(runsRoot, directory));
  const request = (attempt: 1 | 2) => agentRequestAuthority(handle.runId, {
    requestId: `request:refutation:${attempt}`,
    slotId: "slot-refutation",
    program: "refutation-panel",
    role: "review-verifier-agent",
    attempt,
    contextDigest: digest(`refutation-context:${attempt}`),
  });
  const attemptOne = request(1);
  const retry = request(2);
  for (const authority of [attemptOne, retry]) value(await handle.reserveRequest(authority));
  return { handle, attemptOne, retry };
}

const PANEL_REJECTION = "refutation verdict is not valid JSON: unexpected token";

describe("observeRefutationRetry", () => {
  it("names the rejection the panel recorded before publishing the retry", async () => {
    const { handle, retry } = await stagedRefutation();
    await appendRefutationRejection(handle, retry, PANEL_REJECTION);
    expect(await observeRefutationRetry({ handle, authority: retry }))
      .toEqual({ ok: true, value: { kind: "refutation-retry", diagnostic: PANEL_REJECTION } });
  });

  it("refuses a retry with no recorded rejection instead of naming a notice", async () => {
    const { handle, retry } = await stagedRefutation();
    const observed = await observeRefutationRetry({ handle, authority: retry });
    expect(observed.ok).toBe(false);
    if (observed.ok) return;
    expect(observed.error).toContain("no refutation-result-rejected journal event");
  });

  it("refuses two records for one retry rather than choosing between them", async () => {
    const { handle, retry } = await stagedRefutation();
    await appendRefutationRejection(handle, retry, PANEL_REJECTION);
    // A conflicting append cannot overwrite the first (the dedup key is the
    // retry's request), so a second record can only come from another writer.
    await handle.appendEvent({
      schemaVersion: 1,
      sequence: 0,
      dedupKey: `refutation-result-rejected:${digest("second writer")}`,
      recordedAtMs: Date.now(),
      event: {
        kind: "refutation-result-rejected", runId: handle.runId, requestId: retry.requestId,
        slotId: retry.slotId, attempt: retry.attempt, diagnostic: "a different defect",
      },
    });
    const observed = await observeRefutationRetry({ handle, authority: retry });
    expect(observed.ok).toBe(false);
    if (observed.ok) return;
    expect(observed.error).toContain("exactly one rejection is expected");
  });

  it("refuses a record that carries no diagnostic", async () => {
    const { handle, retry } = await stagedRefutation();
    await appendRefutationRejection(handle, retry, "");
    const observed = await observeRefutationRetry({ handle, authority: retry });
    expect(observed.ok).toBe(false);
    if (observed.ok) return;
    expect(observed.error).toContain("carries no diagnostic");
  });

  it("refuses a request that is not a refutation verifier retry", async () => {
    const { handle, attemptOne } = await stagedRefutation();
    const observed = await observeRefutationRetry({ handle, authority: attemptOne });
    expect(observed.ok).toBe(false);
    if (observed.ok) return;
    expect(observed.error).toContain("is not a refutation verifier retry");
  });
});

describe("a fresh handle over the same run derives the same bytes", () => {
  // Acceptance 1: the observation is a fact of the RUN, not of the process that
  // happened to discover the rejection. A second handle — the fresh process a
  // resume is — reads the same record and must compose the same appendix.
  const EXTRACTION: IssuedSpawnEmissionRoute = Object.freeze({
    kind: "extraction-only",
    reason: "issued Pi route is not the explicitly trusted qualified route",
  });

  it("the standalone retry's words survive a re-open", async () => {
    const { handle, attemptOne, attemptTwo } = await stagedStandalone();
    await handle.appendEvent(rejectionEvent(handle, attemptOne, RECORDED_REJECTION));
    const first = await observeStandaloneRetry({ handle, authority: attemptTwo, attemptOne, protocolVersion:2 });
    if (!first.ok) throw new Error(first.error);
    const reopened = value(openRegisteredRunDirectory(handle.identity.runsRoot, basename(handle.runDirectory)));
    const second = await observeStandaloneRetry({ handle: reopened, authority: attemptTwo, attemptOne, protocolVersion:2 });
    if (!second.ok) throw new Error(second.error);
    expect(appendixText(EXTRACTION, second.value)).toBe(appendixText(EXTRACTION, first.value));
    // The composed words are the journal's sentence, not merely equal to a
    // second observation of it: a composition that dropped or mangled the
    // diagnostic would still pass an equality between two identical copies.
    expect(appendixText(EXTRACTION, second.value)).toContain(RECORDED_REJECTION);
  });

  it("the refutation retry's words survive a re-open", async () => {
    const { handle, retry } = await stagedRefutation();
    await appendRefutationRejection(handle, retry, PANEL_REJECTION);
    const first = await observeRefutationRetry({ handle, authority: retry });
    if (!first.ok) throw new Error(first.error);
    const reopened = value(openRegisteredRunDirectory(handle.identity.runsRoot, basename(handle.runDirectory)));
    const second = await observeRefutationRetry({ handle: reopened, authority: retry });
    if (!second.ok) throw new Error(second.error);
    expect(appendixText(EXTRACTION, second.value)).toBe(appendixText(EXTRACTION, first.value));
    expect(appendixText(EXTRACTION, second.value)).toContain(PANEL_REJECTION);
  });
});

/**
 * The one routing of a retry's appendix (loom#258): Pi's per-request dispatch
 * answer (`observeIssuedRetryAppendix`) and the marker expansion's
 * run-observed words (`observeRunRetryAppendix`) read each license from the
 * same record, so the two boundaries cannot recompose a retry differently.
 * Each row names the license, the run it is observed in, and the answer.
 */
describe("observeIssuedRetryAppendix and observeRunRetryAppendix route each license to its record", () => {
  /** A current (schema-3 successor) standalone registration, as the production reader parses it. */
  const successorSource = value(encodeByteSection("standalone-frozen-source", JSON.stringify({ kind: "retry-routing-fixture" })));
  const STANDALONE_V3_REGISTRATION = Object.freeze({
    schemaVersion: 3,
    reviewerProtocol: STANDALONE_REVIEWER_PROTOCOL_V3,
    kind: "standalone-review",
    input: {
      schemaVersion: 3, kind: "all", files: ["src/x.ts"], dryRun: false,
      successor: {
        source: { locator: "/owned/source", runId: "source", resultDigest: "a".repeat(64) },
        disposition: { kind: "historical-decision-unavailable" },
      },
    },
    authority: {},
    currentSource: {
      label: successorSource.label, bytes: [...successorSource.bytes], digest: successorSource.digest, byteLength: successorSource.byteLength,
    },
    previousContexts: [],
  });

  /** A standalone run whose attempt 1 is reserved and journaled as rejected,
   *  registered as `registration` (or not at all). */
  async function standaloneRetryUnder(registration: unknown | null) {
    const staged = await stagedStandalone();
    if (registration !== null) value(await staged.handle.registerProgram(registration));
    await staged.handle.appendEvent(rejectionEvent(staged.handle, staged.attemptOne, RECORDED_REJECTION));
    return staged;
  }

  const issuedOf = (handle: RunDirHandle) => value(handle.readIssuedRequests());

  it("observes nothing for an attempt 1, and keeps a frame-only license out of the run-observed words", async () => {
    const { handle, attemptOne, attemptTwo } = await stagedSpecCheck(REJECTED_TRANSCRIPT);
    expect(await observeIssuedRetryAppendix(handle, attemptOne, issuedOf(handle)))
      .toEqual({ ok: true, value: { kind: "observed", appendix: { kind: "none" } } });
    expect(await observeIssuedRetryAppendix(handle, attemptTwo, issuedOf(handle)))
      .toEqual({ ok: true, value: { kind: "frame-only", license: "spec-check-retry" } });
  });

  it("observes a refutation retry from the panel's journaled rejection, identically on both routes", async () => {
    const { handle, retry } = await stagedRefutation();
    await appendRefutationRejection(handle, retry, PANEL_REJECTION);
    const appendix = { kind: "refutation-retry", diagnostic: PANEL_REJECTION };
    expect(await observeRunRetryAppendix(handle, retry, "refutation-retry", issuedOf(handle))).toEqual({ ok: true, value: appendix });
    expect(await observeIssuedRetryAppendix(handle, retry, issuedOf(handle))).toEqual({ ok: true, value: { kind: "observed", appendix } });
  });

  it("observes a Wave reviewer retry from its frozen retry packet, refusing on both routes when the packet is absent", async () => {
    const { handle, attemptOne } = await stagedStandalone();
    const waveRetry = agentRequestAuthority(handle.runId, {
      requestId: "request:wave-reviewer:2", slotId: "slot-wave", program: "wave-gate", role: "code-reviewer",
      attempt: 2, contextDigest: digest("absent-wave-retry-packet"),
    });
    const issued = [attemptOne, waveRetry];
    const run = await observeRunRetryAppendix(handle, waveRetry, "wave-reviewer-retry", issued);
    expect(run).toMatchObject({ ok: false, error: expect.stringContaining(`Wave reviewer retry packet ${waveRetry.contextDigest} is unreadable`) });
    expect(await observeIssuedRetryAppendix(handle, waveRetry, issued)).toEqual(run);
  });

  /** Both routes give `appendix` for `attemptTwo`. */
  async function expectStandaloneAppendix(handle: RunDirHandle, attemptTwo: AgentRequestAuthority, protocolVersion: 1 | 3) {
    const appendix = { kind: "standalone-retry", diagnostic: RECORDED_REJECTION, protocolVersion };
    expect(await observeRunRetryAppendix(handle, attemptTwo, "standalone-retry", issuedOf(handle))).toEqual({ ok: true, value: appendix });
    expect(await observeIssuedRetryAppendix(handle, attemptTwo, issuedOf(handle))).toEqual({ ok: true, value: { kind: "observed", appendix } });
  }

  it("observes a standalone retry of a v1 lineage under its registered protocol version", async () => {
    const repository = nativeLegacyRepository("retry-routing");
    cleanup.push(repository);
    const runsRoot = mkdtempSync(join(tmpdir(), "loom-standalone-v1-routing-"));
    cleanup.push(runsRoot);
    const handle = value(createRunDirectory(runsRoot, join(runsRoot, "run.standalone-v1-routing")));
    await startNativeLegacyReviewIn(repository, handle);
    const attemptOne = issuedOf(handle).find(({ role, attempt }) => role === "code-reviewer" && attempt === 1);
    if (attemptOne === undefined) throw new Error("the v1 fixture issued no code-reviewer attempt 1");
    const attemptTwo = { ...attemptOne, requestId: value(parseRequestId(standaloneRequestId(handle.runId, "code-reviewer", 2))), attempt: 2 as const };
    await handle.appendEvent(rejectionEvent(handle, attemptOne, RECORDED_REJECTION));
    await expectStandaloneAppendix(handle, attemptTwo, 1);
  }, 60_000);

  it("observes a standalone retry of a current lineage under its registered protocol version", async () => {
    const { handle, attemptTwo } = await standaloneRetryUnder(STANDALONE_V3_REGISTRATION);
    await expectStandaloneAppendix(handle, attemptTwo, 3);
  });

  it("refuses a standalone retry whose attempt 1 is not among the run's issued requests", async () => {
    const { handle, attemptOne, attemptTwo } = await standaloneRetryUnder(STANDALONE_V3_REGISTRATION);
    const withoutAttemptOne = issuedOf(handle).filter(({ requestId }) => requestId !== attemptOne.requestId);
    const refusal = { ok: false, error: `standalone attempt-1 request ${attemptTwo.slotId} is not among the run's issued requests` };
    expect(await observeRunRetryAppendix(handle, attemptTwo, "standalone-retry", withoutAttemptOne)).toEqual(refusal);
    expect(await observeIssuedRetryAppendix(handle, attemptTwo, withoutAttemptOne)).toEqual(refusal);
  });

  describe("of a restarted slot (ADR-0204)", () => {
    const restarted = ({ runId }: RunDirHandle, slotId: string, restarts: number, attempt: 1 | 2) => agentRequestAuthority(runId, {
      requestId: `request:${slotId}:${attempt}:restart-${restarts}`, slotId: `${slotId}:restart-${restarts}`,
      program: "standalone-review", role: "code-reviewer", attempt, contextDigest: digest(`standalone-context:${attempt}:${restarts}`),
    });
    /** A run whose slot was restarted twice, every attempt before the last fresh slot refused, reserved latest first; the last refusal is recorded unless told not to. */
    async function restartedTwice(registration: unknown | null = STANDALONE_V3_REGISTRATION, lastRecorded = true) {
      const { handle, attemptOne, attemptTwo } = await standaloneRetryUnder(registration);
      const freshRetry = restarted(handle, "slot-standalone", 2, 2);
      const fresh = restarted(handle, "slot-standalone", 2, 1);
      const replacedRetry = restarted(handle, "slot-standalone", 1, 2);
      const replaced = restarted(handle, "slot-standalone", 1, 1);
      for (const request of [freshRetry, fresh, replacedRetry, replaced]) value(await handle.reserveRequest(request));
      await handle.appendEvent(rejectionEvent(handle, attemptTwo, "second refusal"));
      await handle.appendEvent(rejectionEvent(handle, replaced, "third refusal"));
      if (lastRecorded) value(await handle.rejectCapture(replacedRetry, "fourth refusal"));
      return { handle, freshRetry, fresh, replacedRetry, attemptOne };
    }
    const HANDED_OVER = [
      `Before the restart, attempt 1: ${RECORDED_REJECTION}`, "Before the restart, attempt 2: second refusal",
      "Before the restart, attempt 3: third refusal", "Before the restart, attempt 4: fourth refusal",
    ].join("\n\n");

    it("gives the fresh slot's first request every refusal before it, first to last, on both routes", async () => {
      const { handle, fresh } = await restartedTwice();
      const appendix = { kind: "standalone-restart", diagnostic: HANDED_OVER, protocolVersion: 3 };
      expect(await observeRunRetryAppendix(handle, fresh, "standalone-restart", issuedOf(handle))).toEqual({ ok: true, value: appendix });
      expect(await observeIssuedRetryAppendix(handle, fresh, issuedOf(handle))).toEqual({ ok: true, value: { kind: "observed", appendix } });
    });

    it("gives its retry its own refusal first, then those before the restart", async () => {
      const { handle, fresh, freshRetry } = await restartedTwice();
      await handle.appendEvent(rejectionEvent(handle, fresh, "fifth refusal"));
      expect(await observeIssuedRetryAppendix(handle, freshRetry, issuedOf(handle))).toEqual({ ok: true, value: {
        kind: "observed", appendix: { kind: "standalone-retry", diagnostic: `fifth refusal\n\n${HANDED_OVER}`, protocolVersion: 3 },
      } });
    });

    it("refuses when a refusal before the restart left no record", async () => {
      const { handle, fresh, freshRetry, replacedRetry } = await restartedTwice(STANDALONE_V3_REGISTRATION, false);
      await handle.appendEvent(rejectionEvent(handle, fresh, "fifth refusal"));
      for (const request of [fresh, freshRetry]) {
        expect(await observeIssuedRetryAppendix(handle, request, issuedOf(handle)))
          .toEqual({ ok: false, error: expect.stringContaining(`standalone attempt-2 request ${replacedRetry.requestId} has no durable rejection record`) });
      }
    });

    it("refuses the first request of a restarted slot that the run issued no attempt before", async () => {
      const { handle } = await standaloneRetryUnder(STANDALONE_V3_REGISTRATION);
      const orphan = restarted(handle, "slot-other", 1, 1);
      value(await handle.reserveRequest(orphan));
      expect(await observeIssuedRetryAppendix(handle, orphan, issuedOf(handle)))
        .toEqual({ ok: false, error: `the run issued no attempt before the restart of ${orphan.slotId}, so its first request cannot name what was refused` });
    });

    it("refuses when a refusal before the restart was recorded twice, or the protocol version is unknown", async () => {
      const { handle, fresh, freshRetry, attemptOne } = await restartedTwice();
      await handle.appendEvent(rejectionEvent(handle, fresh, "fifth refusal"));
      await handle.appendEvent(rejectionEvent(handle, attemptOne, "a second record", 1));
      for (const request of [fresh, freshRetry]) {
        expect(await observeIssuedRetryAppendix(handle, request, issuedOf(handle)))
          .toEqual({ ok: false, error: expect.stringContaining("exactly one rejection is expected") });
      }
      const unregistered = await restartedTwice(null);
      expect(await observeIssuedRetryAppendix(unregistered.handle, unregistered.fresh, issuedOf(unregistered.handle)))
        .toEqual({ ok: false, error: expect.stringContaining("no registered protocol version") });
    });
  });

  it("refuses a standalone retry in a run with no standalone registration: its protocol version is unknown", async () => {
    const { handle, attemptTwo } = await standaloneRetryUnder(null);
    expect(await observeRunRetryAppendix(handle, attemptTwo, "standalone-retry", issuedOf(handle)))
      .toEqual({ ok: false, error: "the run's registration is not a standalone-review program, so its retry appendix has no registered protocol version" });
  });
});
