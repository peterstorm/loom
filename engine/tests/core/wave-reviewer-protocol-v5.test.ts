/**
 * Wave Reviewer Protocol v5 (ADR-0128): an issued prior Finding closes only on
 * an admitted, specific answer.
 *
 * - The request's schema is built from its issued roster: `prior_findings` is
 *   an object whose keys are exactly the issued Finding IDs, each required, no
 *   other key admitted. The parse decides completeness.
 * - A duplicate key is refused by the byte parse, never resolved to its last value.
 * - Attempt 1 that leaves an issued ID out is refused and retried naming it; the
 *   final attempt that leaves one out ends the slot `prior-unassessed`. Nothing is
 *   ever admitted with an issued ID missing, and the engine writes no verdict.
 * - v4 history (descriptors, packets, payloads and stored `not_assessed` votes)
 *   still loads under its own descriptor.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { buildReviewerContextPacket, encodeByteSection, parseContextPacket, type ContextPacket } from "../../src/core/context-packets";
import {
  REVIEWER_IMPACT_RUBRIC_V1,
  REVIEWER_PAYLOAD_LIMITS,
  REVIEWER_PROTOCOL_V2,
  WAVE_REVIEWER_PAYLOAD_SCHEMA_V5,
  WAVE_REVIEWER_PROTOCOL_V4,
  WAVE_REVIEWER_PROTOCOL_V5,
  parseReviewerProtocolDescriptorFor,
  parseWaveReviewerProtocolDescriptor,
  waveRequestProtocol,
  waveReviewerPayloadSchemaV5For,
  type ReviewerProtocolDescriptor,
} from "../../src/core/reviewer-contract";
import { sha256Hex } from "../../src/core/digest";
import { parseOrchestrationRunId, parseRequestId, type SpawnRequest } from "../../src/core/orchestration-contract";
import { publishReviewerRequest } from "../fixtures/reviewer-publication";
import {
  parseIssuedReviewerProtocol,
  parseReviewerEvidence,
  resolveIssuedTaskReviewFindings,
  type IssuedWaveReviewerProtocol,
  type ReviewerSubjectBinding,
} from "../../src/core/review-output";
import { attributeFindings, parseFindingId } from "../../src/core/findings";
import { parseWaveReviewerPayloadV5, parseWaveReviewerPayloadV5Template } from "../../src/core/reviewer-protocol";
import { parseStoredPriorAssessments } from "../../src/core/prior-assessment-ledger";
import { NOT_ASSESSED_REASON, type Finding } from "../../src/types";
import { value } from "../fixtures/parse-result";
import { waveReviewerPayload } from "../fixtures/wave-reviewer-payload";

const runId = value(parseOrchestrationRunId("run.wave-reviewer-v5"));
const PACKET = "a".repeat(64);
const HEAD = "c".repeat(64);
const GENERATION = 2;
const ROLE = "code-reviewer";
const SCOPE = ["src/a.ts"] as const;

const encode = (text: string) => new TextEncoder().encode(text);
const json = (raw: unknown) => encode(JSON.stringify(raw));

/** `count` prior Findings raised by one earlier reviewer: IDs `old-reviewer-1` … `old-reviewer-<count>`. */
const priorsOf = (count: number): readonly Finding[] => count === 0 ? [] : attributeFindings(
  Array.from({ length: count }, (_, index) => ({ severity: "advisory" as const, claim: `prior ${index + 1}`, file: null, line: null })),
  "old-reviewer");

const publish = (packet: ContextPacket, attempt: 1 | 2): SpawnRequest =>
  publishReviewerRequest(packet, { runId, program: "wave-gate", attempt });

/** The issued packet of one Wave review request over `priors`, under `descriptor`. */
function wavePacket(priors: readonly Finding[], descriptor: ReviewerProtocolDescriptor, attempt: 1 | 2): ContextPacket {
  return value<ContextPacket>(buildReviewerContextPacket(wavePacketInput(priors, attempt), waveRequestProtocol(descriptor, priors.map(({ id }) => id))));
}

