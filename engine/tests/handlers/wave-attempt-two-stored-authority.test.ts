/**
 * Regression: deriving a Wave attempt-2 retry from a STORED attempt-1.
 *
 * `deriveWaveAttemptTwo` spreads an attempt-1 authority that was read back out
 * of a run directory. Parsing that derivation with the strict issue-mode parser
 * re-checked the recorded role->profile coupling against TODAY's policy tables,
 * so promoting an agent's profile made every run already on disk throw on
 * resume — the same class of defect the origin split was introduced to fix, and
 * it also disagreed with `persistedWaveAttemptTwoCompatibilityProblem`, which
 * derives the identical attempt-2 in stored mode.
 */

import { describe, expect, it, afterAll } from "vitest";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { deriveWaveAttemptTwo, persistedWaveReviewerRetry } from "../../src/handlers/helpers/programs/wave-review-retries";
import {
  classifyStoredWaveRetry,
  deriveWaveAttemptTwoAuthority,
  persistedWaveAttemptTwoCompatibilityProblem,
  waveAttemptTwoRequestId,
} from "../../src/core/wave-gate-membership";
import { parseWaveRetryDiagnosticSection, WAVE_RETRY_PREAMBLE, WAVE_RETRY_FIXED_TAIL, WAVE_REVIEWER_RETRY_REASON_BYTES } from "../../src/core/reviewer-retry";
import { observeWaveReviewerRetry } from "../../src/handlers/helpers/programs/retry-appendix-observation";
import { REVIEWER_PROTOCOL_V2 } from "../../src/core/reviewer-contract";
import { openRunDirectory, type RunDirHandle } from "../../src/orchestration/run-directory-handle";
import { buildContextPacket, buildReviewerContextPacket, contextPacketDigest, parseContextPacket, encodeByteSection, type ContextPacket } from "../../src/orchestration/context-packets";
import {
  parseContextDigest,
  parseRequestId,
  parseSlotId,
  parseStoredAgentRequestAuthority,
  type AgentRequestAuthority,
} from "../../src/core/orchestration-contract";
import { lowerModelProfile, resolveAgentPolicy, resolveModelProfile } from "../../src/core/model-profiles";
import { value } from "../fixtures/parse-result";

const cleanup: string[] = [];
afterAll(() => {
  for (const path of cleanup) rmSync(path, { recursive: true, force: true });
});

/** The historical binding: comment-analyzer ran on `mechanical` before it was
 * promoted. The tests assert this premise so they fail loudly rather than
 * silently passing if the catalog ever moves back. */
const ROLE = "comment-analyzer";
const STORED_PROFILE = "mechanical";

/** One run directory with an attempt-1 context already published. */
function publishedAttemptOne(
  prefix: string,
  profileId: string,
  slotSeed: string,
  requestSeed: string,
  protocolVersion: 1 | 2 = 1,
): Promise<Readonly<{ handle: RunDirHandle; attemptOne: AgentRequestAuthority; packet: ContextPacket }>> {
  const profile = resolveModelProfile(profileId);
  const runsRoot = mkdtempSync(join(tmpdir(), prefix));
  cleanup.push(runsRoot);
  const runDir = join(runsRoot, "run.storedauthority");
  mkdirSync(runDir);
  const handle = value(openRunDirectory(runsRoot, runDir));

  const section = value(
    encodeByteSection("wave-review-authority", JSON.stringify({ agent: ROLE })),
  );
  const slotId = value(parseSlotId(`slot:${slotSeed.repeat(32)}`));
  const requestId = value(parseRequestId(`wave-request:${requestSeed.repeat(32)}:1`));
  const packetInput = {
    requestId,
    role: ROLE,
    requiredSkill: "none",
    outputContract: "Emit an exact Review Packet.",
    fixedContext: Object.freeze([section]),
    variableContext: Object.freeze([]),
  };
  const packet = protocolVersion === 2
    ? value(buildReviewerContextPacket(packetInput, REVIEWER_PROTOCOL_V2))
    : value(buildContextPacket(packetInput));

  return handle.publishContext(packet).then((published) => {
    if (!published.ok) throw new Error("test context could not be published");
    // An immutable attempt-1 record: issued under `profileId`, with a
    // harnessBinding that truthfully records the model that actually ran.
    const attemptOne = value(parseStoredAgentRequestAuthority({
      runId: handle.runId,
      requestId,
      slotId,
      program: "wave-gate",
      role: ROLE,
      attempt: 1,
      modelProfile: profileId,
      harnessBinding: {
        pi: lowerModelProfile(value(profile), "pi"),
        claude: lowerModelProfile(value(profile), "claude-code"),
      },
      requiredSkill: null,
      contextDigest: packet.digest,
      outputSlot: { kind: "fixed-artifact-slot", path: `transcripts/${slotId}/attempt-1.raw` },
    }));
    return { handle, attemptOne, packet };
  });
}

