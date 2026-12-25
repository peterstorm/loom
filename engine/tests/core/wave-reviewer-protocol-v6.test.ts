/**
 * Reviewer Protocol v6 (ADR-0180): a verdict and a finding cite in a typed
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
import { issuedCitableSource } from "../../src/core/citable-source";
import { buildReviewerContextPacket, encodeByteSection, type ByteSection, type ReviewerContextPacketV2 } from "../../src/core/context-packets";
import { sha256Hex } from "../../src/core/digest";
import type { Finding } from "../../src/core/findings";
import { resolveIssuedTaskReviewFindings } from "../../src/core/review-output";
import {
  CITATION_FORMS, REVIEWER_IMPACT_RUBRIC_V1, REVIEWER_PAYLOAD_LIMITS, REVIEWER_PROTOCOL_V2, REVIEWER_PROTOCOL_V6, REVIEWER_WIRE_CONTRACT_EXAMPLE_V6,
  WAVE_REVIEWER_PROTOCOL_V4, WAVE_REVIEWER_PROTOCOL_V5, evidenceVersionOf, parseReviewerProtocolDescriptorFor, parseWaveReviewerProtocolDescriptor,
  priorFindingVerdictV6Schema, reviewerDraftV6Schema, reviewerPayloadSchemaV6For, standaloneRequestProtocol,
} from "../../src/core/reviewer-contract";
import { parseSpec } from "../../src/core/parse-spec";
import { issuedWaveReview, joinWavePacket, priorsOf, wavePacket, wavePacketInput, type IssuedSource } from "../fixtures/issued-wave-review";
import { value } from "../fixtures/parse-result";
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
      schemaDigest: "67e9b698cf9dbf37c4c3364d6cd349efdc7ecb24ed50b41181f2eb1730006019",
      rubricDigest: "4f36c09cc1e7c27e2d8ff36c86ad22c7723c1a4715bd9c198bbed40e2c2f3a6b" });
    const stored: unknown = JSON.parse(JSON.stringify(REVIEWER_PROTOCOL_V6));
    expect(value(parseWaveReviewerProtocolDescriptor(stored))).toEqual(REVIEWER_PROTOCOL_V6);
    expect(value(parseReviewerProtocolDescriptorFor("standalone-review", stored))).toEqual(REVIEWER_PROTOCOL_V6);
    expect([REVIEWER_PROTOCOL_V2, WAVE_REVIEWER_PROTOCOL_V4, WAVE_REVIEWER_PROTOCOL_V5, REVIEWER_PROTOCOL_V6].map(evidenceVersionOf)).toEqual([2, 2, 2, 6]);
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

  it("refuses the same verdict in the v5 spelling", () => {
    expect(resolve(priors, 1, json({ schemaVersion: 5, kind: "wave-review", findings: [],
      prior_findings: { [first]: { verdict: "still_present", reason: "src/a.ts:2" }, [second]: { verdict: "still_present", reason: "src/a.ts:2" } } })).kind).toBe("evidence-failed");
  });

  it("property: no payload is ever admitted with a citation outside the issued scope or past its file's end", () => {
    const lines: Readonly<Record<string, number>> = { "docs/rules.md": 3, "src/a.ts": 3 };
    const place = fc.record({ kind: fc.constant("line" as const), line: fc.integer({ min: 1, max: 6 }),
      file: fc.constantFrom("docs/rules.md", "src/a.ts", "src/gone.ts", "src/new.ts", "lib/moved.ts", "src/a.tsx") });
    fc.assert(fc.property(place, place, place, place, fc.constantFrom(1 as const, 2 as const), (fix, dissent, evidence, contract, attempt) => {
      const holds = [fix, dissent, evidence, contract].every(({ file, line }) => line <= (lines[file] ?? 0));
      const resolution = resolve(priors, attempt, answer({ [first]: fixed(fix), [second]: present(dissent) }, [critical(evidence, contract)]));
      expect(resolution.kind).toBe(holds ? "bound-findings" : "evidence-failed");
    }), { numRuns: 80 });
  });
});

describe("the citable source of a packet", () => {
  const frozenIn = (sections: readonly ByteSection[]): ReviewerContextPacketV2 => {
    const input = wavePacketInput([], 1);
    const packet = value(buildReviewerContextPacket({ ...input, fixedContext: [input.fixedContext[0]!, ...sections] }, standaloneRequestProtocol(REVIEWER_PROTOCOL_V6)));
    if (packet.schemaVersion !== 2) throw new Error("expected a schema-2 reviewer packet");
    return packet;
  };
  const section = (label: string, raw: unknown) => value(encodeByteSection(label, JSON.stringify(raw)));
  const NO_SOURCE = "the reviewer packet carries no readable frozen source to check citations against";

  it("reads every file form and the issued IDs", () => {
    const source = value(issuedCitableSource(frozenIn([
      section("standalone-frozen-source", { files: [{ path: "a.ts", kind: "text", content: "x" }, { path: "b.png", kind: "binary", contentBase64: "/wo=" }, { path: "c.ts", kind: "absent" }] }),
      section("citable-requirements", { schemaVersion: 1, ids: ["FR-001"] }),
    ]), ["a.ts", "b.png", "c.ts"]));
    expect([...source.files]).toEqual([
      ["a.ts", { kind: "text", content: "x" }], ["b.png", { kind: "binary", bytes: Uint8Array.from([0xff, 0x0a]) }], ["c.ts", { kind: "absent" }]]);
    expect(source.requirements).toEqual({ kind: "issued", ids: new Set(["FR-001"]) });
    expect(source.scope).toEqual(["a.ts", "b.png", "c.ts"]);
  });

  it.each<[string, readonly ByteSection[], string]>([
    ["no frozen source", [], NO_SOURCE],
    ["a frozen source without files", [section("wave-frozen-source", { schemaVersion: 1 })], NO_SOURCE],
    ["one file it cannot read", [section("wave-frozen-source", { files: [{ path: "a.ts", kind: "text", content: "x" }, { path: "b.ts", kind: "text" }] })], NO_SOURCE],
    ["requirement IDs that are not text", [section("wave-frozen-source", { files: [] }), section("citable-requirements", { schemaVersion: 1, ids: ["FR-001", 7] })],
      "the reviewer packet's citable-requirements section cannot be read"],
    ["requirements of another version", [section("wave-frozen-source", { files: [] }), section("citable-requirements", { schemaVersion: 2, ids: [] })],
      "the reviewer packet's citable-requirements section cannot be read"],
    ["a section that is not JSON", [value(encodeByteSection("wave-frozen-source", "not JSON"))],
      "the reviewer packet's citable sections cannot be read (SyntaxError)"],
  ])("is refused for %s, never read as less than was issued", (_name, sections, error) => {
    expect(issuedCitableSource(frozenIn(sections), ["a.ts"])).toEqual({ ok: false, error });
  });
});