/** The caller sections of one Wave review request over `priors`: what issuance wraps in the reviewer contract. */
function wavePacketInput(priors: readonly Finding[], attempt: 1 | 2) {
  const section = { runId, wave: 1, authorityDigest: "b".repeat(64), batchEpoch: HEAD, subject: { role: ROLE, taskId: "T1" },
    taskRun: { taskId: "T1", generation: GENERATION, packetId: PACKET, headSha: HEAD },
    task: { id: "T1", description: "review", agent: "code-implementer-agent", reviewGeneration: GENERATION, planContext: null,
      specAnchors: [], specContributions: [], declaredFiles: ["src/a.ts"], modifiedFiles: [], proof: null, testResult: null, priorFindings: priors },
    specCheckScope: null, packetId: PACKET, specFile: null, planFile: null };
  const input = { requestId: value(parseRequestId(`request:${ROLE}:${attempt}`)), role: ROLE, requiredSkill: "none",
    fixedContext: [value(encodeByteSection("wave-review-authority", JSON.stringify(section)))], variableContext: [] };
  return input;
}

/** The issued-authority join for one Wave review request over `priors`, its packet and subject built from them. */
function issuedJoin(priors: readonly Finding[], attempt: 1 | 2, descriptor: ReviewerProtocolDescriptor = WAVE_REVIEWER_PROTOCOL_V5) {
  const packet = wavePacket(priors, descriptor, attempt);
  const subject: ReviewerSubjectBinding = {
    kind: "wave-review", runId, scope: [...SCOPE], taskId: "T1", packetId: PACKET, generation: GENERATION,
    priorFindingIds: priors.map(({ id }) => id),
  };
  return parseIssuedReviewerProtocol({ request: publish(packet, attempt), packet,
    registration: { schemaVersion: 2, runId, program: "wave-gate", reviewerProtocol: descriptor }, subject });
}

function issued(priors: readonly Finding[], attempt: 1 | 2, descriptor: ReviewerProtocolDescriptor = WAVE_REVIEWER_PROTOCOL_V5): IssuedWaveReviewerProtocol {
  const protocol = value(issuedJoin(priors, attempt, descriptor));
  if (protocol.subject.kind !== "wave-review") throw new Error("Wave authority expected");
  return protocol as IssuedWaveReviewerProtocol;
}

/** A prior Finding carrying exactly `id`: a roster ID `attributeFindings` would never mint, as a forged or hostile one would be. */
const priorWithId = (id: string): Finding => {
  const parsed = parseFindingId(id);
  if (parsed === null) throw new Error(`not a Finding ID: ${id}`);
  return { ...priorsOf(1)[0]!, id: parsed };
};

const verdictFor = (id: string) => ({ verdict: "still_present" as const, reason: `checked ${id}` });
const keyed = (ids: readonly string[]) => Object.fromEntries(ids.map((id) => [id, verdictFor(id)]));
const v5Payload = (ids: readonly string[], findings: readonly unknown[] = []) =>
  json({ schemaVersion: 5, kind: "wave-review", prior_findings: keyed(ids), findings });

/** A roster of 0–8 issued prior Findings, and a subset of their IDs in an arbitrary order. */
const rosterAndSubset = fc.integer({ min: 0, max: 8 }).chain((count) => {
  const ids = priorsOf(count).map(({ id }) => id);
  return fc.tuple(fc.constant(ids), fc.shuffledSubarray(ids));
});

