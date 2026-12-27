/**
 * Reviewer Protocol v6 (ADR-0182): a verdict and a finding cite in a typed
 * form, and admission checks every citation against what the request issued.
 *
 * - A verdict without its citations does not parse, and neither does a form
 *   its field does not take.
 * - A citation that does not hold refuses the payload on either attempt,
 *   naming the Finding and the citation, and is never admitted with less weight.
 * - The versions before v6 keep their bytes.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { CITABLE_REQUIREMENTS_SECTION, issuedCitableSource } from "../../src/core/citable-source";
import {
  buildReviewerContextPacket, encodeByteSection, parseContextPacket, type ByteSectionInput, type ContextPacket, type ReviewerContextPacketV2,
} from "../../src/core/context-packets";
import { artifactDigestOfBytes, sha256Hex } from "../../src/core/digest";
import type { Finding } from "../../src/core/findings";
import { frozenSourceFile } from "../../src/core/frozen-source-file";
import { parseArtifactByteLength, parseOrchestrationRunId, parseRequestId } from "../../src/core/orchestration-contract";
import { renderStandaloneFrozenSource, renderSuccessorFrozenSource, STANDALONE_FROZEN_SOURCE_SECTION } from "../../src/core/standalone-frozen-source";
import {
  parseIssuedReviewerProtocol, parseReviewerEvidence, resolveIssuedTaskReviewFindings, subjectPriorFindings, type IssuedWaveReviewerProtocol,
} from "../../src/core/review-output";
import {
  CITATION_FORMS, REVIEWER_IMPACT_RUBRIC_V1, REVIEWER_PAYLOAD_LIMITS, REVIEWER_PROTOCOL_V2, REVIEWER_PROTOCOL_V6, REVIEWER_WIRE_CONTRACT_EXAMPLE_V6,
  WAVE_REVIEWER_PROTOCOL_V4, WAVE_REVIEWER_PROTOCOL_V5, evidenceVersionOf, parseReviewerProtocolDescriptorFor, parseWaveReviewerProtocolDescriptor,
  priorFindingVerdictV6Schema, reviewerDraftV6Schema, reviewerPayloadSchemaV6For, standaloneRequestProtocol, waveRequestProtocol,
} from "../../src/core/reviewer-contract";
import { parseSpec } from "../../src/core/parse-spec";
import { issuedWaveReview, joinWavePacket, priorsOf, wavePacket, wavePacketInput, type IssuedSource } from "../fixtures/issued-wave-review";
import { value } from "../fixtures/parse-result";
import { publishReviewerRequest } from "../fixtures/reviewer-publication";
import { CANONICAL_SPEC } from "../fixtures/spec-index-fixture";

const json = (raw: unknown) => new TextEncoder().encode(JSON.stringify(raw));
const parsedSpec = parseSpec(CANONICAL_SPEC);
if (!parsedSpec.ok) throw new Error("the canonical specification must parse");

const SOURCE: IssuedSource = {
  files: { "docs/rules.md": "# Rules\n\n## Immutability\n", "src/a.ts": "one\ntwo\nthree\n", "src/gone.ts": null },
  requirements: parsedSpec.value,
};
const LINE = { kind: "line", file: "src/a.ts", line: 2 } as const;
const fixed = (...fixedAt: readonly unknown[]) => ({ verdict: "resolved_by_remediation", reason: "Fixed.", fixedAt });
const present = (...counterEvidence: readonly unknown[]) => ({ verdict: "still_present", reason: "Still there.", counterEvidence });

const [CRITICAL] = REVIEWER_WIRE_CONTRACT_EXAMPLE_V6.findings;
/** A critical in the scope whose two references are the given citations. */
const critical = (evidence: unknown, contract: unknown = { kind: "unanchored", source: "Task" }) => ({
  ...CRITICAL, file: "src/a.ts", line: 1,
  basis: { ...CRITICAL!.basis, evidence: { ...CRITICAL!.basis!.evidence, reference: evidence },
    violatedContract: { ...CRITICAL!.basis!.violatedContract, reference: contract } },
});