describe("Wave attempt-2 derivation from stored attempt-1 authority", () => {
  it("preserves a grandfathered profile instead of re-checking today's policy", async () => {
    const currentPolicy = value(resolveAgentPolicy(ROLE));
    // Premise: the stored profile is NOT what policy would issue today.
    expect(currentPolicy.profile).not.toBe(STORED_PROFILE);

    const { handle, attemptOne, packet } = await publishedAttemptOne(
      "loom-stored-attempt2-", STORED_PROFILE, "a", "b",
    );

    // Previously threw: "role 'comment-analyzer' requires profile
    // 'focused-review', received 'mechanical'".
    const derived = deriveWaveAttemptTwo(handle, attemptOne, "attempt 1 omitted REVIEW_GENERATION");
    const attemptTwo = value(parseStoredAgentRequestAuthority(derived.request.authority));

    expect(attemptTwo.attempt).toBe(2);
    expect(attemptTwo.modelProfile).toBe(STORED_PROFILE);
    expect(attemptTwo.harnessBinding).toEqual(attemptOne.harnessBinding);
    expect(attemptTwo.requestId).toBe(attemptOne.requestId.replace(/:1$/, ":2"));
    expect(attemptTwo.outputSlot.path).toBe(attemptOne.outputSlot.path.replace(/attempt-1\.raw$/, "attempt-2.raw"));

    // The derivation must agree with the compatibility check that validates a
    // persisted attempt-2 — both derive the same value in the same mode.
    expect(persistedWaveAttemptTwoCompatibilityProblem(
      attemptOne, attemptTwo, packet, derived.packet,
    )).toBeNull();
  });

  it("keeps current descriptor and fixed bytes, appending exactly one bounded diagnostic instead of a duplicate schema", async () => {
    const policy = value(resolveAgentPolicy(ROLE));
    const { handle, attemptOne, packet } = await publishedAttemptOne("loom-v2-attempt2-", policy.profile, "e", "f", 2);
    const retry = deriveWaveAttemptTwo(handle, attemptOne, "bad input\n".repeat(2000));
    const authority = value(parseStoredAgentRequestAuthority(retry.request.authority));
    expect(retry.packet.schemaVersion).toBe(2);
    expect(retry.packet.fixedContext).toEqual(packet.fixedContext);
    expect(retry.packet.variableContext).toHaveLength(1);
    const section = retry.packet.variableContext[0]!;
    const parsed = parseWaveRetryDiagnosticSection(section.bytes, 2);
    expect(parsed.ok).toBe(true);
    // The bound is on the reason's JSON escape, as the section stores it.
    if (parsed.ok) expect(Buffer.byteLength(JSON.stringify(parsed.reason).slice(1, -1))).toBeLessThanOrEqual(WAVE_REVIEWER_RETRY_REASON_BYTES);
    if (parsed.ok) expect(parsed.reason.length).toBeLessThan("bad input\n".repeat(2000).length);
    expect(Buffer.from(section.bytes).toString()).toContain("unchanged reviewer-payload-schema");
    expect(Buffer.from(section.bytes).toString()).not.toContain("review_lifecycle");
    expect(persistedWaveAttemptTwoCompatibilityProblem(attemptOne, authority, packet, retry.packet)).toBeNull();
    expect(() => deriveWaveAttemptTwo(handle, attemptOne)).toThrow("requires its rejection diagnostic");
    const stripped = { ...retry.packet, variableContext: [] };
    const noDiagnostic = value(parseContextPacket({ ...stripped, digest: contextPacketDigest(stripped) }));
    const rewrittenAuthority = value(parseStoredAgentRequestAuthority({ ...authority, contextDigest: noDiagnostic.digest }));
    expect(persistedWaveAttemptTwoCompatibilityProblem(attemptOne, rewrittenAuthority, packet, noDiagnostic)).not.toBeNull();
  });

  it("preserves historical retry text exactly, including multiline rejection reasons", async () => {
    const policy = value(resolveAgentPolicy(ROLE));
    const { handle, attemptOne } = await publishedAttemptOne("loom-v1-retry-text-", policy.profile, "1", "2");
    const reason = "bad lifecycle JSON:\n  exact historical diagnostic  ";
    const retry = deriveWaveAttemptTwo(handle, attemptOne, reason);
    expect(Buffer.from(retry.packet.variableContext[0]!.bytes).toString()).toBe(`${WAVE_RETRY_PREAMBLE}${reason}\n\n${WAVE_RETRY_FIXED_TAIL}`);
    expect(parseWaveRetryDiagnosticSection(retry.packet.variableContext[0]!.bytes, 1)).toEqual({ ok: true, reason });
  });

  it("keeps the retry on the current profile when nothing was grandfathered", async () => {
    const policy = value(resolveAgentPolicy(ROLE));
    const { handle, attemptOne, packet } = await publishedAttemptOne(
      "loom-current-attempt2-", policy.profile, "c", "d",
    );

    const derived = deriveWaveAttemptTwo(handle, attemptOne, "attempt 1 was malformed");
    const attemptTwo = value(parseStoredAgentRequestAuthority(derived.request.authority));

    expect(attemptTwo.modelProfile).toBe(policy.profile);
    expect(persistedWaveAttemptTwoCompatibilityProblem(
      attemptOne, attemptTwo, packet, derived.packet,
    )).toBeNull();
  });
});