describe("the v5 request schema (ADR-0128)", () => {
  it("names every issued ID as a required key and admits no other key", () => {
    type Node = { $ref?: string; properties?: Record<string, Node>; required?: string[]; additionalProperties?: boolean };
    const schema = JSON.parse(waveReviewerPayloadSchemaV5For(["code-reviewer-1", "pr-test-analyzer-2"])) as Node & { $defs: Record<string, Node> };
    // The rendered schema shares subschemas through local $defs refs.
    const resolve = (node: Node): Node => node.$ref === undefined ? node : schema.$defs[node.$ref.slice("#/$defs/".length)]!;
    const roster = resolve(resolve(schema).properties!.prior_findings!);
    expect(roster.required).toEqual(["code-reviewer-1", "pr-test-analyzer-2"]);
    expect(roster.additionalProperties).toBe(false);
    expect(Object.keys(roster.properties!)).toEqual(["code-reviewer-1", "pr-test-analyzer-2"]);
  });

  it("property: a v5 packet carries its roster typed, its schema section is the schema over exactly that roster, and it round-trips", () => {
    fc.assert(fc.property(fc.integer({ min: 0, max: 8 }), (count) => {
      const priors = priorsOf(count);
      const packet = wavePacket(priors, WAVE_REVIEWER_PROTOCOL_V5, 1);
      if (packet.schemaVersion !== 2) throw new Error("a schema-2 reviewer packet expected");
      expect(packet.priorRoster).toEqual(priors.map(({ id }) => id));
      const section = packet.fixedContext.find(({ label }) => label === "reviewer-payload-schema")!;
      expect(new TextDecoder().decode(Uint8Array.from(section.bytes))).toBe(waveReviewerPayloadSchemaV5For(priors.map(({ id }) => id)));
      expect(value(parseContextPacket(JSON.parse(JSON.stringify(packet))))).toEqual(packet);
    }), { numRuns: 12 });
  });

  it("a v2 or v4 packet carries no roster, so its identity is what it always was", () => {
    for (const descriptor of [REVIEWER_PROTOCOL_V2, WAVE_REVIEWER_PROTOCOL_V4]) {
      const packet = wavePacket(priorsOf(2), descriptor, 1);
      expect(Object.hasOwn(packet, "priorRoster")).toBe(false);
      expect(value(buildReviewerContextPacket(wavePacketInput(priorsOf(2), 1), descriptor)).digest).toBe(packet.digest);
    }
  });

  it("the descriptor binds the generic v5 family, distinct from v4", () => {
    expect(WAVE_REVIEWER_PROTOCOL_V5).toMatchObject({ protocol: "loom-reviewer", version: 5, rubricVersion: 1,
      schemaDigest: sha256Hex(WAVE_REVIEWER_PAYLOAD_SCHEMA_V5), rubricDigest: sha256Hex(REVIEWER_IMPACT_RUBRIC_V1) });
    expect(WAVE_REVIEWER_PROTOCOL_V5.schemaDigest).not.toBe(WAVE_REVIEWER_PROTOCOL_V4.schemaDigest);
    expect(value(parseWaveReviewerProtocolDescriptor(JSON.parse(JSON.stringify(WAVE_REVIEWER_PROTOCOL_V5))))).toEqual(WAVE_REVIEWER_PROTOCOL_V5);
    // v5 is Wave-only: standalone review admits v2 alone.
    expect(parseReviewerProtocolDescriptorFor("standalone-review", WAVE_REVIEWER_PROTOCOL_V5).ok).toBe(false);
  });
});