const answer = (verdicts: Readonly<Record<string, unknown>>, findings: readonly unknown[] = []) =>
  json({ schemaVersion: 6, kind: "wave-review", prior_findings: verdicts, findings });
const resolve = (priors: readonly Finding[], attempt: 1 | 2, bytes: Uint8Array, source: IssuedSource = SOURCE) =>
  resolveIssuedTaskReviewFindings(issuedWaveReview(priors, attempt, REVIEWER_PROTOCOL_V6, source), bytes);

describe("the v6 contract", () => {
  it("leaves the schema and rubric bytes of every older version as they were", () => {
    expect([REVIEWER_PROTOCOL_V2, WAVE_REVIEWER_PROTOCOL_V4, WAVE_REVIEWER_PROTOCOL_V5].map(({ version, schemaDigest }) => [version, schemaDigest])).toEqual([
      [2, "3ac3395301c1d38f41cd93accb19b942e832d7ebced990976335208259f40c37"],
      [4, "a9ecdca8d113ddfb06306cb24a23a6394a36edc6556e7c9dd3f4a67133ae2f67"],
      [5, "69417355ec8a24907bb3ed4e89b9b1613c1a97997b0b6f89c0151c07efd148d8"],
    ]);
    expect(sha256Hex(REVIEWER_IMPACT_RUBRIC_V1)).toBe("4f36c09cc1e7c27e2d8ff36c86ad22c7723c1a4715bd9c198bbed40e2c2f3a6b");
  });

  it("is one frozen descriptor both review programs admit, and the only one stored as cited", () => {
    // A changed digest is a changed protocol: a running review would refuse its own packets. Version it instead.
    expect(REVIEWER_PROTOCOL_V6).toEqual({ protocol: "loom-reviewer", version: 6, rubricVersion: 1,
      schemaDigest: "10f8937b30ec10a7d1a3a37d53068a63e30e4aa334a678f23328029592aebe64",
      rubricDigest: "4f36c09cc1e7c27e2d8ff36c86ad22c7723c1a4715bd9c198bbed40e2c2f3a6b" });
    const stored: unknown = JSON.parse(JSON.stringify(REVIEWER_PROTOCOL_V6));
    expect(value(parseWaveReviewerProtocolDescriptor(stored))).toEqual(REVIEWER_PROTOCOL_V6);
    expect(value(parseReviewerProtocolDescriptorFor("standalone-review", stored))).toEqual(REVIEWER_PROTOCOL_V6);
    expect([REVIEWER_PROTOCOL_V2, WAVE_REVIEWER_PROTOCOL_V4, WAVE_REVIEWER_PROTOCOL_V5, REVIEWER_PROTOCOL_V6].map(evidenceVersionOf)).toEqual([2, 2, 2, 6]);
  });

  it("issues no request under a descriptor version it does not have", () => {
    expect(() => waveRequestProtocol({ ...REVIEWER_PROTOCOL_V6, version: 7 } as never, [])).toThrow(/unreachable reviewer descriptor version/);
  });

  it.each<[string, unknown]>([
    ["a fix that cites nothing", { verdict: "resolved_by_remediation", reason: "Fixed." }],
    ["a fix with an empty list", fixed()],
    ["a dissent that cites nothing", { verdict: "still_present", reason: "src/a.ts:2 still shows it." }],
    ["a dissent with an empty list", present()],
    ["a fix that cites under the dissent's field", { verdict: "resolved_by_remediation", reason: "Fixed.", counterEvidence: [LINE] }],
    ["a dissent that also names a fix", { ...present(LINE), fixedAt: [LINE] }],
    ["a dissent shown by removed code", present({ kind: "removed-code", file: "src/a.ts", text: "four" })],
    ["a fix shown by a requirement", fixed({ kind: "requirement", id: "FR-001" })],
    ["an unanchored fix", fixed({ kind: "unanchored", source: "trust me" })],
    ["line zero", fixed({ kind: "line", file: "src/a.ts", line: 0 })],
    ["a line that is not whole", fixed({ kind: "line", file: "src/a.ts", line: 1.5 })],
    ["a line without a number", fixed({ kind: "line", file: "src/a.ts" })],
    ["an absolute path", fixed({ kind: "line", file: "/src/a.ts", line: 1 })],
    ["a path that climbs", fixed({ kind: "line", file: "src/../src/a.ts", line: 1 })],
    ["a path as free text", fixed("src/a.ts:2")],
    ["more citations than the bound", fixed(...Array.from({ length: REVIEWER_PAYLOAD_LIMITS.traceEntries + 1 }, () => LINE))],
    ["the engine's own not_assessed", { verdict: "not_assessed", reason: "skipped", fixedAt: [LINE] }],
  ])("does not parse %s", (_name, verdict) => {
    expect(priorFindingVerdictV6Schema.safeParse(verdict).success).toBe(false);
  });

  it("states in the issued schema, not only in its prose, that a verdict cites at least once and at most the bound", () => {
    const issued = JSON.parse(reviewerPayloadSchemaV6For({ kind: "wave-review", priorRoster: ["p-1"] })) as { $defs: Record<string, unknown> };
    const lists = Object.values(issued.$defs).filter((definition) => JSON.stringify(definition).startsWith('{"type":"array","prefixItems"'));
    // The two verdict fields, and no other list the v6 schema shares across uses.
    expect(lists).toHaveLength(2);
    for (const list of lists) expect(list).toMatchObject({ minItems: 1, maxItems: REVIEWER_PAYLOAD_LIMITS.traceEntries });
  });

  it("parses each verdict with every form its field takes, and each reference likewise", () => {
    expect(CITATION_FORMS.fixedAt.map(({ kind }) => kind)).toEqual(["line", "absent-file", "removed-code", "outside-scope"]);
    expect(CITATION_FORMS.counterEvidence.map(({ kind }) => kind)).toEqual(["line", "absent-file", "outside-scope"]);
    expect(CITATION_FORMS["evidence.reference"].map(({ kind }) => kind)).toEqual(["line", "absent-file", "outside-scope"]);
    expect(CITATION_FORMS["violatedContract.reference"].map(({ kind }) => kind))
      .toEqual(["line", "document", "requirement", "outside-scope", "unanchored"]);
    expect(priorFindingVerdictV6Schema.safeParse(fixed(...CITATION_FORMS.fixedAt)).success).toBe(true);
    expect(priorFindingVerdictV6Schema.safeParse(present(...CITATION_FORMS.counterEvidence)).success).toBe(true);
    for (const form of CITATION_FORMS["violatedContract.reference"]) expect(reviewerDraftV6Schema.safeParse(critical(LINE, form)).success, form.kind).toBe(true);
    for (const reference of ["src/a.ts:2", { kind: "requirement", id: "FR-001" }]) expect(reviewerDraftV6Schema.safeParse(critical(reference)).success).toBe(false);
    for (const reference of ["Task contract", { kind: "requirement", id: "FR-1" }]) expect(reviewerDraftV6Schema.safeParse(critical(LINE, reference)).success).toBe(false);
  });
});