/** The one canonical attempt-2 envelope both retry issuance and the
 *  persisted-retry compatibility check derive. */
describe("deriveWaveAttemptTwoAuthority", () => {
  it("is exactly the envelope retry issuance publishes", async () => {
    const policy = value(resolveAgentPolicy(ROLE));
    const { handle, attemptOne } = await publishedAttemptOne("loom-envelope-attempt2-", policy.profile, "3", "4");
    const derived = deriveWaveAttemptTwo(handle, attemptOne, "attempt 1 was malformed");
    const published = value(parseStoredAgentRequestAuthority(derived.request.authority));
    expect(deriveWaveAttemptTwoAuthority(attemptOne, derived.packet.digest)).toEqual({ ok: true, value: published });
    expect(waveAttemptTwoRequestId(attemptOne)).toEqual({ ok: true, value: published.requestId });
  });

  it("refuses, with one message on every path, an attempt 1 whose request id has no attempt suffix", async () => {
    const policy = value(resolveAgentPolicy(ROLE));
    const { handle, attemptOne, packet } = await publishedAttemptOne("loom-envelope-suffix-", policy.profile, "5", "6");
    const unsuffixed = { ...attemptOne, requestId: value(parseRequestId(`wave-request:${"7".repeat(32)}`)) };
    const message = `Wave request ${unsuffixed.requestId} cannot derive canonical attempt-2 identity`;
    expect(waveAttemptTwoRequestId(unsuffixed)).toEqual({ ok: false, error: message });
    expect(deriveWaveAttemptTwoAuthority(unsuffixed, packet.digest)).toEqual({ ok: false, error: message });
    expect(persistedWaveAttemptTwoCompatibilityProblem(unsuffixed, attemptOne, packet, packet)).toBe(message);
    expect(() => deriveWaveAttemptTwo(handle, unsuffixed, "reason")).toThrow(message);
  });

  it("refuses a persisted retry whose envelope drifted from the derivation", async () => {
    const policy = value(resolveAgentPolicy(ROLE));
    const { handle, attemptOne, packet } = await publishedAttemptOne("loom-envelope-drift-", policy.profile, "8", "9");
    const derived = deriveWaveAttemptTwo(handle, attemptOne, "attempt 1 was malformed");
    const published = value(parseStoredAgentRequestAuthority(derived.request.authority));
    const drifted = { ...published, modelProfile: "mechanical" } as typeof published;
    expect(persistedWaveAttemptTwoCompatibilityProblem(attemptOne, drifted, packet, derived.packet))
      .toBe("persisted attempt-2 request envelope does not derive from attempt 1");
  });
});

