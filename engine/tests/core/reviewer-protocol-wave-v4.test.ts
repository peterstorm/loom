/**
 * Wave reviewer protocol v4 (ADR-0084): the Wave payload carries no packet
 * identity, and the engine binds the Review Packet ID and Review Generation
 * from the issued subject. A v2-registered Wave run is unchanged, and v4 is
 * Wave-only.
 */
import { describe, expect, it } from "vitest";
import { buildReviewerContextPacket, encodeByteSection, parseContextPacket, type ContextPacket } from "../../src/core/context-packets";
import {
  REVIEWER_PAYLOAD_EXAMPLE_V2, REVIEWER_PAYLOAD_SCHEMA_V2, REVIEWER_PROTOCOL_V2, WAVE_REVIEWER_PAYLOAD_SCHEMA_V4,
  WAVE_REVIEWER_PROTOCOL_V4, WAVE_REVIEWER_WIRE_CONTRACT_EXAMPLE_V4, parseReviewerProtocolDescriptorFor,
  parseReviewerProtocolDescriptorV2, parseWaveReviewerProtocolDescriptor, type ReviewerProtocolDescriptor,
} from "../../src/core/reviewer-contract";
import { parseReviewerPayloadV2, parseWaveReviewerPayloadV4 } from "../../src/core/reviewer-protocol";
import { sha256Hex } from "../../src/core/digest";
import { parseOrchestrationRunId, parseRequestId, type SpawnRequest } from "../../src/core/orchestration-contract";
import {
  parseIssuedReviewerProtocol, parseReviewerEvidence, type ReviewerProtocolRegistration, type ReviewerSubjectBinding,
} from "../../src/core/review-output";
import { attributeFindings } from "../../src/core/findings";
import { notAssessed } from "../../src/core/prior-assessment-ledger";
import { value } from "../fixtures/parse-result";
import { publishReviewerRequest } from "../fixtures/reviewer-publication";

const bytes = (raw: unknown) => new TextEncoder().encode(JSON.stringify(raw));
const runId = value(parseOrchestrationRunId("run.wave-v4"));
const priors = attributeFindings([
  { severity: "critical", claim: "one", file: null, line: null },
  { severity: "critical", claim: "two", file: null, line: null },
], "prior");
const packetId = "a".repeat(64);
const generation = 3;
const critical = { ...REVIEWER_PAYLOAD_EXAMPLE_V2.findings[0]!, file: "src/a.ts", line: 4 };

const publish = (packet: ContextPacket, program: "wave-gate" | "standalone-review"): SpawnRequest =>
  publishReviewerRequest(packet, { runId, program, attempt: 1 });

function waveInput() {
  const section = { runId, wave: 1, authorityDigest: "b".repeat(64), batchEpoch: "c".repeat(64), subject: { role: "code-reviewer", taskId: "T1" },
    taskRun: { taskId: "T1", generation, packetId, headSha: "c".repeat(64) },
    task: { id: "T1", description: "review", agent: "code-implementer-agent", reviewGeneration: generation, planContext: null,
      specAnchors: [], specContributions: [], declaredFiles: ["src/a.ts"], modifiedFiles: ["src/b.ts"], proof: null, testResult: null, priorFindings: priors },
    specCheckScope: null, packetId, specFile: null, planFile: null };
  return { requestId: value(parseRequestId("request:code-reviewer:1")), role: "code-reviewer", requiredSkill: "none",
    fixedContext: [value(encodeByteSection("wave-review-authority", JSON.stringify(section)))], variableContext: [] };
}

const subject: Extract<ReviewerSubjectBinding, { kind: "wave-review" }> = {
  kind: "wave-review", runId, scope: ["src/a.ts", "src/b.ts"], taskId: "T1", packetId, generation,
  priorFindingIds: priors.map(({ id }) => id),
};

function waveAuthority(descriptor: ReviewerProtocolDescriptor) {
  const packet = value<ContextPacket>(buildReviewerContextPacket(waveInput(), descriptor));
  const request = publish(packet, "wave-gate");
  const registration: ReviewerProtocolRegistration = { schemaVersion: 2, runId, program: "wave-gate", reviewerProtocol: descriptor };
  return value(parseIssuedReviewerProtocol({ request, packet, registration, subject }));
}

const assessed = subject.priorFindingIds.map((finding_id) => ({ finding_id, verdict: "still_present", reason: "remains" }));
const v4Payload = (overrides: Record<string, unknown> = {}) =>
  ({ schemaVersion: 4, kind: "wave-review", prior_findings: assessed, findings: [critical], ...overrides });

