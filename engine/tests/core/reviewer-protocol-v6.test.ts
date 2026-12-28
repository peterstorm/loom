/**
 * The Reviewer Protocol v6 contract (ADR-0182), the same for a Wave and a
 * standalone review: its frozen descriptor beside the older versions' bytes,
 * and the citation forms each field takes. How a v6 packet is issued and a
 * payload admitted is wave-reviewer-protocol-v6.test.ts.
 */
import { describe, expect, it } from "vitest";
import { sha256Hex } from "../../src/core/digest";
import {
  CITATION_FORMS, REVIEWER_IMPACT_RUBRIC_V1, REVIEWER_PAYLOAD_LIMITS, REVIEWER_PROTOCOL_V2, REVIEWER_PROTOCOL_V6,
  WAVE_REVIEWER_PROTOCOL_V4, WAVE_REVIEWER_PROTOCOL_V5, evidenceVersionOf, parseReviewerProtocolDescriptorFor, parseWaveReviewerProtocolDescriptor,
  priorFindingVerdictV6Schema, reviewerDraftV6Schema, reviewerPayloadSchemaV6For, waveRequestProtocol,
} from "../../src/core/reviewer-contract";
import { value } from "../fixtures/parse-result";
import { criticalV6 as critical, fixedV6 as fixed, presentV6 as present } from "../fixtures/v6-payload-parts";

const LINE = { kind: "line", file: "src/a.ts", line: 2 } as const;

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