/** The retry appendix of a re-issued retry is re-observed from the packet that
 *  recorded the rejection, never remembered in a caller or replaced by a notice. */
describe("observeWaveReviewerRetry", () => {
  it("re-observes the rejection reason from the durable retry packet a later resume re-issues", async () => {
    const policy = value(resolveAgentPolicy(ROLE));
    const { handle, attemptOne } = await publishedAttemptOne("loom-observe-wave-", policy.profile, "a1", "b1");
    const reason = "attempt 1 omitted REVIEW_GENERATION";
    const retry = deriveWaveAttemptTwo(handle, attemptOne, reason);
    const published = await handle.publishContext(retry.packet);
    expect(published.ok).toBe(true);
    expect(observeWaveReviewerRetry(handle, value(parseStoredAgentRequestAuthority(retry.request.authority)))).toEqual({
      ok: true,
      value: { kind: "wave-reviewer-retry", reason, protocolVersion: 1 },
    });
  });

  it("refuses a retry packet that predates the diagnostic section instead of inventing a notice", async () => {
    const policy = value(resolveAgentPolicy(ROLE));
    const { handle, attemptOne, packet } = await publishedAttemptOne("loom-observe-legacy-", policy.profile, "c1", "d1");
    // The legacy shape `persistedWaveAttemptTwoCompatibilityProblem` still
    // tolerates for v1: the attempt-1 envelope with only the retry identity
    // changed, and therefore no rejection record of any kind.
    const requestId = value(waveAttemptTwoRequestId(attemptOne));
    const legacyBody = { ...packet, requestId, variableContext: packet.variableContext };
    const legacy = value(parseContextPacket({ ...legacyBody, digest: contextPacketDigest(legacyBody) }));
    const published = await handle.publishContext(legacy);
    expect(published.ok).toBe(true);
    const authority = value(deriveWaveAttemptTwoAuthority(attemptOne, legacy.digest));
    const observed = observeWaveReviewerRetry(handle, authority);
    expect(observed.ok).toBe(false);
    if (observed.ok) return;
    expect(observed.error).toContain("wave-review-attempt-1-rejection");
    expect(observed.error).toContain("must not be re-issued");
  });
});

/**
 * Adopting a stored current retry whose diagnostic differs from the one this
 * pass derives (ADR-0110): only a retry protected state bound the slot to is
 * re-observed; every other one is refused, never adopted.
 */