describe("a v6 packet", () => {
  it("issues the Wave arm over its own roster, and never the standalone arm to a Wave", () => {
    const priors = priorsOf(2);
    const packet = wavePacket(priors, REVIEWER_PROTOCOL_V6, 1);
    const schema = packet.fixedContext.find(({ label }) => label === "reviewer-payload-schema")!;
    expect(new TextDecoder().decode(Uint8Array.from(schema.bytes)))
      .toBe(reviewerPayloadSchemaV6For({ kind: "wave-review", priorRoster: priors.map(({ id }) => id) }));
    const rosterless = value(buildReviewerContextPacket(wavePacketInput([], 1), standaloneRequestProtocol(REVIEWER_PROTOCOL_V6)));
    expect(joinWavePacket(rosterless, [], 1, REVIEWER_PROTOCOL_V6)).toMatchObject({ ok: false, error: { path: "/subject" } });
    expect(joinWavePacket(wavePacket([], REVIEWER_PROTOCOL_V6, 1), [], 1, REVIEWER_PROTOCOL_V6).ok).toBe(true);
  });

  const stored = (packet: ContextPacket) => JSON.parse(JSON.stringify(packet)) as Record<string, unknown>;
  const roster = priorsOf(2).map(({ id }) => id);

  it("names its review and round-trips, whether that review is a Wave's or standalone", () => {
    const wave = wavePacket(priorsOf(2), REVIEWER_PROTOCOL_V6, 1);
    const standalone = value(buildReviewerContextPacket(wavePacketInput([], 1), standaloneRequestProtocol(REVIEWER_PROTOCOL_V6)));
    expect(wave).toMatchObject({ review: { kind: "wave-review", priorRoster: roster } });
    expect(standalone).toMatchObject({ review: { kind: "standalone-review" } });
    for (const packet of [wave, standalone]) {
      expect(packet).not.toHaveProperty("priorRoster");
      expect(value(parseContextPacket(stored(packet)))).toEqual(packet);
    }
  });

  it.each<[string, unknown]>([
    ["no review", undefined],
    ["a review that is text", "wave-review"],
    ["a review of another kind", { kind: "plan-review", priorRoster: roster }],
    ["a Wave review without its roster", { kind: "wave-review" }],
    ["a Wave review with a repeated ID", { kind: "wave-review", priorRoster: [roster[0], roster[0]] }],
    ["a standalone review with a roster", { kind: "standalone-review", priorRoster: roster }],
    ["a review with a field it does not have", { kind: "wave-review", priorRoster: roster, note: "x" }],
  ])("is refused with %s", (_name, review) => {
    const raw = stored(wavePacket(priorsOf(2), REVIEWER_PROTOCOL_V6, 1));
    if (review === undefined) delete raw.review; else raw.review = review;
    expect(parseContextPacket(raw)).toMatchObject({ ok: false, error: { field: "review" } });
  });

  it("is refused when its review is not the one its schema section was built for", () => {
    const raw = stored(wavePacket(priorsOf(2), REVIEWER_PROTOCOL_V6, 1));
    for (const review of [{ kind: "standalone-review" }, { kind: "wave-review", priorRoster: roster.slice(0, 1) }]) {
      expect(parseContextPacket({ ...raw, review }).ok, review.kind).toBe(false);
    }
  });

  it("alone names its review and never carries the v5 roster field", () => {
    for (const descriptor of [REVIEWER_PROTOCOL_V2, WAVE_REVIEWER_PROTOCOL_V4, WAVE_REVIEWER_PROTOCOL_V5]) {
      const raw = { ...stored(wavePacket(priorsOf(2), descriptor, 1)), review: { kind: "wave-review", priorRoster: roster } };
      expect(parseContextPacket(raw), String(descriptor.version)).toMatchObject({ ok: false, error: { field: "review" } });
    }
    const both = { ...stored(wavePacket(priorsOf(2), REVIEWER_PROTOCOL_V6, 1)), priorRoster: roster };
    expect(parseContextPacket(both)).toMatchObject({ ok: false, error: { field: "priorRoster" } });
  });
});

