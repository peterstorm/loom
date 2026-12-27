/** What the v6 payload fixtures write (ADR-0182), so a suite that builds on them may trust that its one defect is its own. */
import { describe, expect, it } from "vitest";
import { buildContextPacket } from "../../src/core/context-packets";
import { REVIEWER_PAYLOAD_EXAMPLE_V2, REVIEWER_PROTOCOL_V2, REVIEWER_PROTOCOL_V6, reviewerDraftV2Schema } from "../../src/core/reviewer-contract";
import { citedDraft, citedFindings, citedVerdict, issuedVerdictPlace, standalonePayload } from "./cited-review";
import { exhaustedAtLastSlot } from "./exhausted-review-run";
import { issuedStandaloneReview } from "./issued-standalone-review";
import { wavePacket, wavePacketInput } from "./issued-wave-review";
import { present, value } from "./parse-result";
import { issuedDescriptorWavePayload, issuedWavePacketIdentity, issuedWaveReviewerPayload, waveReviewerPayload } from "./wave-reviewer-payload";

const EVIDENCE = { kind: "outside-scope", file: "fixture/evidence.md", line: null };
const PLACE = { kind: "line", file: "src/a.ts", line: 1 } as const;

describe("a finding written for v6", () => {
  it("cites its evidence outside the scope and keeps its contract's text, and nothing else changes", () => {
    const [critical] = REVIEWER_PAYLOAD_EXAMPLE_V2.findings;
    const draft = reviewerDraftV2Schema.parse(critical);
    const basis = present("the example's basis", critical.basis);
    const cited = citedDraft(draft);
    expect(cited).toEqual({ ...critical, basis: { ...basis, evidence: { ...basis.evidence, reference: EVIDENCE },
      violatedContract: { ...basis.violatedContract, reference: { kind: "unanchored", source: basis.violatedContract.reference } } } });
    expect(JSON.parse(standalonePayload([draft]))).toEqual({ schemaVersion: 6, kind: "standalone-review", findings: [cited] });
    expect(JSON.parse(standalonePayload())).toEqual({ schemaVersion: 6, kind: "standalone-review", findings: [] });
  });

  it.each([
    ["no record", "a finding"],
    ["no basis", { severity: "advisory", claim: "c" }],
    ["an empty basis", { basis: { impact: "correctness" } }],
    ["parts that are no records", { basis: { evidence: "text", violatedContract: null } }],
    ["references that are no text", { basis: { evidence: { reference: PLACE }, violatedContract: { reference: 1 } } }],
  ])("keeps the defect of one with %s", (_, finding) => {
    expect(citedFindings([finding])).toEqual([finding]);
  });
});

describe("a verdict written for v6", () => {
  it("cites the place in the field its verdict owes", () => {
    expect(citedVerdict({ verdict: "resolved_by_remediation" }, PLACE)).toEqual({ verdict: "resolved_by_remediation", fixedAt: [PLACE] });
    expect(citedVerdict({ verdict: "still_present" }, PLACE)).toEqual({ verdict: "still_present", counterEvidence: [PLACE] });
  });

  it.each([
    "a verdict", null, { reason: "none given" }, { verdict: "unheard of" },
    { verdict: "resolved_by_remediation", fixedAt: [] }, { verdict: "still_present", counterEvidence: [] },
  ])("is kept when it owes none or has its own: %j", (entry) => {
    expect(citedVerdict(entry, PLACE)).toEqual(entry);
  });
});

describe("the place an issued Wave packet gives a verdict", () => {
  const packetOf = (files: Readonly<Record<string, string | null>>) => wavePacket([], REVIEWER_PROTOCOL_V6, 1, { files });
  const NO_TASK = "expected an issued Wave Task packet";

  it("is its first scoped file, at line 1 or absent", () => {
    expect(issuedVerdictPlace(packetOf({ "src/a.ts": "one\n", "src/b.ts": null }))).toEqual(PLACE);
    expect(issuedVerdictPlace(packetOf({ "src/a.ts": null, "src/b.ts": "one\n" }))).toEqual({ kind: "absent-file", file: "src/a.ts" });
  });

  it("is refused by name for a packet of no Wave Task, of no scope, or archived", () => {
    const { packets: [standalone] } = issuedStandaloneReview(REVIEWER_PROTOCOL_V6, "run.no-wave");
    const archived = value(buildContextPacket({ ...wavePacketInput([], 1), outputContract: "prose" }));
    expect(() => issuedVerdictPlace(standalone)).toThrow(NO_TASK);
    expect(() => issuedVerdictPlace(archived)).toThrow(NO_TASK);
    expect(() => issuedVerdictPlace(packetOf({}))).toThrow("a frozen file of the issued Wave packet to cite is missing");
    expect(() => issuedWavePacketIdentity(standalone)).toThrow("expected an issued Wave Task review context");
    expect(() => issuedWaveReviewerPayload(archived, { prior_findings: [], findings: [] })).toThrow("an archived v1 Wave packet issues no JSON reviewer payload");
  });

  it("is asked for only by a verdict", () => {
    const body = { prior_findings: [{ finding_id: "f-1", verdict: "still_present", reason: "r" }], findings: [] };
    expect(JSON.parse(issuedWaveReviewerPayload(packetOf({ "src/a.ts": "one\n" }), body))).toEqual({
      schemaVersion: 6, kind: "wave-review", prior_findings: { "f-1": { verdict: "still_present", reason: "r", counterEvidence: [PLACE] } }, findings: [] });
    expect(JSON.parse(issuedWaveReviewerPayload(packetOf({}), { prior_findings: [], findings: [] }))).toMatchObject({ prior_findings: {} });
  });
});

describe("a Wave payload", () => {
  const priors = [{ finding_id: "f-1", verdict: "still_present", reason: "r" }];
  const body = { prior_findings: priors, findings: [{ basis: { evidence: { reference: "a.ts:1" } } }] };
  const identity = { packetId: "p", generation: 3 };
  const keyed = { "f-1": { verdict: "still_present", reason: "r" } };

  it("is spelled as its version writes it, and echoes the packet only under v2", () => {
    const written = (input: Parameters<typeof waveReviewerPayload>[0]): unknown => JSON.parse(waveReviewerPayload(input));
    const v2 = { schemaVersion: 2, kind: "wave-review", ...identity, ...body };
    expect(written({ version: 2, identity, body })).toEqual(v2);
    expect(written({ version: 4, body })).toEqual({ schemaVersion: 4, kind: "wave-review", ...body });
    expect(written({ version: 5, body })).toEqual({ schemaVersion: 5, kind: "wave-review", ...body, prior_findings: keyed });
    expect(written({ version: 6, place: PLACE, body })).toEqual({ schemaVersion: 6, kind: "wave-review",
      prior_findings: { "f-1": { ...keyed["f-1"], counterEvidence: [PLACE] } }, findings: [{ basis: { evidence: { reference: EVIDENCE } } }] });

    const unused = () => { throw new Error("a v2 payload cites no place"); };
    expect(JSON.parse(issuedDescriptorWavePayload(REVIEWER_PROTOCOL_V2, { identity: () => identity, place: unused }, body))).toEqual(v2);
  });
});

describe("a Review Run at its last slot", () => {
  it("is made only of an installed v6 run", () => {
    expect(() => exhaustedAtLastSlot(undefined)).toThrow("the fixture Task must hold an installed v6 Review Run");
  });
});