describe("the keyed v5 parse decides completeness", () => {
  it("property: for every subset of the issued IDs, the parse admits exactly the complete payloads, and refuses the rest as a typed omission naming the omitted IDs in issued order", () => {
    fc.assert(fc.property(rosterAndSubset, ([ids, subset]) => {
      const parsed = parseWaveReviewerPayloadV5(v5Payload(subset), ids);
      expect(parsed.ok).toBe(subset.length === ids.length);
      if (parsed.ok) expect(new Set(Object.keys(parsed.value.prior_findings))).toEqual(new Set(ids));
      else expect(parsed.error).toMatchObject({ code: "omitted-prior-findings", path: "/prior_findings",
        omitted: ids.filter((id) => !subset.includes(id)) });
    }));
  });

  it("a real defect beside an omission is refused as itself, never as the omission", () => {
    const ids: readonly string[] = priorsOf(2).map(({ id }) => id);
    const answered = ids[0]!;
    // The answered key carries a verdict outside the vocabulary; the other issued key is missing.
    const parsed = parseWaveReviewerPayloadV5(json({ schemaVersion: 5, kind: "wave-review",
      prior_findings: { [answered]: { verdict: "probably_fixed", reason: "unsure" } }, findings: [] }), ids);
    expect(parsed.ok).toBe(false);
    if (parsed.ok) throw new Error("unreachable");
    expect(parsed.error.code).toBe("invalid-payload");
    expect(parsed.error.path).toBe(`/prior_findings/${answered}/verdict`);
    expect(parsed.error).not.toHaveProperty("omitted");
  });

  it.each([["an array", []], ["null", null], ["a string", "all of them"]])("a roster that is %s is a shape defect, not an omission", (_, roster) => {
    const ids = priorsOf(2).map(({ id }) => id);
    const parsed = parseWaveReviewerPayloadV5(json({ schemaVersion: 5, kind: "wave-review", prior_findings: roster, findings: [] }), ids);
    expect(parsed.ok).toBe(false);
    if (parsed.ok) throw new Error("unreachable");
    expect(parsed.error.code).toBe("invalid-payload");
    expect(parsed.error.path).toBe("/prior_findings");
  });

  it("property: an unissued key is refused even beside every issued one", () => {
    fc.assert(fc.property(rosterAndSubset, fc.stringMatching(/^[a-z]{1,8}-[1-9][0-9]{2}$/), ([ids], stray) => {
      fc.pre(!ids.some((id) => id === stray));
      const parsed = parseWaveReviewerPayloadV5(v5Payload([...ids, stray]), ids);
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) expect(parsed.error.path).toBe("/prior_findings");
    }));
  });

  it("property: a duplicated key is refused by the byte parse, never resolved to its last value", () => {
    fc.assert(fc.property(fc.integer({ min: 1, max: 8 }).chain((count) => {
      const ids = priorsOf(count).map(({ id }) => id);
      return fc.tuple(fc.constant(ids), fc.constantFrom(...ids), fc.constantFrom("resolved_by_remediation", "still_present"));
    }), ([ids, repeated, second]) => {
      const entries = ids.map((id) => `${JSON.stringify(id)}:${JSON.stringify(verdictFor(id))}`);
      const duplicate = `${JSON.stringify(repeated)}:${JSON.stringify({ verdict: second, reason: "a second answer" })}`;
      const text = `{"schemaVersion":5,"kind":"wave-review","prior_findings":{${[...entries, duplicate].join(",")}},"findings":[]}`;
      const parsed = parseWaveReviewerPayloadV5(encode(text), ids);
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) {
        expect(parsed.error.code).toBe("duplicate-key");
        expect(parsed.error.path).toBe(`/prior_findings/${repeated}`);
      }
      // The template parse the emission edge runs refuses it too.
      expect(parseWaveReviewerPayloadV5Template(encode(text)).ok).toBe(false);
    }));
  });

  it("the payload fixture refuses to collapse a repeated finding_id, so a duplicate is only ever spelled as raw bytes", () => {
    const [id] = priorsOf(1).map(({ id }) => id);
    const twice = [{ finding_id: id, ...verdictFor(id!) }, { finding_id: id, verdict: "still_present", reason: "a second answer" }];
    expect(() => waveReviewerPayload({ version: 5, body: { prior_findings: twice, findings: [] } })).toThrow(/twice/);
  });

  it("refuses a v4 array roster and the copied packet identity", () => {
    const ids = priorsOf(1).map(({ id }) => id);
    expect(parseWaveReviewerPayloadV5(json({ schemaVersion: 5, kind: "wave-review",
      prior_findings: [{ finding_id: ids[0], ...verdictFor(ids[0]!) }], findings: [] }), ids).ok).toBe(false);
    expect(parseWaveReviewerPayloadV5(json({ schemaVersion: 5, kind: "wave-review", packetId: PACKET, generation: GENERATION,
      prior_findings: keyed(ids), findings: [] }), ids).ok).toBe(false);
  });
});