describe("admission of a v6 payload", () => {
  const priors = priorsOf(2, "lib/moved.ts");
  const [first, second] = [priors[0]!.id as string, priors[1]!.id as string];

  it.each([1, 2] as const)("admits, on attempt %i, citations that hold, and keeps each on its verdict in issued order", (attempt) => {
    const fix = fixed(LINE, { kind: "absent-file", file: "src/gone.ts" }, { kind: "removed-code", file: "src/a.ts", text: "four" });
    const dissent = present({ kind: "outside-scope", file: "lib/moved.ts", line: 9 });
    const found = [critical(LINE, { kind: "requirement", id: "AS-002" }), critical({ kind: "outside-scope", file: "lib/caller.ts", line: 1 },
      { kind: "document", file: "docs/rules.md", section: "Immutability" })];
    const resolution = resolve(priors, attempt, answer({ [second]: dissent, [first]: fix }, found));
    if (resolution.kind !== "bound-findings") throw new Error(JSON.stringify(resolution));
    expect(resolution.bound.priorAssessments).toEqual([{ finding_id: first, ...fix }, { finding_id: second, ...dissent }]);
    expect(resolution.findings).toMatchObject({ protocolVersion: 6, drafts: found.map((draft) => ({ ...draft, protocolVersion: 6 })) });
  });

  it.each([1, 2] as const)("refuses, on attempt %i, a verdict whose citation does not hold, naming the Finding and the citation", (attempt) => {
    const resolution = resolve(priors, attempt, answer({ [first]: fixed(LINE), [second]: present({ kind: "line", file: "src/a.ts", line: 4 }) }));
    expect(resolution).toMatchObject({ kind: "evidence-failed", message: expect.stringContaining(
      "1 citation(s) do not hold against what this review was issued. Correct each one; never invent a place. " +
      `prior Finding ${second} counterEvidence[0] cites src/a.ts:4: src/a.ts has 3 line(s) in the frozen snapshot, so it has no line 4`) });
    if (resolution.kind === "evidence-failed") expect(resolution.message).not.toContain(`prior Finding ${first}`);
  });

  it("refuses a verdict outside the scope in any file but the prior Finding's own", () => {
    const elsewhere = resolve(priors, 1, answer({ [first]: fixed({ kind: "outside-scope", file: "lib/other.ts", line: 1 }), [second]: fixed(LINE) }));
    expect(elsewhere).toMatchObject({ kind: "evidence-failed", message: expect.stringContaining(
      `prior Finding ${first} fixedAt[0] cites lib/other.ts:1 outside the scope: lib/other.ts is neither in the frozen review scope nor the file this prior Finding names (lib/moved.ts)`) });
  });

  it("refuses a finding's references that do not hold, against the issued files and the issued IDs", () => {
    const both = resolve([], 1, answer({}, [critical({ kind: "absent-file", file: "src/a.ts" }, { kind: "requirement", id: "FR-009" })]));
    expect(both).toMatchObject({ kind: "evidence-failed", message: expect.stringContaining(
      "findings[0] evidence.reference cites absent file src/a.ts: src/a.ts exists in the frozen snapshot; " +
      "findings[0] violatedContract.reference cites requirement FR-009: FR-009 is not an ID of the specification this review was issued") });
    const unlisted = { files: SOURCE.files };
    expect(resolve([], 1, answer({}, [critical(LINE, { kind: "requirement", id: "FR-009" })]), unlisted).kind).toBe("bound-findings");
  });

  it("names a finding placed outside the scope beside a citation that does not hold, so one retry can correct both", () => {
    const misplaced = { ...critical({ kind: "line", file: "src/a.ts", line: 9 }), file: "lib/b.ts" };
    const resolution = resolve([], 1, answer({}, [misplaced]));
    expect(resolution).toMatchObject({ kind: "evidence-failed", message: expect.stringMatching(
      /findings\[0\]\.file is outside the frozen review scope: lib\/b\.ts; 1 citation\(s\) do not hold .*cites src\/a\.ts:9/) });
  });

  it("ends the final attempt that omits a prior beside a wrong citation as prior-unassessed, naming both", () => {
    const wrong = answer({ [first]: fixed({ kind: "line", file: "src/invented.ts", line: 1 }) });
    const resolution = resolve(priors, 2, wrong);
    expect(resolution).toMatchObject({ kind: "prior-unassessed", failure: { omitted: [second] },
      message: expect.stringContaining(`prior Finding ${first} fixedAt[0] cites src/invented.ts:1: src/invented.ts is outside the frozen review scope`) });
  });

  it("names an omitted prior and a wrong citation in one attempt-1 refusal, so the retry can correct both", () => {
    const wrong = answer({ [first]: fixed({ kind: "line", file: "src/invented.ts", line: 1 }) });
    const resolution = resolve(priors, 1, wrong);
    expect(resolution).toMatchObject({ kind: "evidence-failed" });
    if (resolution.kind !== "evidence-failed") return;
    expect(resolution.message).toContain(`prior Finding ${first} fixedAt[0] cites src/invented.ts:1`);
    expect(resolution.message).toContain(second);
  });

  it("answers that its authority is unavailable, never that it holds, when the packet carries no frozen source to check against", () => {
    const { fixedContext: [authority], ...input } = wavePacketInput(priors, 1, SOURCE);
    const packet = value(buildReviewerContextPacket({ ...input, fixedContext: [authority!] }, waveRequestProtocol(REVIEWER_PROTOCOL_V6, [first, second])));
    const issued = value(joinWavePacket(packet, priors, 1, REVIEWER_PROTOCOL_V6, SOURCE));
    expect(parseReviewerEvidence(issued, answer({ [first]: fixed(LINE), [second]: present(LINE) }))).toMatchObject({ ok: false, error: {
      code: "authority-unavailable", path: "/packet",
      message: "the reviewer packet carries no readable frozen source to check citations against: it carries none" } });
  });

  it("refuses a payload its schema refuses as that defect, and one that only leaves a prior out as that omission", () => {
    const issued = issuedWaveReview(priors, 1, REVIEWER_PROTOCOL_V6, SOURCE);
    expect(parseReviewerEvidence(issued, answer({ [first]: fixed(LINE), [second]: fixed() }))).toMatchObject({ ok: false, error: {
      code: "invalid-payload", path: `/prior_findings/${second}/fixedAt/0`, message: expect.stringContaining("the issued Wave v6 schema") } });
    expect(parseReviewerEvidence(issued, answer({ [first]: fixed(LINE) }))).toMatchObject({ ok: false, error: {
      code: "omitted-prior-findings", path: "/prior_findings", omitted: [second] } });
  });

  it("resolves no Task's findings from a standalone review's authority", () => {
    const packet = value(buildReviewerContextPacket({ requestId: value(parseRequestId("request:standalone")), role: "code-reviewer", requiredSkill: "none", variableContext: [],
      fixedContext: [value(encodeByteSection("standalone-review-authority", JSON.stringify({ runId: "run.standalone", scope: ["src/a.ts"], role: "code-reviewer", attempt: 1 }))),
        value(encodeByteSection(STANDALONE_FROZEN_SOURCE_SECTION, renderStandaloneFrozenSource("a".repeat(40), [frozenSourceFile("src/a.ts", Buffer.from("one\n"))])))],
    }, standaloneRequestProtocol(REVIEWER_PROTOCOL_V6)));
    const runId = value(parseOrchestrationRunId("run.standalone"));
    const authority = value(parseIssuedReviewerProtocol({ packet, request: publishReviewerRequest(packet, { runId, program: "standalone-review", attempt: 1 }),
      registration: { schemaVersion: 2, runId, program: "standalone-review", reviewerProtocol: REVIEWER_PROTOCOL_V6 },
      subject: { kind: "standalone-review", runId, scope: ["src/a.ts"] } }));
    const report = json({ schemaVersion: 6, kind: "standalone-review", findings: [] });
    expect(parseReviewerEvidence(authority, report).ok).toBe(true);
    expect(resolveIssuedTaskReviewFindings(authority as unknown as IssuedWaveReviewerProtocol, report))
      .toEqual({ kind: "evidence-failed", agent: "code-reviewer", message: "Task evidence requires issued Wave authority" });
  });

  it("refuses the same verdict in the v5 spelling", () => {
    expect(resolve(priors, 1, json({ schemaVersion: 5, kind: "wave-review", findings: [],
      prior_findings: { [first]: { verdict: "still_present", reason: "src/a.ts:2" }, [second]: { verdict: "still_present", reason: "src/a.ts:2" } } })).kind).toBe("evidence-failed");
  });

  it("property: no payload is ever admitted with a citation outside the issued scope or past its file's end", () => {
    const lines: Readonly<Record<string, number>> = { "docs/rules.md": 3, "src/a.ts": 3 };
    const good = fc.record({ kind: fc.constant("line" as const), line: fc.integer({ min: 1, max: 3 }), file: fc.constantFrom("docs/rules.md", "src/a.ts") });
    const any = fc.record({ kind: fc.constant("line" as const), line: fc.integer({ min: 1, max: 6 }),
      file: fc.constantFrom("docs/rules.md", "src/a.ts", "src/gone.ts", "src/new.ts", "lib/moved.ts", "src/a.tsx") });
    // Three places hold and the fourth is arbitrary, so each position is often the only one that does not.
    const places = fc.tuple(good, good, good, good, any, fc.nat({ max: 3 }))
      .map(([a, b, c, d, odd, at]) => [a, b, c, d].map((place, index) => index === at ? odd : place));
    fc.assert(fc.property(places, fc.constantFrom(1 as const, 2 as const), ([fix, dissent, evidence, contract], attempt) => {
      const holds = [fix, dissent, evidence, contract].every((place) => place !== undefined && place.line <= (lines[place.file] ?? 0));
      const resolution = resolve(priors, attempt, answer({ [first]: fixed(fix), [second]: present(dissent) }, [critical(evidence, contract)]));
      expect(resolution.kind).toBe(holds ? "bound-findings" : "evidence-failed");
    }), { numRuns: 120 });
  });

  it("keeps the count and the first defects of a refusal too long to print, beside the scope defects", () => {
    const wrong = Array.from({ length: REVIEWER_PAYLOAD_LIMITS.traceEntries }, (_, index) => ({ kind: "line", file: `src/${"n".repeat(200)}${index}.ts`, line: 1 }));
    const misplaced = { ...critical({ kind: "line", file: "src/a.ts", line: 9 }), file: "lib/b.ts" };
    const resolution = resolve(priors, 1, answer({ [first]: fixed(...wrong), [second]: present(...wrong) }, [misplaced]));
    if (resolution.kind !== "evidence-failed") throw new Error(JSON.stringify(resolution));
    const count = 2 * wrong.length + 1;
    expect(resolution.message).toContain("findings[0].file is outside the frozen review scope: lib/b.ts");
    expect(resolution.message).toContain(`${count} citation(s) do not hold`);
    const named = resolution.message.match(/ cites /g)?.length ?? 0;
    expect(named).toBeGreaterThan(0);
    expect(resolution.message).toContain(`${count - named} more`);
  });
});