describe("Wave reviewer protocol v4", () => {
  it("admits a payload without packet identity and binds packet and generation from the issued subject", () => {
    const evidence = parseReviewerEvidence(waveAuthority(WAVE_REVIEWER_PROTOCOL_V4), bytes(v4Payload()));
    expect(evidence.ok).toBe(true);
    if (!evidence.ok || evidence.value.kind !== "wave-review" || evidence.value.protocolVersion !== 2) throw new Error("current Wave evidence expected");
    expect(evidence.value.bound.packetId).toBe(packetId);
    expect(evidence.value.bound.generation).toBe(generation);
    expect(evidence.value.bound.priorAssessments.map(({ finding_id }) => finding_id)).toEqual(subject.priorFindingIds);
    expect(evidence.value.findings.criticalCount).toBe(1);
  });

  it.each([
    ["packetId", { packetId }],
    ["generation", { generation }],
  ])("refuses a v4 payload that carries %s", (_field, extra) => {
    const evidence = parseReviewerEvidence(waveAuthority(WAVE_REVIEWER_PROTOCOL_V4), bytes(v4Payload(extra)));
    expect(evidence.ok).toBe(false);
    if (evidence.ok) return;
    expect(evidence.error.code).toBe("invalid-payload");
    expect(evidence.error.message).toContain("issued Wave v4 schema");
  });

  // Issue #247: T52 and T57 reviewers returned `prior_findings: []` beside real
  // findings and the whole payload was refused, discarding the findings. The
  // engine owns the ledger (ADR-0110): the payload is admitted with its findings,
  // and each omitted prior ID is recorded as not assessed, never as a judgment.
  it("admits an empty prior echo with its findings, recording every issued prior as not assessed", () => {
    const evidence = parseReviewerEvidence(waveAuthority(WAVE_REVIEWER_PROTOCOL_V4), bytes(v4Payload({ prior_findings: [] })));
    if (!evidence.ok || evidence.value.kind !== "wave-review" || evidence.value.protocolVersion !== 2) throw new Error("current Wave evidence expected");
    expect(evidence.value.findings.drafts).toHaveLength(1);
    expect(evidence.value.bound.priorAssessments).toEqual(subject.priorFindingIds.map(notAssessed));
  });

  it("admits a partial, reordered prior roster in issued order, keeping each judged assessment", () => {
    const [first, second] = assessed;
    const evidence = parseReviewerEvidence(waveAuthority(WAVE_REVIEWER_PROTOCOL_V4), bytes(v4Payload({ prior_findings: [second] })));
    if (!evidence.ok || evidence.value.kind !== "wave-review") throw new Error("Wave evidence expected");
    expect(evidence.value.bound.priorAssessments).toEqual([notAssessed(first!.finding_id), second]);
    const reordered = parseReviewerEvidence(waveAuthority(WAVE_REVIEWER_PROTOCOL_V4), bytes(v4Payload({ prior_findings: [...assessed].reverse() })));
    if (!reordered.ok || reordered.value.kind !== "wave-review") throw new Error("Wave evidence expected");
    expect(reordered.value.bound.priorAssessments).toEqual(assessed);
  });

  it.each([
    ["duplicated", [...assessed, ...assessed], 2, `"${assessed[0]!.finding_id}" is assessed more than once`],
    ["unissued", [{ finding_id: "T1:prior-9", verdict: "still_present", reason: "x" }], 0, '"T1:prior-9" was not issued to this review'],
  ])("refuses a prior roster it cannot bind: %s", (_case, prior_findings, index, sentence) => {
    const evidence = parseReviewerEvidence(waveAuthority(WAVE_REVIEWER_PROTOCOL_V4), bytes(v4Payload({ prior_findings })));
    expect(evidence).toMatchObject({ ok: false, error: { code: "invalid-prior-assessments", path: `/prior_findings/${index}/finding_id` } });
    if (!evidence.ok) expect(evidence.error.message).toContain(sentence);
  });

  // Issue #247 comment: a Wave gate lost a final-attempt slot to `basis: null`
  // (`expected object`). On an advisory the basis is optional, and null says
  // "none" as plainly as an absent key, so the advisory is admitted without one.
  // A critical's basis is its evidence, not bookkeeping: null still refuses.
  it("reads an advisory's null basis as absent", () => {
    const advisory = { severity: "advisory", file: "src/a.ts", line: 2, claim: "c", reason: "r", basis: null };
    const evidence = parseReviewerEvidence(waveAuthority(WAVE_REVIEWER_PROTOCOL_V4), bytes(v4Payload({ findings: [advisory] })));
    if (!evidence.ok || evidence.value.kind !== "wave-review") throw new Error(`Wave evidence expected: ${JSON.stringify(evidence)}`);
    expect(evidence.value.findings.drafts).toEqual([{ protocolVersion: 2, severity: "advisory", file: "src/a.ts", line: 2, claim: "c", reason: "r" }]);
    expect(parseReviewerPayloadV2(bytes({ schemaVersion: 2, kind: "standalone-review", findings: [advisory] })).ok).toBe(true);
  });

  it("still refuses a critical's null basis, naming it", () => {
    const evidence = parseReviewerEvidence(waveAuthority(WAVE_REVIEWER_PROTOCOL_V4), bytes(v4Payload({ findings: [{ ...critical, basis: null }] })));
    expect(evidence).toMatchObject({ ok: false, error: { code: "invalid-payload", path: "/findings/0/basis" } });
  });

  it("completes the ledger the same way under a v2-registered Wave run", () => {
    const evidence = parseReviewerEvidence(waveAuthority(REVIEWER_PROTOCOL_V2),
      bytes({ schemaVersion: 2, kind: "wave-review", packetId, generation, prior_findings: [], findings: [critical] }));
    if (!evidence.ok || evidence.value.kind !== "wave-review") throw new Error("Wave evidence expected");
    expect(evidence.value.bound.priorAssessments).toEqual(subject.priorFindingIds.map(notAssessed));
  });

  it("names the out-of-scope finding file", () => {
    const evidence = parseReviewerEvidence(
      waveAuthority(WAVE_REVIEWER_PROTOCOL_V4),
      bytes(v4Payload({ findings: [{ ...critical, file: "src/outside.ts" }] })),
    );
    expect(evidence).toMatchObject({ ok: false, error: {
      code: "out-of-scope", path: "/findings/0/file",
      message: "findings[0].file is outside the frozen review scope: src/outside.ts",
    } });
  });

  it("refuses the v2 envelope under a v4 registration with the v4 envelope named", () => {
    const evidence = parseReviewerEvidence(waveAuthority(WAVE_REVIEWER_PROTOCOL_V4),
      bytes({ schemaVersion: 2, kind: "wave-review", packetId, generation, prior_findings: assessed, findings: [] }));
    expect(evidence.ok).toBe(false);
    if (!evidence.ok) expect(evidence.error.message).toContain('"schemaVersion": 4');
  });

  it("issues the v4 schema bytes and descriptor in the Context Packet, and the packet round-trips", () => {
    const packet = value(buildReviewerContextPacket(waveInput(), WAVE_REVIEWER_PROTOCOL_V4));
    expect(packet.reviewerProtocol).toEqual(WAVE_REVIEWER_PROTOCOL_V4);
    const schema = packet.fixedContext.find(({ label }) => label === "reviewer-payload-schema");
    expect(new TextDecoder().decode(Uint8Array.from(schema!.bytes))).toBe(WAVE_REVIEWER_PAYLOAD_SCHEMA_V4);
    expect(value(parseContextPacket(JSON.parse(JSON.stringify(packet)))).digest).toBe(packet.digest);
    expect(WAVE_REVIEWER_PROTOCOL_V4.schemaDigest).toBe(sha256Hex(WAVE_REVIEWER_PAYLOAD_SCHEMA_V4));
  });

  it.each([
    ["a v2 packet relabelled with the v4 descriptor", REVIEWER_PROTOCOL_V2, WAVE_REVIEWER_PROTOCOL_V4],
    ["a v4 packet relabelled with the v2 descriptor", WAVE_REVIEWER_PROTOCOL_V4, REVIEWER_PROTOCOL_V2],
  ] as const)("refuses %s: its descriptor and schema section disagree", (_case, issued, forgedDescriptor) => {
    const packet = value(buildReviewerContextPacket(waveInput(), issued));
    const forged = { ...JSON.parse(JSON.stringify(packet)), reviewerProtocol: forgedDescriptor };
    expect(parseContextPacket(forged)).toEqual({ ok: false, error: {
      kind: "invalid-context-packet", field: "fixedContext",
      message: "reviewer section reviewer-payload-schema must contain the exact supported bytes",
    } });
  });

  it.each([
    ["a v4 registration over a v2 packet", REVIEWER_PROTOCOL_V2, WAVE_REVIEWER_PROTOCOL_V4],
    ["a v2 registration over a v4 packet", WAVE_REVIEWER_PROTOCOL_V4, REVIEWER_PROTOCOL_V2],
  ] as const)("refuses %s", (_case, issued, registered) => {
    const packet = value<ContextPacket>(buildReviewerContextPacket(waveInput(), issued));
    const request = publish(packet, "wave-gate");
    const parsed = parseIssuedReviewerProtocol({ request, packet, subject,
      registration: { schemaVersion: 2, runId, program: "wave-gate", reviewerProtocol: registered } });
    expect(parsed).toEqual({ ok: false, error: {
      kind: "reviewer-protocol-failed", code: "authority-mismatch", path: "/registration/reviewerProtocol",
      message: "current registration requires the exact supported descriptor",
    } });
  });

  it("parses the shown Wave example with the v4 parser", () => {
    expect(parseWaveReviewerPayloadV4(bytes(WAVE_REVIEWER_WIRE_CONTRACT_EXAMPLE_V4)).ok).toBe(true);
    expect(WAVE_REVIEWER_WIRE_CONTRACT_EXAMPLE_V4).not.toHaveProperty("packetId");
  });

  it.each([
    ["a standalone-review kind", { kind: "standalone-review" }, "/kind"],
    ["a standalone-successor-review kind", { kind: "standalone-successor-review" }, "/kind"],
    ["an unknown top-level key", { extra: 1 }, ""],
  ])("refuses a schemaVersion 4 payload with %s against the issued Wave v4 schema", (_case, overrides, path) => {
    const parsed = parseWaveReviewerPayloadV4(bytes(v4Payload(overrides)));
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.error).toMatchObject({ kind: "reviewer-protocol-failed", code: "invalid-payload", path });
    expect(parsed.error.message).toContain("issued Wave v4 schema");
  });
});