describe("admission never accepts an omission (ADR-0128)", () => {
  it("property: a complete payload is admitted on either attempt; an omission refuses attempt 1 naming exactly the omitted IDs and fails the final attempt prior-unassessed", () => {
    fc.assert(fc.property(fc.integer({ min: 0, max: 6 }).chain((count) => {
      const priors = priorsOf(count);
      return fc.tuple(fc.constant(priors), fc.shuffledSubarray(priors.map(({ id }) => id)), fc.constantFrom(1 as const, 2 as const));
    }), ([priors, subset, attempt]) => {
      const ids = priors.map(({ id }) => id);
      const omitted = ids.filter((id) => !subset.includes(id));
      const resolution = resolveIssuedTaskReviewFindings(issued(priors, attempt), v5Payload(subset));
      if (omitted.length === 0) {
        expect(resolution.kind).toBe("bound-findings");
        if (resolution.kind === "bound-findings") {
          // Every vote is the reviewer's own, in issued order: none is engine-written.
          expect(resolution.bound.priorAssessments).toEqual(ids.map((id) => ({ finding_id: id, ...verdictFor(id) })));
        }
        return;
      }
      expect(resolution.kind).toBe(attempt === 1 ? "evidence-failed" : "prior-unassessed");
      if (resolution.kind === "prior-unassessed") {
        expect(resolution.failure).toMatchObject({ kind: "prior-unassessed", taskId: "T1", agent: ROLE, slotId: `slot:${ROLE}`, omitted });
      }
      if (resolution.kind === "evidence-failed" || resolution.kind === "prior-unassessed") {
        for (const id of omitted) expect(resolution.message).toContain(id);
        for (const id of subset) expect(resolution.message).not.toMatch(new RegExp(`Omitted:[^\\n]*\\b${id}\\b`));
      }
    }), { numRuns: 40 });
  });

  it("the final attempt's failure names the slot and the Findings, and carries them typed for the shell's restart", () => {
    const priors = priorsOf(2);
    const [kept, omitted] = [priors[0]!.id as string, priors[1]!.id as string];
    const resolution = resolveIssuedTaskReviewFindings(issued(priors, 2), v5Payload([kept]));
    if (resolution.kind !== "prior-unassessed") throw new Error(`expected prior-unassessed, got ${resolution.kind}`);
    expect(resolution.message).toContain(`prior-unassessed: Wave reviewer slot slot:${ROLE} (Task T1, ${ROLE})`);
    expect(resolution.message).toContain(omitted);
    expect(resolution.failure).toEqual({ kind: "prior-unassessed", taskId: "T1", agent: ROLE, slotId: `slot:${ROLE}`, omitted: [omitted] });
    // The location is the shell's to render: the core names no runs root.
    expect(resolution.message).not.toContain("--runs-root");
  });

  it("a final attempt refused for another defect that also omits still fails prior-unassessed, naming both", () => {
    const priors = priorsOf(2);
    const [kept, omitted] = [priors[0]!.id as string, priors[1]!.id as string];
    const malformed = v5Payload([kept], [{ severity: "critical", file: "src/a.ts", line: 1, claim: "no basis" }]);
    const resolution = resolveIssuedTaskReviewFindings(issued(priors, 2), malformed);
    expect(resolution.kind).toBe("prior-unassessed");
    if (resolution.kind === "prior-unassessed") {
      expect(resolution.failure.omitted).toEqual([omitted]);
      expect(resolution.message).toContain("/findings/0");
    }
  });
});

describe("v4 history still loads under its own descriptor", () => {
  it("parses a stored v4 descriptor and a v4 packet", () => {
    expect(value(parseWaveReviewerProtocolDescriptor(JSON.parse(JSON.stringify(WAVE_REVIEWER_PROTOCOL_V4))))).toEqual(WAVE_REVIEWER_PROTOCOL_V4);
    const packet = wavePacket(priorsOf(2), WAVE_REVIEWER_PROTOCOL_V4, 1);
    expect(value(parseContextPacket(JSON.parse(JSON.stringify(packet))))).toEqual(packet);
  });

  it("decodes a complete v4 array payload under a v4 authority", () => {
    const priors = priorsOf(2);
    const authority = issued(priors, 1, WAVE_REVIEWER_PROTOCOL_V4);
    const admitted = parseReviewerEvidence(authority, json({ schemaVersion: 4, kind: "wave-review",
      prior_findings: priors.map(({ id }) => ({ finding_id: id, ...verdictFor(id) })), findings: [] }));
    expect(admitted.ok).toBe(true);
  });

  it("property: a v4 payload that omits an issued ID is never admitted either", () => {
    fc.assert(fc.property(fc.integer({ min: 1, max: 5 }).chain((count) => {
      const priors = priorsOf(count);
      return fc.tuple(fc.constant(priors), fc.subarray(priors.map(({ id }) => id), { maxLength: count - 1 }), fc.constantFrom(1 as const, 2 as const));
    }), ([priors, subset, attempt]) => {
      const bytes = json({ schemaVersion: 4, kind: "wave-review",
        prior_findings: subset.map((id) => ({ finding_id: id, ...verdictFor(id) })), findings: [] });
      const resolution = resolveIssuedTaskReviewFindings(issued(priors, attempt, WAVE_REVIEWER_PROTOCOL_V4), bytes);
      expect(resolution.kind).toBe(attempt === 1 ? "evidence-failed" : "prior-unassessed");
    }), { numRuns: 30 });
  });

  it("reads a stored engine-written not_assessed vote, and still refuses a forged one", () => {
    const stored = [{ finding_id: "a-1", verdict: "still_present", reason: "r" },
      { finding_id: "b-1", verdict: "not_assessed", reason: NOT_ASSESSED_REASON }];
    expect(parseStoredPriorAssessments(JSON.parse(JSON.stringify(stored)), "current")).toEqual(stored);
    expect(parseStoredPriorAssessments([{ finding_id: "b-1", verdict: "not_assessed", reason: "skipped" }], "current")).toBeNull();
  });

  it("parses a stored v2 packet built before v5 unchanged", () => {
    const packet = wavePacket(priorsOf(1), REVIEWER_PROTOCOL_V2, 1);
    expect(value(parseContextPacket(JSON.parse(JSON.stringify(packet))))).toEqual(packet);
  });
});

