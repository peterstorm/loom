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
  REVIEWER_PROTOCOL_V2,
  WAVE_REVIEWER_PAYLOAD_SCHEMA_V5,
  WAVE_REVIEWER_PROTOCOL_V4,
  WAVE_REVIEWER_PROTOCOL_V5,
  parseReviewerProtocolDescriptorFor,
  parseWaveReviewerProtocolDescriptor,
  rosterNamedByWaveSchemaV5,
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
import { attributeFindings } from "../../src/core/findings";
import { parseWaveReviewerPayloadV5, parseWaveReviewerPayloadV5Template } from "../../src/core/reviewer-protocol";
import { parseStoredPriorAssessments } from "../../src/core/prior-assessment-ledger";
import { NOT_ASSESSED_REASON, type Finding } from "../../src/types";
import { value } from "../fixtures/parse-result";

const runId = value(parseOrchestrationRunId("run.wave-reviewer-v5"));
const PACKET = "a".repeat(64);
const HEAD = "c".repeat(64);
const GENERATION = 2;
const ROLE = "code-reviewer";
const SCOPE = ["src/a.ts"] as const;
const RUNS_ROOT = "/project/.claude/reviews/wave-gate-runs";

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
  const section = { runId, wave: 1, authorityDigest: "b".repeat(64), batchEpoch: HEAD, subject: { role: ROLE, taskId: "T1" },
    taskRun: { taskId: "T1", generation: GENERATION, packetId: PACKET, headSha: HEAD },
    task: { id: "T1", description: "review", agent: "code-implementer-agent", reviewGeneration: GENERATION, planContext: null,
      specAnchors: [], specContributions: [], declaredFiles: ["src/a.ts"], modifiedFiles: [], proof: null, testResult: null, priorFindings: priors },
    specCheckScope: null, packetId: PACKET, specFile: null, planFile: null };
  const input = { requestId: value(parseRequestId(`request:${ROLE}:${attempt}`)), role: ROLE, requiredSkill: "none",
    fixedContext: [value(encodeByteSection("wave-review-authority", JSON.stringify(section)))], variableContext: [] };
  return value<ContextPacket>(buildReviewerContextPacket(input, descriptor, priors.map(({ id }) => id)));
}

function issued(priors: readonly Finding[], attempt: 1 | 2, descriptor: ReviewerProtocolDescriptor = WAVE_REVIEWER_PROTOCOL_V5): IssuedWaveReviewerProtocol {
  const packet = wavePacket(priors, descriptor, attempt);
  const subject: ReviewerSubjectBinding = {
    kind: "wave-review", runId, scope: [...SCOPE], taskId: "T1", packetId: PACKET, generation: GENERATION,
    priorFindingIds: priors.map(({ id }) => id),
  };
  const protocol = value(parseIssuedReviewerProtocol({ request: publish(packet, attempt), packet,
    registration: { schemaVersion: 2, runId, program: "wave-gate", reviewerProtocol: descriptor }, subject }));
  if (protocol.subject.kind !== "wave-review") throw new Error("Wave authority expected");
  return protocol as IssuedWaveReviewerProtocol;
}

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

  it("property: the roster a request schema names re-renders to exactly its bytes", () => {
    fc.assert(fc.property(rosterAndSubset, ([ids]) => {
      const bytes = waveReviewerPayloadSchemaV5For(ids);
      const roster = rosterNamedByWaveSchemaV5(bytes);
      expect(roster).not.toBeNull();
      expect(waveReviewerPayloadSchemaV5For(roster!)).toBe(bytes);
      expect(new Set(roster)).toEqual(new Set(ids));
    }));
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
  it("property: for every subset of the issued IDs, the parse admits exactly the complete payloads", () => {
    fc.assert(fc.property(rosterAndSubset, ([ids, subset]) => {
      const parsed = parseWaveReviewerPayloadV5(v5Payload(subset), ids);
      expect(parsed.ok).toBe(subset.length === ids.length);
      if (parsed.ok) expect(new Set(Object.keys(parsed.value.prior_findings))).toEqual(new Set(ids));
    }));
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
      const resolution = resolveIssuedTaskReviewFindings(issued(priors, attempt), v5Payload(subset), RUNS_ROOT);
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

  it("the final attempt's failure names the slot, the Findings and the exact restart that re-issues it", () => {
    const priors = priorsOf(2);
    const [kept, omitted] = [priors[0]!.id as string, priors[1]!.id as string];
    const resolution = resolveIssuedTaskReviewFindings(issued(priors, 2), v5Payload([kept]), RUNS_ROOT);
    if (resolution.kind !== "prior-unassessed") throw new Error(`expected prior-unassessed, got ${resolution.kind}`);
    expect(resolution.message).toContain(`prior-unassessed: Wave reviewer slot slot:${ROLE} (Task T1, ${ROLE})`);
    expect(resolution.message).toContain(omitted);
    expect(resolution.message).toContain(`helper orchestration restart --runs-root '${RUNS_ROOT}' --run '${runId}' --new-run <fresh-run-id>`);
  });

  it("a final attempt refused for another defect that also omits still fails prior-unassessed, naming both", () => {
    const priors = priorsOf(2);
    const [kept, omitted] = [priors[0]!.id as string, priors[1]!.id as string];
    const malformed = v5Payload([kept], [{ severity: "critical", file: "src/a.ts", line: 1, claim: "no basis" }]);
    const resolution = resolveIssuedTaskReviewFindings(issued(priors, 2), malformed, RUNS_ROOT);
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
      const resolution = resolveIssuedTaskReviewFindings(issued(priors, attempt, WAVE_REVIEWER_PROTOCOL_V4), bytes, RUNS_ROOT);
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