describe("the citable source of a packet", () => {
  const frozenIn = (sections: readonly ByteSectionInput[]): ReviewerContextPacketV2 => {
    const input = wavePacketInput([], 1);
    const packet = value(buildReviewerContextPacket({ ...input, fixedContext: [input.fixedContext[0]!, ...sections] }, standaloneRequestProtocol(REVIEWER_PROTOCOL_V6)));
    if (packet.schemaVersion !== 2) throw new Error("expected a schema-2 reviewer packet");
    return packet;
  };
  const section = (label: string, raw: unknown) => value(encodeByteSection(label, JSON.stringify(raw)));
  const NO_SOURCE = "the reviewer packet carries no readable frozen source to check citations against: ";
  const NO_IDS = "the reviewer packet carries no readable requirement IDs to check citations against: ";
  const FILES = [frozenSourceFile("a.ts", Buffer.from("x")), frozenSourceFile("b.png", Uint8Array.from([0xff, 0x0a])), frozenSourceFile("c.ts", null)];
  const scope = FILES.map(({ path }) => path);
  const standalone = { kind: "standalone-review", scope } as const;
  const frozen = value(encodeByteSection(STANDALONE_FROZEN_SOURCE_SECTION, renderStandaloneFrozenSource("a".repeat(40), FILES)));

  it("reads a standalone review's files, its scope and any issued IDs, and names no prior Finding", () => {
    const source = value(issuedCitableSource(frozenIn([frozen, section(CITABLE_REQUIREMENTS_SECTION, { schemaVersion: 1, ids: ["FR-001"] })]), standalone));
    expect([...source.files]).toEqual(FILES.map((file) => [file.path, file]));
    expect(source.requirements).toEqual({ kind: "issued", ids: new Set(["FR-001"]) });
    expect(source.scope).toEqual(scope);
    expect(source.priorFiles.size).toBe(0);
  });

  it("reads a Wave review's files, and each issued prior Finding's file, null when it names none", () => {
    const priors = [...priorsOf(1, "lib/moved.ts"), { ...priorsOf(2)[1]!, file: null }];
    const packet = wavePacket(priors, REVIEWER_PROTOCOL_V6, 1, SOURCE);
    if (packet.schemaVersion !== 2) throw new Error("expected a schema-2 reviewer packet");
    const source = value(issuedCitableSource(packet, { kind: "wave-review", scope: Object.keys(SOURCE.files), priorFindings: subjectPriorFindings(priors) }));
    expect([...source.files.values()]).toEqual(Object.entries(SOURCE.files).map(([path, content]) =>
      frozenSourceFile(path, content === null ? null : Buffer.from(content))));
    expect([...source.priorFiles]).toEqual([[priors[0]!.id, "lib/moved.ts"], [priors[1]!.id, null]]);
  });

  const IDS = JSON.stringify({ schemaVersion: 1, ids: ["FR-001"] });
  /** A section of exactly these bytes, which may be no text at all. */
  const sectionOf = (label: string, bytes: Uint8Array): ByteSectionInput =>
    ({ label, bytes, digest: artifactDigestOfBytes(bytes), byteLength: value(parseArtifactByteLength(bytes.byteLength)) });

  it.each<[string, readonly ByteSectionInput[], string]>([
    ["no frozen source", [], `${NO_SOURCE}it carries none`],
    ["the other review's frozen source", [section("wave-frozen-source", {})], `${NO_SOURCE}it carries none`],
    ["a frozen source without files", [section(STANDALONE_FROZEN_SOURCE_SECTION, { schemaVersion: 1, headRevision: "a" })],
      `${NO_SOURCE}standalone-frozen-source has an invalid schema`],
    ["one file it cannot read", [section(STANDALONE_FROZEN_SOURCE_SECTION, { schemaVersion: 1, headRevision: "a", files: [FILES[0], { path: "b.ts", kind: "text" }] })],
      `${NO_SOURCE}standalone-frozen-source file 1 is malformed`],
    ["bytes that are not the ones its digest names", [section(STANDALONE_FROZEN_SOURCE_SECTION, { schemaVersion: 1, headRevision: "a", files: [{ ...FILES[0], content: "y" }] })],
      `${NO_SOURCE}standalone-frozen-source file 0 content differs from its digest or length`],
    ["requirement IDs that are not text", [frozen, section(CITABLE_REQUIREMENTS_SECTION, { schemaVersion: 1, ids: ["FR-001", 7] })],
      `${NO_IDS}citable-requirements is not a version 1 list of IDs`],
    ["requirements of another version", [frozen, section(CITABLE_REQUIREMENTS_SECTION, { schemaVersion: 2, ids: [] })],
      `${NO_IDS}citable-requirements is not a version 1 list of IDs`],
    ["a successor review's frozen source", [value(encodeByteSection(STANDALONE_FROZEN_SOURCE_SECTION, renderSuccessorFrozenSource("a".repeat(40), [])))],
      `${NO_SOURCE}standalone-frozen-source has schema version 2, not 1`],
    ["a frozen source that is not JSON", [value(encodeByteSection(STANDALONE_FROZEN_SOURCE_SECTION, "not JSON"))],
      `${NO_SOURCE}standalone-frozen-source is not UTF-8 JSON (SyntaxError)`],
    ["requirements that are not JSON", [frozen, value(encodeByteSection(CITABLE_REQUIREMENTS_SECTION, "not JSON"))],
      `${NO_IDS}citable-requirements is not UTF-8 JSON (SyntaxError)`],
    ["requirements behind a byte order mark, which is no part of JSON", [frozen, value(encodeByteSection(CITABLE_REQUIREMENTS_SECTION, `\ufeff${IDS}`))],
      `${NO_IDS}citable-requirements is not UTF-8 JSON (SyntaxError)`],
    ["requirements with a byte that is not UTF-8", [frozen, sectionOf(CITABLE_REQUIREMENTS_SECTION, Buffer.from(IDS.replace("FR-001", "FR-\u00ff"), "latin1"))],
      `${NO_IDS}citable-requirements is not UTF-8 JSON (TypeError)`],
  ])("is refused for %s, never read as less than was issued", (_name, sections, error) => {
    expect(issuedCitableSource(frozenIn(sections), standalone)).toEqual({ ok: false, error });
  });
});