describe("a v5 packet proves its own request schema", () => {
  const stored = (packet: ContextPacket): Record<string, unknown> => JSON.parse(JSON.stringify(packet)) as Record<string, unknown>;

  it.each([
    ["no roster", (raw: Record<string, unknown>) => { delete raw.priorRoster; }],
    ["a roster that is not an array", (raw: Record<string, unknown>) => { raw.priorRoster = { "old-reviewer-1": true }; }],
    ["a repeated roster ID", (raw: Record<string, unknown>) => { raw.priorRoster = ["old-reviewer-1", "old-reviewer-1"]; }],
    ["a roster other than the one its schema is built over", (raw: Record<string, unknown>) => { raw.priorRoster = ["old-reviewer-1"]; }],
  ])("refuses a stored v5 packet with %s", (_label, forge) => {
    const raw = stored(wavePacket(priorsOf(2), WAVE_REVIEWER_PROTOCOL_V5, 1));
    forge(raw);
    expect(parseContextPacket(raw).ok).toBe(false);
  });

  it("refuses a stored v4 packet that carries a roster", () => {
    const raw = stored(wavePacket(priorsOf(2), WAVE_REVIEWER_PROTOCOL_V4, 1));
    raw.priorRoster = priorsOf(2).map(({ id }) => id);
    expect(parseContextPacket(raw)).toMatchObject({ ok: false, error: { field: "priorRoster" } });
  });

  it("refuses issued authority over a roster that holds __proto__, which no JSON object holds as a plain key", () => {
    expect(issuedJoin([priorsOf(1)[0]!, priorWithId("__proto__")], 1)).toMatchObject({ ok: false, error: { path: "/subject" } });
    // The same roster without it is issued.
    expect(issuedJoin([priorsOf(1)[0]!, priorWithId("other-1")], 1).ok).toBe(true);
  });

  it("refuses issued authority over a roster whose smallest keyed payload exceeds the payload byte bound", () => {
    const long = (index: number) => `${"p".repeat(REVIEWER_PAYLOAD_LIMITS.reference - 8)}-${index}`;
    const overBound = Array.from({ length: Math.ceil(REVIEWER_PAYLOAD_LIMITS.bytes / REVIEWER_PAYLOAD_LIMITS.reference) + 1 },
      (_, index) => priorWithId(long(index + 1)));
    expect(issuedJoin(overBound, 1)).toMatchObject({ ok: false, error: { path: "/subject" } });
    // IDs that long are representable while their keyed payload fits.
    expect(issuedJoin(overBound.slice(0, 2), 1).ok).toBe(true);
  });

  it("refuses a packet whose schema section was swapped for another roster's", () => {
    const packet = wavePacket(priorsOf(2), WAVE_REVIEWER_PROTOCOL_V5, 1);
    const otherSchema = value(encodeByteSection("reviewer-payload-schema", WAVE_REVIEWER_PAYLOAD_SCHEMA_V5));
    const forged = { ...packet, fixedContext: packet.fixedContext.map((section) =>
      section.label === "reviewer-payload-schema" ? otherSchema : section) };
    expect(parseContextPacket(JSON.parse(JSON.stringify(forged))).ok).toBe(false);
  });

  it("refuses issued authority whose schema names a roster other than the subject's", () => {
    const priors = priorsOf(2);
    const packet = wavePacket(priors.slice(0, 1), WAVE_REVIEWER_PROTOCOL_V5, 1);
    const subject: ReviewerSubjectBinding = { kind: "wave-review", runId, scope: [...SCOPE], taskId: "T1", packetId: PACKET,
      generation: GENERATION, priorFindingIds: priors.map(({ id }) => id) };
    expect(parseIssuedReviewerProtocol({ request: publish(packet, 1), packet,
      registration: { schemaVersion: 2, runId, program: "wave-gate", reviewerProtocol: WAVE_REVIEWER_PROTOCOL_V5 }, subject }).ok).toBe(false);
  });
});