describe("classifyStoredWaveRetry", () => {
  const stored = { requestId: value(parseRequestId(`wave-request:${"a".repeat(32)}:2`)), contextDigest: value(parseContextDigest("c".repeat(64))) };
  const recorded = { attempted: 2 as const, request_id: stored.requestId, context_digest: stored.contextDigest };

  it("adopts an archived v1 retry, or one carrying the derived diagnostic, as derived", () => {
    expect(classifyStoredWaveRetry({ protocolVersion: 1, derivedContextDigest: "d".repeat(64), stored, slot: { attempted: 1 } })).toBe("as-derived");
    expect(classifyStoredWaveRetry({ protocolVersion: 2, derivedContextDigest: stored.contextDigest, stored, slot: { attempted: 1 } })).toBe("as-derived");
  });

  it("re-observes a differing current retry only when the slot records exactly that request", () => {
    expect(classifyStoredWaveRetry({ protocolVersion: 2, derivedContextDigest: "d".repeat(64), stored, slot: recorded })).toBe("re-observe");
  });

  it.each([
    ["the slot still records attempt 1", { attempted: 1 as const }],
    ["the slot records another request", { ...recorded, request_id: "wave-request:other:2" }],
    ["the slot records another context", { ...recorded, context_digest: "e".repeat(64) }],
    ["the slot records attempt 2 without its request identity", { attempted: 2 as const }],
  ])("refuses a differing current retry when %s", (_case, slot) => {
    expect(classifyStoredWaveRetry({ protocolVersion: 2, derivedContextDigest: "d".repeat(64), stored, slot })).toBe("incompatible");
  });

  it("property: a differing current retry is re-observed exactly when the slot binds attempt 2 to its request and context", () => {
    const digest = fc.constantFrom("c".repeat(64), "d".repeat(64), "e".repeat(64));
    const requestId = fc.constantFrom(stored.requestId, "wave-request:other:2");
    const slot = fc.record({ attempted: fc.constantFrom(1 as const, 2 as const), request_id: requestId, context_digest: digest });
    fc.assert(fc.property(slot, digest, (candidate, derived) => {
      const adoption = classifyStoredWaveRetry({ protocolVersion: 2, derivedContextDigest: derived, stored, slot: candidate });
      const binds = candidate.attempted === 2 && candidate.request_id === stored.requestId && candidate.context_digest === stored.contextDigest;
      expect(adoption).toBe(derived === stored.contextDigest ? "as-derived" : binds ? "re-observe" : "incompatible");
    }));
  });
});

describe("persistedWaveReviewerRetry", () => {
  /** A current attempt 1 whose stored retry carries `storedReason`, while this pass derives `derivedReason`. */
  async function storedRetry(prefix: string, seeds: readonly [string, string], publish = true) {
    const policy = value(resolveAgentPolicy(ROLE));
    const { handle, attemptOne, packet } = await publishedAttemptOne(prefix, policy.profile, seeds[0], seeds[1], 2);
    const stored = deriveWaveAttemptTwo(handle, attemptOne, "the reason an earlier engine recorded");
    if (publish) expect((await handle.publishContext(stored.packet)).ok).toBe(true);
    const authority = value(parseStoredAgentRequestAuthority(stored.request.authority));
    const derived = deriveWaveAttemptTwo(handle, attemptOne, "the reason this pass derives");
    const protocol = { request: attemptOne, packet, protocolVersion: 2 as const };
    const recorded = { attempted: 2 as const, request_id: authority.requestId, context_digest: authority.contextDigest };
    return { handle, protocol, derived, stored, authority, recorded };
  }

  it("keeps the derived retry when no retry was stored", async () => {
    const { handle, protocol, derived } = await storedRetry("loom-retry-none-", ["e2", "f2"], false);
    expect(persistedWaveReviewerRetry(handle, "T1", protocol, derived, [], { attempted: 1 })).toEqual({ retry: derived });
  });

  it("re-observes the stored retry's own reason when the slot records exactly that request", async () => {
    const { handle, protocol, derived, stored, authority, recorded } = await storedRetry("loom-retry-recorded-", ["e3", "f3"]);
    const adopted = persistedWaveReviewerRetry(handle, "T1", protocol, derived, [authority], recorded);
    expect(adopted.observedReason).toBe("the reason an earlier engine recorded");
    expect(adopted.retry.packet).toEqual(stored.packet);
  });

  it("refuses a differing stored retry the slot never recorded, rather than adopt its diagnostic", async () => {
    const { handle, protocol, derived, authority, recorded } = await storedRetry("loom-retry-unrecorded-", ["e4", "f4"]);
    for (const slot of [{ attempted: 1 as const }, { ...recorded, request_id: "wave-request:other:2" }]) {
      expect(() => persistedWaveReviewerRetry(handle, "T1", protocol, derived, [authority], slot))
        .toThrow("current retry diagnostic differs from the captured attempt-1 rejection");
    }
  });

  it("fails closed when the stored retry's packet cannot be read", async () => {
    const { handle, protocol, derived, authority, recorded } = await storedRetry("loom-retry-unreadable-", ["e5", "f5"], false);
    expect(() => persistedWaveReviewerRetry(handle, "T1", protocol, derived, [authority], recorded)).toThrow(authority.contextDigest);
  });
});