describe("Wave reviewer protocol v2 stays as it was", () => {
  it("keeps the v2 schema bytes", () => {
    expect(REVIEWER_PROTOCOL_V2.schemaDigest).toBe(sha256Hex(REVIEWER_PAYLOAD_SCHEMA_V2));
    expect(REVIEWER_PROTOCOL_V2.schemaDigest).toBe("3ac3395301c1d38f41cd93accb19b942e832d7ebced990976335208259f40c37");
  });

  it("still requires packetId and generation and refuses a v4 payload", () => {
    const authority = waveAuthority(REVIEWER_PROTOCOL_V2);
    expect(parseReviewerEvidence(authority, bytes(v4Payload())).ok).toBe(false);
    expect(parseReviewerEvidence(authority, bytes({ schemaVersion: 2, kind: "wave-review", prior_findings: assessed, findings: [] })).ok).toBe(false);
    expect(parseReviewerEvidence(authority,
      bytes({ schemaVersion: 2, kind: "wave-review", packetId, generation, prior_findings: assessed, findings: [critical] })).ok).toBe(true);
  });
});

describe("v4 is Wave-only", () => {
  it("parses v4 only for the wave-gate program", () => {
    expect(parseWaveReviewerProtocolDescriptor(WAVE_REVIEWER_PROTOCOL_V4).ok).toBe(true);
    expect(parseReviewerProtocolDescriptorFor("wave-gate", WAVE_REVIEWER_PROTOCOL_V4).ok).toBe(true);
    expect(parseReviewerProtocolDescriptorFor("standalone-review", WAVE_REVIEWER_PROTOCOL_V4).ok).toBe(false);
    expect(parseReviewerProtocolDescriptorV2(WAVE_REVIEWER_PROTOCOL_V4).ok).toBe(false);
    expect(parseReviewerProtocolDescriptorFor("standalone-review", REVIEWER_PROTOCOL_V2).ok).toBe(true);
  });

  it("refuses a standalone registration that carries the v4 descriptor", () => {
    const input = { requestId: value(parseRequestId("request:code-reviewer:1")), role: "code-reviewer", requiredSkill: "none",
      fixedContext: [value(encodeByteSection("standalone-review-authority", JSON.stringify({ runId, scope: ["src/a.ts"], role: "code-reviewer", attempt: 1 })))],
      variableContext: [] };
    const packet = value<ContextPacket>(buildReviewerContextPacket(input, WAVE_REVIEWER_PROTOCOL_V4));
    const request = publish(packet, "standalone-review");
    const parsed = parseIssuedReviewerProtocol({ request, packet,
      subject: { kind: "standalone-review", runId, scope: ["src/a.ts"] },
      registration: { schemaVersion: 2, runId, program: "standalone-review", reviewerProtocol: WAVE_REVIEWER_PROTOCOL_V4 } });
    expect(parsed).toMatchObject({ ok: false, error: { code: "authority-mismatch", path: "/registration/reviewerProtocol" } });
  });
});
