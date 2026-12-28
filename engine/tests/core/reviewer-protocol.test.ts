import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { z } from "zod/v4";
import {
  CITING_FIELDS, STANDALONE_V3_ENVELOPE_HINT, STANDALONE_V6_ENVELOPE_HINT, citationFormsText, findingsEntryDraft, parseReviewerPayloadV2, parseReviewerPayloadV6, parseStandaloneReviewerPayloadV3, parseWaveReviewerPayloadV4, parseWaveReviewerPayloadV5,
  renderReviewerPayloadDiagnostic, renderReviewerWireContract, withoutNullAdvisoryBases,
} from "../../src/core/reviewer-protocol";
import { REVIEWER_WIRE_CONTRACT_EXAMPLE_V3, STANDALONE_SUCCESSOR_ROSTER_RULE } from "../../src/core/standalone-lineage-contract";
import {
  CITATION_FORMS, REVIEWER_PROTOCOL_V2, REVIEWER_PAYLOAD_EXAMPLE_V2, REVIEWER_PAYLOAD_LIMITS,
  REVIEWER_PAYLOAD_SCHEMA_V2, REVIEWER_IMPACT_RUBRIC_V1, REVIEWER_WIRE_CONTRACT_EXAMPLE_V2, reviewerPayloadV2Schema,
  REVIEWER_PAYLOAD_SCHEMA_V6, REVIEWER_WIRE_CONTRACT_EXAMPLE_V6,
  WAVE_REVIEWER_WIRE_CONTRACT_EXAMPLE_V4, WAVE_REVIEWER_WIRE_CONTRACT_EXAMPLE_V5, WAVE_REVIEWER_WIRE_CONTRACT_EXAMPLE_V6,
  type FindingBasis, type ReviewerDraftV2, type ReviewerPayloadV2, type ReviewerProtocolFailure,
} from "../../src/core/reviewer-contract";
import { sha256Hex } from "../../src/core/digest";
import { compactSchemaOf, describeCompactSchemaError } from "../support/compact-schema";
import { describeMarkdownError, fencesOf, markdown } from "../../src/linter/markdown";
import { orFail } from "../support/or-fail";

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);
const decode = (value: unknown) => parseReviewerPayloadV2(bytes(JSON.stringify(value)));
const standalone = (findings: readonly unknown[] = []) => ({ schemaVersion: 2, kind: "standalone-review", findings });
const advisory = { severity: "advisory", file: null, line: null, claim: "  none\n remains  ", reason: "A concise benefit." } as const;
const example = REVIEWER_PAYLOAD_EXAMPLE_V2.findings[0];
if (example?.severity !== "critical") throw new Error("contract example must exercise the critical floor");
const critical = example;
const basis = critical.basis;
const wave = (findings: readonly unknown[] = []) => ({ schemaVersion: 2, kind: "wave-review", packetId: "a".repeat(64), generation: 0, prior_findings: [], findings });
function refused(raw: Uint8Array, code = "invalid-payload", path?: string): void {
  const result = parseReviewerPayloadV2(raw);
  expect(result.ok).toBe(false);
  if (result.ok) throw new Error("expected whole-response refusal");
  expect(result.error.kind).toBe("reviewer-protocol-failed");
  expect(result.error.code).toBe(code);
  if (path !== undefined) expect(result.error.path).toBe(path);
  expect(bytes(result.error.message).length).toBeLessThanOrEqual(2_048);
  expect(result).not.toHaveProperty("value");
  expect(result.error).not.toHaveProperty("findings");
}
const refuseValue = (value: unknown, path?: string): void => refused(bytes(JSON.stringify(value)), "invalid-payload", path);
function deepFrozen(value: unknown): void {
  if (value === null || typeof value !== "object") return;
  expect(Object.isFrozen(value)).toBe(true);
  Object.values(value).forEach(deepFrozen);
}

const text = fc.array(fc.constantFrom("a", "é", "🧵", "\n", "\t", " ", "\\", '"', "|", "<", "\u202e"), { maxLength: 35 }).map((chars) => `x${chars.join("")}`);
const evidence = fc.oneof(
  fc.record({ kind: fc.constant("reproduction" as const), execution: fc.constantFrom("not-executed" as const, "reviewer-reported" as const), setup: text, input: text, observed: text, expected: text, reference: text }),
  fc.record({ kind: fc.constant("execution-trace" as const), preconditions: fc.tuple(text).map((entries): readonly [string] => entries), steps: fc.tuple(text).map((entries): readonly [string] => entries), observed: text, expected: text, reference: text }),
);
const validBasis: fc.Arbitrary<FindingBasis> = fc.record({
  evidence, violatedContract: fc.record({ reference: text, statement: text }),
  consequence: fc.record({ affected: text, preconditions: text, impact: text, evidenceLimits: text }),
  truthConfidence: fc.integer({ min: 0, max: 100 }), severityRationale: text,
});
const draft: fc.Arbitrary<ReviewerDraftV2> = fc.oneof(
  fc.record({ severity: fc.constant("critical" as const), file: fc.constant(null), line: fc.constant(null), claim: text, basis: validBasis }),
  fc.record({ severity: fc.constant("advisory" as const), file: fc.constant("src/a.ts"), line: fc.option(fc.integer({ min: 1, max: 100 }), { nil: null }), claim: text, reason: text }),
);

describe("current reviewer codec", () => {
  it("round-trips both kinds, exact strings, order, duplicate entries and immutable evidence", () => {
    fc.assert(fc.property(fc.array(draft, { maxLength: 8 }), fc.boolean(), (findings, isWave) => {
      const value = isWave ? wave([...findings, ...findings]) : standalone([...findings, ...findings]);
      const serialized = bytes(JSON.stringify(value));
      const original = serialized.slice();
      const result = parseReviewerPayloadV2(serialized);
      expect(result).toEqual({ ok: true, value });
      expect(serialized).toEqual(original);
      if (result.ok) {
        deepFrozen(result.value);
        expect(decode(result.value)).toEqual(result);
      }
    }), { seed: 4001, numRuns: 100 });
  });

  it("admits empty reports, concise advisories, complete optional basis and both evidence arms", () => {
    for (const value of [standalone(), wave(), standalone([advisory]), standalone([{ ...advisory, basis }]), REVIEWER_PAYLOAD_EXAMPLE_V2,
      standalone([{ ...critical, basis: { ...basis, evidence: { kind: "reproduction", execution: "not-executed", setup: "s", input: "i", observed: "predicted", expected: "e", reference: "r" } } }])]) {
      expect(decode(value)).toEqual({ ok: true, value });
    }
  });

  it("does not interpret confidence as severity or test semantic plausibility", () => {
    fc.assert(fc.property(fc.integer({ min: 0, max: 100 }), (truthConfidence) => {
      const value = standalone([{ ...critical, basis: { ...basis, truthConfidence, severityRationale: "x" } }]);
      expect(decode(value)).toEqual({ ok: true, value });
    }), { seed: 4002 });
  });

  it.each(["", " ", "{}{}", "before {\"x\":1,}", "{/*x*/}", '{"x":1,}', "[1,]", '{"x":01}', '{"x":+1}', '{"x":.1}', '{"x":1.}', '{"x":NaN}', '{"x":Infinity}', '{"x":"\n"}', '{"x":"\\x20"}'])
    ("requires strict native grammar, never JSONC repair: %j", (raw) => refused(bytes(raw), "invalid-json"));
  it.each(["```json\n{}\n```", "before {}", "{} after", "// comment\n{}", "\u00a0{}"])
    ("extracts a prose-wrapped candidate and still gates the issued schema: %j", (raw) => refused(bytes(raw), "invalid-payload"));

  it("extracts exactly one strict JSON object wrapped in prose or a code fence", () => {
    const payload = JSON.stringify(standalone([advisory]));
    for (const wrapped of [
      `Summary text.\n\n${payload}`,
      "```json\n" + payload + "\n```",
      `Summary.\n\n\`\`\`json\n${payload}\n\`\`\`\n`,
    ]) {
      expect(parseReviewerPayloadV2(bytes(wrapped))).toEqual({ ok: true, value: standalone([advisory]) });
    }
  });
  it("admits prose-wrapped payloads without mutating the original bytes", () => {
    const payload = JSON.stringify(standalone([advisory]));
    const wrapped = `Summary text.\n\n${payload}`;
    const original = bytes(wrapped).slice();
    expect(parseReviewerPayloadV2(bytes(wrapped))).toEqual({ ok: true, value: standalone([advisory]) });
    expect(bytes(wrapped)).toEqual(original);
  });
  it("fails closed on ambiguous output: two or more balanced, parseable objects", () => {
    const payload = JSON.stringify(standalone([advisory]));
    refused(bytes(payload + payload), "invalid-json");
    refused(bytes(`Summary.\n\n${payload}\n\nAlso.\n\n${payload}`), "invalid-json");
  });
  it("fails closed when prose braces steal the object start rather than guessing", () => {
    const payload = JSON.stringify(standalone([advisory]));
    refused(bytes("Your message begins with '{' as the very first character.\n\n" + payload), "invalid-json");
  });
  it("admits prose-wrapped payloads for arbitrary brace-free quote-free prose", () => {
    fc.assert(fc.property(
      fc.array(fc.constantFrom("a", "é", "🧵", "\n", "\t", " ", "\\", "|", "<", "\u202e"), { maxLength: 35 }),
      fc.array(draft, { maxLength: 4 }),
      (prose, findings) => {
        const payload = JSON.stringify(standalone(findings));
        const wrapped = prose.join("") + "\n" + payload;
        const original = bytes(wrapped).slice();
        const result = parseReviewerPayloadV2(bytes(wrapped));
        expect(result).toEqual({ ok: true, value: standalone(findings) });
        expect(bytes(wrapped)).toEqual(original);
      },
    ), { seed: 4010, numRuns: 100 });
  });

  it.each<[unknown]>([[null], [[]], [2], ["x"], [{}], [{ schemaVersion: 2, kind: "standalone-review" }], [{ schemaVersion: 1, kind: "standalone-review", findings: [] }], [{ ...standalone(), kind: "unknown" }], [{ ...standalone(), criticalCount: 0 }], [{ ...standalone(), packetId: "a".repeat(64) }], [{ ...standalone(), protocolVersion: 2 }], [{ ...wave(), extra: 1 }]])
    ("refuses wrong root, version, missing fields or authored extras: %j", (value) => refuseValue(value));

  it.each(["severity", "file", "line", "claim", "basis"])("requires critical %s", (key) => {
    refuseValue(standalone([Object.fromEntries(Object.entries(critical).filter(([field]) => field !== key))]));
  });
  it.each(["evidence", "violatedContract", "consequence", "truthConfidence", "severityRationale"])("requires complete basis.%s", (key) => {
    refuseValue(standalone([{ ...critical, basis: Object.fromEntries(Object.entries(basis).filter(([field]) => field !== key)) }]));
  });
  it("rejects unknown fields at every actual nested schema, an incomplete optional basis and a critical's null basis", () => {
    const nested = [
      { ...critical, extra: 1 }, { ...critical, reason: "not a critical key" },
      { ...critical, basis: { ...basis, extra: 1 } },
      { ...critical, basis: { ...basis, evidence: { ...basis.evidence, extra: 1 } } },
      { ...critical, basis: { ...basis, violatedContract: { ...basis.violatedContract, extra: 1 } } },
      { ...critical, basis: { ...basis, consequence: { ...basis.consequence, extra: 1 } } },
      { ...critical, basis: null }, { ...advisory, basis: {} }, { ...advisory, reason: undefined },
      { ...critical, protocolVersion: 2 },
    ];
    nested.forEach((entry) => refuseValue(standalone([entry])));
    refuseValue({ ...wave(), prior_findings: [{ finding_id: "id", verdict: "still_present", reason: "r", extra: 1 }] });
  });

  it("reads an advisory's null basis as absent (ADR-0110), never as an incomplete basis", () => {
    const decoded = decode(standalone([{ ...advisory, basis: null }]));
    expect(decoded).toMatchObject({ ok: true, value: { findings: [advisory] } });
    if (decoded.ok) expect(Object.hasOwn(decoded.value.findings[0]!, "basis")).toBe(false);
    const successor = parseStandaloneReviewerPayloadV3(bytes(JSON.stringify({ ...REVIEWER_WIRE_CONTRACT_EXAMPLE_V3,
      findings: [{ draft: { ...advisory, basis: null }, relation: { kind: "independent" } }] })));
    expect(successor).toMatchObject({ ok: true, value: { findings: [{ draft: advisory }] } });
  });

  it("locates a draft the same way in every findings envelope, and drops only an advisory's null basis", () => {
    const nullAdvisory = { ...advisory, basis: null };
    const successorEntry = { draft: nullAdvisory, relation: { kind: "independent" } };
    expect(findingsEntryDraft(nullAdvisory)).toBe(nullAdvisory);
    expect(findingsEntryDraft(successorEntry)).toBe(nullAdvisory);
    expect(findingsEntryDraft("text")).toBe("text");
    expect(withoutNullAdvisoryBases({ kind: "k", findings: [nullAdvisory, successorEntry, { ...critical, basis: null }, "text"] })).toEqual({
      kind: "k", findings: [advisory, { draft: advisory, relation: { kind: "independent" } }, { ...critical, basis: null }, "text"],
    });
    const untouched = { findings: [advisory] };
    expect(withoutNullAdvisoryBases(untouched)).toEqual(untouched);
    expect(withoutNullAdvisoryBases([nullAdvisory])).toEqual([nullAdvisory]);
  });

  it.each(["", " ", "\n\t", "a\0b", "\ud800", "\udfff", "x\ud800y", "\udfff\ud800"])("rejects invalid strings exactly: %j", (claim) => refuseValue(standalone([{ ...advisory, claim }]), "/findings/0/claim"));
  it.each(["/abs", "../a", "a/../b", "a//b", "./a", "a/", " a", "a ", "C:/a", "a\\b", "a\nb"])("refuses noncanonical file %j", (file) => refuseValue(standalone([{ ...advisory, file }])));
  it.each([0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])("refuses unsafe or nonpositive line %s", (line) => refuseValue(standalone([{ ...advisory, file: "src/a.ts", line }])));
  it("enforces null-location correlation and safe positive lines", () => {
    refuseValue(standalone([{ ...advisory, line: 1 }]), "/findings/0/line");
    expect(decode(standalone([{ ...advisory, file: "src/a.ts", line: Number.MAX_SAFE_INTEGER }])).ok).toBe(true);
  });
  it.each([-1, 100.1, 1e300])("refuses confidence outside its interval: %s", (truthConfidence) => refuseValue(standalone([{ ...critical, basis: { ...basis, truthConfidence } }])));
  it("refuses numeric overflow without arbitrary precision allocation", () => {
    refused(bytes(JSON.stringify(standalone([critical])).replace('"truthConfidence":80', '"truthConfidence":1e999')));
    refused(bytes(JSON.stringify(wave()).replace('"generation":0', '"generation":1e999')));
  });
  it.each([-1, 0.5, Number.MAX_SAFE_INTEGER + 1])("refuses unsafe generation: %s", (generation) => refuseValue({ ...wave(), generation }));
  it.each(["a", "A".repeat(64), "g".repeat(64)])("refuses noncanonical packet digest %s", (packetId) => refuseValue({ ...wave(), packetId }));

  it("enforces UTF-8 byte bounds, not code-unit counts", () => {
    const cases: readonly [number, (text: string) => unknown][] = [
      [4096, (claim) => standalone([{ ...advisory, claim }])],
      [4096, (reason) => standalone([{ ...advisory, reason }])],
      [4096, (severityRationale) => standalone([{ ...critical, basis: { ...basis, severityRationale } }])],
      [2048, (file) => standalone([{ ...advisory, file }])],
      [2048, (reference) => standalone([{ ...critical, basis: { ...basis, violatedContract: { ...basis.violatedContract, reference } } }])],
      [8192, (impact) => standalone([{ ...critical, basis: { ...basis, consequence: { ...basis.consequence, impact } } }])],
    ];
    for (const [limit, make] of cases) {
      for (const unit of ["a", "é", "🧵"]) {
        const exact = unit.repeat(limit / bytes(unit).length);
        expect(decode(make(exact)).ok).toBe(true);
        refuseValue(make(exact + "a"));
      }
    }
  });
  it("checks trace/list bounds at both edges", () => {
    for (const field of ["preconditions", "steps"]) {
      for (const count of [0, 1, 32, 33]) {
        const value = standalone([{ ...critical, basis: { ...basis, evidence: { ...basis.evidence, [field]: Array(count).fill("x") } } }]);
        expect(decode(value).ok).toBe(count === 1 || count === 32);
      }
    }
    expect(decode(standalone(Array(128).fill(advisory))).ok).toBe(true);
    refuseValue(standalone(Array(129).fill(advisory)));
    const prior = { finding_id: "id", verdict: "still_present", reason: "r" };
    expect(decode({ ...wave(), prior_findings: Array(4096).fill(prior) }).ok).toBe(true);
    refuseValue({ ...wave(), prior_findings: Array(4097).fill(prior) });
    expect(decode({ ...wave(), prior_findings: [{ ...prior, reason: "x".repeat(8192) }] }).ok).toBe(true);
    refuseValue({ ...wave(), prior_findings: [{ ...prior, reason: "x".repeat(8193) }] });
    // Roster order/uniqueness and frozen scope are the later issued ingress join, not this codec.
  });
  it("bounds bytes before decoding, and rejects BOM/fatal UTF-8", () => {
    const raw = JSON.stringify(standalone());
    expect(parseReviewerPayloadV2(bytes(raw.padEnd(REVIEWER_PAYLOAD_LIMITS.bytes))).ok).toBe(true);
    refused(bytes(raw.padEnd(REVIEWER_PAYLOAD_LIMITS.bytes + 1)), "payload-too-large");
    refused(new Uint8Array(REVIEWER_PAYLOAD_LIMITS.bytes + 1).fill(0xff), "payload-too-large");
    for (const bad of [[0xff], [0xc0, 0xaf], [0xed, 0xa0, 0x80], [0xf0, 0x9f]]) refused(Uint8Array.from(bad), "invalid-utf8");
    refused(bytes(`\ufeff${raw}`), "invalid-utf8");
  });
  it("checks nesting before grammar/visitor while respecting quoted escaped delimiters", () => {
    refused(bytes("[".repeat(33)), "depth-exceeded");
    refused(bytes("[".repeat(32) + "0" + "]".repeat(32)), "invalid-payload");
    refused(bytes("[".repeat(33) + "0" + "]".repeat(33)), "depth-exceeded");
    expect(decode(standalone([{ ...advisory, claim: '\\"' + "[{}]".repeat(500) }])).ok).toBe(true);
  });
  it("applies one string rule to the depth precheck and prose extraction alike", () => {
    // Escaped quotes and unbalanced delimiters deeper than the depth limit, all
    // inside one string value: the precheck must not count them and the
    // extractor must not split a candidate on them.
    const claim = '\\" ' + "{[".repeat(REVIEWER_PAYLOAD_LIMITS.depth + 1) + ' \\\\" }';
    const payload = standalone([{ ...advisory, claim }]);
    const wrapped = `Summary before the payload.\n\n${JSON.stringify(payload)}\n\nTrailing prose.`;
    expect(parseReviewerPayloadV2(bytes(wrapped))).toEqual({ ok: true, value: payload });
  });

  it.each([
    ['{"findings":[],"find\\u0069ngs":[]}', "/findings"],
    ['{"a":[{"b":{"x":1,"\\u0078":2}}]}', "/a/0/b/x"],
    ['{"a":[[{"x":1,"x":2}]]}', "/a/0/0/x"],
    ['{"a/b~c":{"\\u002f":1,"/":2}}', "/a~1b~0c/~1"],
    ['{"__proto__":1,"__proto__":2}', "/__proto__"],
    ['{"constructor":1,"constructor":2}', "/constructor"],
    ['{"toString":1,"toString":2}', "/toString"],
  ])("rejects decoded duplicates with exact per-object pointer: %s", (raw, path) => refused(bytes(raw), "duplicate-key", path));
  it("rejects differently escaped decoded keys at arbitrary nested array/object paths", () => {
    fc.assert(fc.property(text, fc.integer({ min: 0, max: 8 }), (key, depth) => {
      const plain = JSON.stringify(key);
      const escaped = '"' + key.split("").map((char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`).join("") + '"';
      const raw = '{"outer":[ '.repeat(depth) + `{${plain}:1,${escaped}:2}` + ']}'.repeat(depth);
      const path = "/outer/0".repeat(depth) + "/" + key.replace(/~/g, "~0").replace(/\//g, "~1");
      refused(bytes(raw), "duplicate-key", path);
    }), { seed: 4004, numRuns: 100 });
  });
  it("rejects prototype-shaped unknown keys rather than stripping them", () => {
    for (const key of ["__proto__", "constructor", "toString", "hasOwnProperty"]) {
      const raw = JSON.stringify(standalone([advisory]));
      refused(bytes(raw.replace('"schemaVersion":', `"${key}":{},"schemaVersion":`)));
      refused(bytes(raw.replace('"severity":', `"${key}":{},"severity":`)));
    }
  });
  it("does not confuse sibling/ancestor properties or prototype names with duplicates", () => {
    for (const raw of ['{"a":{"a":1},"b":{"a":2}}', '{"a":[{"x":1},{"x":2}]}', '{"__proto__":1,"constructor":2,"toString":3}']) refused(bytes(raw), "invalid-payload");
    expect({}).not.toHaveProperty("polluted");
  });
  it("finds duplicates at every schema object level before schema admission", () => {
    const payload = JSON.stringify(standalone([critical]));
    for (const key of ["schemaVersion", "severity", "evidence", "kind", "statement", "impact"]) {
      const match = new RegExp(`"${key}":`).exec(payload);
      if (match === null) throw new Error(`missing fixture key ${key}`);
      const altered = payload.slice(0, match.index) + `"${key}":null,` + payload.slice(match.index);
      refused(bytes(altered), "duplicate-key");
    }
  });
  it("reports first duplicate and UTF-8 byte offset without echoing input in the diagnostic", () => {
    const raw = '{"é":1,"é":2,"x":1,"x":2}';
    const result = parseReviewerPayloadV2(bytes(raw));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.path).toBe("/é");
      expect(result.error.byteOffset).toBe(bytes('{"é":1,').length);
      expect(result.error.message).not.toContain(raw);
    }
  });
  it("never throws for arbitrary bounded byte input", () => {
    fc.assert(fc.property(fc.uint8Array({ maxLength: 2048 }), (raw) => {
      const result = parseReviewerPayloadV2(raw);
      expect(typeof result.ok).toBe("boolean");
      if (!result.ok) expect(bytes(result.error.message).length).toBeLessThanOrEqual(2048);
    }), { seed: 4003, numRuns: 200 });
  });
});

describe("authoritative generated wire contract", () => {
  it("reference reuse expands to the exact old executable schema and preserves admission", () => {
    const options = { target: "draft-2020-12", io: "output", unrepresentable: "throw", cycles: "throw" } as const;
    const inline = z.toJSONSchema(reviewerPayloadV2Schema, { ...options, reused: "inline" });
    const referenced = JSON.parse(REVIEWER_PAYLOAD_SCHEMA_V2);
    const expand = (raw: unknown): unknown => {
      if (Array.isArray(raw)) return raw.map(expand);
      if (typeof raw !== "object" || raw === null) return raw;
      const object = raw as Record<string, unknown>;
      const { $ref, $defs: _definitions, ...rest } = object;
      if (typeof $ref === "string") return expand({ ...referenced.$defs[$ref.replace("#/$defs/", "")], ...rest });
      return Object.fromEntries(Object.entries(rest).map(([key, value]) => [key, expand(value)]));
    };
    expect(expand(referenced)).toEqual(inline);
    expect(bytes(JSON.stringify(inline, null, 2)).length).toBe(57099);
    expect(bytes(REVIEWER_PAYLOAD_SCHEMA_V2).length).toBe(10257);
    fc.assert(fc.property(fc.array(draft, { maxLength: 4 }), (findings) => {
      for (const value of [standalone(findings), wave(findings), { ...standalone(findings), extra: true },
        standalone([{ ...critical, basis: undefined }]), standalone([{ ...advisory, claim: " " }])]) {
        const executable = reviewerPayloadV2Schema.safeParse(value);
        const admitted = decode(value);
        expect(admitted.ok).toBe(executable.success);
        if (executable.success && admitted.ok) expect(admitted.value).toEqual(executable.data);
      }
    }), { seed: 4102, numRuns: 30 });
  });
  it("pins exact schema/rubric revisions and derives descriptor digests", () => {
    expect(sha256Hex(REVIEWER_PAYLOAD_SCHEMA_V2)).toBe("3ac3395301c1d38f41cd93accb19b942e832d7ebced990976335208259f40c37");
    expect(sha256Hex(REVIEWER_IMPACT_RUBRIC_V1)).toBe("4f36c09cc1e7c27e2d8ff36c86ad22c7723c1a4715bd9c198bbed40e2c2f3a6b");
    expect(new TextEncoder().encode(REVIEWER_PAYLOAD_SCHEMA_V2).byteLength).toBeLessThanOrEqual(12 * 1024);
    expect(REVIEWER_PROTOCOL_V2.schemaDigest).toBe(sha256Hex(REVIEWER_PAYLOAD_SCHEMA_V2));
    expect(REVIEWER_PROTOCOL_V2.rubricDigest).toBe(sha256Hex(REVIEWER_IMPACT_RUBRIC_V1));
    expect(REVIEWER_IMPACT_RUBRIC_V1.endsWith("\n")).toBe(true);
    expect(REVIEWER_IMPACT_RUBRIC_V1.endsWith("\n\n")).toBe(false);
  });
  it("renders the exact issued full schema, example and rubric, not a second contract", () => {
    const rendered = renderReviewerWireContract();
    const source = markdown("renderReviewerWireContract()", rendered);
    const json = orFail(fencesOf(source, "json"), describeMarkdownError).map(({ body }) => body);
    // The schema is shown minified (the packet section keeps the issued
    // bytes): the same value, in the one compact spelling.
    const schema = orFail(compactSchemaOf(source), describeCompactSchemaError);
    expect(schema.value).toEqual(JSON.parse(REVIEWER_PAYLOAD_SCHEMA_V6));
    // One compact schema, then the examples in section order: standalone v6,
    // Wave v6 (ADR-0182), Wave v5 (ADR-0128), Wave v4 (ADR-0084), standalone
    // successor v3. v2 has no example: its section states how it differs.
    expect(json).toEqual([
      schema.text,
      JSON.stringify(REVIEWER_WIRE_CONTRACT_EXAMPLE_V6, null, 2),
      JSON.stringify(WAVE_REVIEWER_WIRE_CONTRACT_EXAMPLE_V6, null, 2),
      JSON.stringify(WAVE_REVIEWER_WIRE_CONTRACT_EXAMPLE_V5, null, 2),
      JSON.stringify(WAVE_REVIEWER_WIRE_CONTRACT_EXAMPLE_V4, null, 2),
      JSON.stringify(REVIEWER_WIRE_CONTRACT_EXAMPLE_V3, null, 2),
    ]);
    // Every reviewer spawn pays for the fragment. The pin stops the
    // pretty-printed schema, or a second schema, from creeping in: the
    // successor section adds only its shape, roster rule and example (issue
    // #185), and the v5 and v4 Wave sections only how they differ from v6 and
    // their examples (ADR-0128, ADR-0084; both stay while a Wave Gate
    // registered under them can still issue). Measured at 16153 bytes before
    // v6 and at 23547 with it (ADR-0182): 3869 of those are the compact v6
    // schema's typed citations and its two arms, over the v2 schema's one.
    // The rest of the bound is the exact rule of each citation form (loom#489),
    // because a citation that breaks one costs its reviewer an attempt.
    expect(bytes(rendered).length).toBeLessThanOrEqual(23 * 1024 + 256);
    for (const rule of [
      "`absent-file` (the frozen source must list the file as absent; a path without an entry is refused)",
      "a scoped `document` (a .md, .mdx or .markdown file that is text, with that ATX `#` heading outside code blocks)",
      "`outside-scope` (never a path in the frozen scope, but for the exception of a verdict below)",
    ]) expect(rendered).toContain(rule);
    expect(rendered).toContain(STANDALONE_SUCCESSOR_ROSTER_RULE);
    expect(parseReviewerPayloadV6(bytes(json[1]), { kind: "standalone-review" })).toEqual({ ok: true, value: REVIEWER_WIRE_CONTRACT_EXAMPLE_V6 });
    expect(parseReviewerPayloadV6(bytes(json[2]), { kind: "wave-review", priorRoster: ["code-reviewer-1", "code-reviewer-2"] }))
      .toEqual({ ok: true, value: WAVE_REVIEWER_WIRE_CONTRACT_EXAMPLE_V6 });
    expect(parseWaveReviewerPayloadV5(bytes(json[3]), ["code-reviewer-1"])).toEqual({ ok: true, value: WAVE_REVIEWER_WIRE_CONTRACT_EXAMPLE_V5 });
    expect(parseWaveReviewerPayloadV4(bytes(json[4]))).toEqual({ ok: true, value: WAVE_REVIEWER_WIRE_CONTRACT_EXAMPLE_V4 });
    expect(parseStandaloneReviewerPayloadV3(bytes(json[5]))).toEqual({ ok: true, value: REVIEWER_WIRE_CONTRACT_EXAMPLE_V3 });
    deepFrozen(REVIEWER_WIRE_CONTRACT_EXAMPLE_V6);
    deepFrozen(WAVE_REVIEWER_WIRE_CONTRACT_EXAMPLE_V6);
    deepFrozen(WAVE_REVIEWER_WIRE_CONTRACT_EXAMPLE_V5);
    deepFrozen(WAVE_REVIEWER_WIRE_CONTRACT_EXAMPLE_V4);
    // No Wave example carries packet identity: the issued subject binds it.
    for (const wave of [json[2], json[3], json[4]]) {
      expect(wave).not.toContain("packetId");
      expect(wave).not.toContain("generation");
    }
    deepFrozen(REVIEWER_WIRE_CONTRACT_EXAMPLE_V3);
    // The successor example shows each thing a verdict can copy from the roster: a
    // repairable path, a decision reference, and nothing when the prior cannot be judged.
    expect(REVIEWER_WIRE_CONTRACT_EXAMPLE_V3.priorAssessments.map(({ verdict }) => verdict)).toEqual(["repaired", "retained", "not-assessable"]);
    expect(rendered.endsWith(REVIEWER_IMPACT_RUBRIC_V1)).toBe(true);
    deepFrozen(REVIEWER_PAYLOAD_EXAMPLE_V2);
    deepFrozen(REVIEWER_WIRE_CONTRACT_EXAMPLE_V2);
    // The shown example is the fixture's critical at a real location, plus one advisory.
    const [shownCritical, shownAdvisory] = REVIEWER_WIRE_CONTRACT_EXAMPLE_V2.findings;
    expect(shownCritical).toEqual({ ...REVIEWER_PAYLOAD_EXAMPLE_V2.findings[0], file: shownCritical?.file, line: shownCritical?.line });
    expect(shownAdvisory?.severity).toBe("advisory");
    for (const finding of [...REVIEWER_WIRE_CONTRACT_EXAMPLE_V2.findings, ...REVIEWER_WIRE_CONTRACT_EXAMPLE_V6.findings]) {
      expect(finding.file).not.toBeNull();
      expect(finding.line).not.toBeNull();
    }
  });
  it("says of every citation form whether it is verified or checked by form only (ADR-0182)", () => {
    const line = (lead: string): string => renderReviewerWireContract().split("\n").find((candidate) => candidate.startsWith(lead)) ?? "";
    const named = (text: string): ReadonlySet<string> => new Set([...text.matchAll(/`([a-z-]+)`/g)].map(([, name]) => name!));
    const verified = named(line("- Verified: "));
    const formOnly = named(line("- By form only: "));
    const kinds = new Set(Object.values(CITATION_FORMS).flatMap((forms) => forms.map(({ kind }) => kind)));
    for (const kind of kinds) expect(verified.has(kind) || formOnly.has(kind), kind).toBe(true);
    // A document outside the scope and a requirement without an issued list are the two forms checked either way.
    expect([...kinds].filter((kind) => verified.has(kind) && formOnly.has(kind)).sort()).toEqual(["document", "requirement"]);
    expect(formOnly).toContain("outside-scope");
    expect(formOnly).toContain("unanchored");
  });
  it("states a verdict's limit on outside-scope beside that form, in both verdict fields and in no other (ADR-0182)", () => {
    const limited = '{"kind":"outside-scope","file":"src/caller.ts","line":7} (only the prior Finding\'s own file, when the frozen source has no entry for it)';
    expect(CITING_FIELDS.filter((field) => citationFormsText(field).includes(limited))).toEqual(["fixedAt", "counterEvidence"]);
    for (const field of ["fixedAt", "counterEvidence"] as const) expect(renderReviewerWireContract()).toContain(citationFormsText(field));
  });
  it("says that a verdict takes a list of citations and a reference exactly one (ADR-0182)", () => {
    const lists = CITING_FIELDS.filter((field) => citationFormsText(field).startsWith("a non-empty list of {"));
    expect(lists).toEqual(["fixedAt", "counterEvidence"]);
    expect(CITING_FIELDS.filter((field) => citationFormsText(field).startsWith("one of {"))).toEqual(CITING_FIELDS.filter((field) => !lists.includes(field)));
  });
  it("says what each check does not show, and how a request's version is read", () => {
    const rendered = renderReviewerWireContract();
    // Absence of the text shows neither that it was ever there nor that this fix removed it.
    expect(rendered).toContain("`removed-code` (only that the file no longer has the text, line endings and a leading byte order mark ignored: copy it from the old source yourself)");
    expect(rendered).toContain("The schemaVersion 6 `reviewer-payload-schema` section");
    expect(rendered).toContain("an older request's packet carries an older schema");
    expect(rendered).toContain("A request has the `schemaVersion` its packet's `reviewer-payload-schema` names.");
  });
  it("generates strict objects and explains byte/cross-field/issuance constraints", () => {
    const schema = JSON.parse(REVIEWER_PAYLOAD_SCHEMA_V2);
    expect(schema.$schema).toBe("https://json-schema.org/draft/2020-12/schema");
    function inspect(value: unknown): void {
      if (value === null || typeof value !== "object") return;
      if ("type" in value && value.type === "object") expect(value).toHaveProperty("additionalProperties", false);
      Object.values(value).forEach(inspect);
    }
    inspect(schema);
    for (const phrase of ["UTF-8 bytes", "null file requires a null line", "issued frozen scope", "packet order", '"maxItems": 32', '"maxItems": 128', '"maxItems": 4096']) expect(REVIEWER_PAYLOAD_SCHEMA_V2).toContain(phrase);
  });
});

describe("reviewer payload rejection diagnostics", () => {
  type Defect = Exclude<ReviewerProtocolFailure, { code: "omitted-prior-findings" | "invalid-citation" }>;
  const failure = (
    partial: Pick<Defect, "message"> & Partial<Defect>,
  ): Defect => ({
    kind: "reviewer-protocol-failed",
    code: "invalid-json",
    path: "",
    ...partial,
  });

  it("names the strict grammar error and carries its position as a UTF-8 byte offset", () => {
    const refused = parseReviewerPayloadV2(bytes('{"x":1,}'));
    expect(refused.ok).toBe(false);
    if (refused.ok) throw new Error("expected whole-response refusal");
    expect(refused.error.code).toBe("invalid-json");
    expect(refused.error.message).toBe(
      "Reviewer payload must be exactly one strict JSON object. Parse error: PropertyNameExpected at position 7 (line 1, column 8)",
    );
    expect(refused.error.byteOffset).toBe(7);
  });

  it("converts the reported position to a byte offset, not a code-unit index", () => {
    // The scanner reports code-unit position 11; the UTF-8 payload byte offset
    // is 14 (each é is 2 bytes).
    const refused = parseReviewerPayloadV2(bytes('{"a":"ééé",}'));
    expect(refused.ok).toBe(false);
    if (refused.ok) throw new Error("expected whole-response refusal");
    expect(refused.error.message).toContain("at position 11");
    expect(refused.error.byteOffset).toBe(14);
  });

  it("renders message, path, byte offset and size-scoped guidance for retries", () => {
    expect(renderReviewerPayloadDiagnostic(failure({ message: "bad", path: "#/findings/0", byteOffset: 42 }), 512)).toBe(
      "bad at #/findings/0 (byte 42) (payload 512 bytes; validate the emitted JSON with JSON.parse before finalizing)",
    );
    expect(renderReviewerPayloadDiagnostic(failure({ message: "bad", byteOffset: 9_846 }), 9_846)).toBe(
      "bad (byte 9846) (payload 9846 bytes; keep the final JSON under 8500 bytes — compress re-verification reasons to one sentence per prior finding and escape every quote inside prose)",
    );
    expect(renderReviewerPayloadDiagnostic(failure({ message: "plain" }), 32)).toBe(
      "plain (payload 32 bytes; validate the emitted JSON with JSON.parse before finalizing)",
    );
  });

  it("renders a schema pointer even though a schema violation carries no byte offset", () => {
    // Pointer and offset are independent facts. Rendering the pointer only
    // beside an offset dropped it for EVERY schema refusal — the retry the agent
    // most needs located — and the live refusals this engine saw were exactly
    // that: a schema violation with a pointer and no offset.
    expect(renderReviewerPayloadDiagnostic(failure({ message: "bad schema", path: "/findings/2/basis/evidence/preconditions" }), 128)).toBe(
      "bad schema at /findings/2/basis/evidence/preconditions (payload 128 bytes; validate the emitted JSON with JSON.parse before finalizing)",
    );
  });

  it("names the schema defect, not just its location, in the refusal itself", () => {
    const refused = parseReviewerPayloadV2(bytes(JSON.stringify(standalone([{
      ...critical, basis: { ...basis, evidence: { ...basis.evidence, preconditions: "run the suite" } },
    }]))));
    expect(refused.ok).toBe(false);
    if (refused.ok) throw new Error("expected whole-response refusal");
    expect(refused.error.path).toBe("/findings/0/basis/evidence/preconditions");
    expect(refused.error.message).toBe(
      "Reviewer payload does not conform to the issued v2 schema: Invalid input: expected tuple, received string",
    );
    // Bounded: a refinement that interpolates payload text cannot grow the preamble.
    expect(bytes(refused.error.message).length).toBeLessThanOrEqual(2_048);
  });

  const waveV6 = (prior_findings: unknown) => bytes(JSON.stringify({ schemaVersion: 6, kind: "wave-review", prior_findings, findings: [] }));
  const cited = { verdict: "resolved_by_remediation", reason: "Fixed.", fixedAt: [CITATION_FORMS.fixedAt[0]] };
  const roster = { kind: "wave-review", priorRoster: ["p-1", "p-2"] } as const;
  const refusalOf = (parsed: ReturnType<typeof parseReviewerPayloadV6 | typeof parseReviewerPayloadV2>): ReviewerProtocolFailure => {
    if (parsed.ok) throw new Error("expected whole-response refusal");
    return parsed.error;
  };

  it("names the forms a v6 citing field takes, and no form in an older version, whose references are free text (ADR-0182)", () => {
    const [v6Critical] = REVIEWER_WIRE_CONTRACT_EXAMPLE_V6.findings;
    const withReference = (finding: typeof v6Critical | typeof critical, reference: unknown) =>
      [{ ...finding, basis: { ...finding!.basis, evidence: { ...finding!.basis!.evidence, reference } } }];
    const v6 = refusalOf(parseReviewerPayloadV6(bytes(JSON.stringify({ schemaVersion: 6, kind: "standalone-review",
      findings: withReference(v6Critical, "src/a.ts:2") })), { kind: "standalone-review" }));
    expect(v6.path).toBe("/findings/0/basis/evidence/reference");
    expect(v6.message.endsWith(` "evidence.reference" takes ${citationFormsText("evidence.reference")}.`)).toBe(true);
    const v2 = refusalOf(parseReviewerPayloadV2(bytes(JSON.stringify(standalone(withReference(critical, " "))))));
    expect(v2.path).toBe("/findings/0/basis/evidence/reference");
    expect(v2.message).not.toContain(" takes ");
    const contract = { ...v6Critical!.basis!, violatedContract: { ...v6Critical!.basis!.violatedContract, reference: "Task" } };
    expect(refusalOf(parseReviewerPayloadV6(bytes(JSON.stringify({ schemaVersion: 6, kind: "standalone-review",
      findings: [{ ...v6Critical, basis: contract }] })), { kind: "standalone-review" })).message)
      .toMatch(/ "violatedContract\.reference" takes one of .*"unanchored"/);
  });

  it.each(["fixedAt", "counterEvidence"] as const)("names the forms a verdict's %s takes, and only for a defect in that field", (field) => {
    const verdict = { verdict: field === "fixedAt" ? "resolved_by_remediation" : "still_present", reason: "Read it.", [field]: ["src/a.ts:2"] };
    const hint = ` "${field}" takes ${citationFormsText(field)}.`;
    const inField = refusalOf(parseReviewerPayloadV6(waveV6({ "p-1": verdict }), { kind: "wave-review", priorRoster: ["p-1"] }));
    expect(inField.path).toBe(`/prior_findings/p-1/${field}/0`);
    expect(inField.message.endsWith(hint)).toBe(true);
    // A prior Finding whose ID spells the field: its defect is in the reason.
    const beside = refusalOf(parseReviewerPayloadV6(waveV6({ [field]: { ...verdict, reason: "", [field]: [CITATION_FORMS[field][0]] } }),
      { kind: "wave-review", priorRoster: [field] }));
    expect(beside.path).toBe(`/prior_findings/${field}/reason`);
    expect(beside.message).not.toContain(" takes ");
  });

  it("names the whole standalone v6 envelope when its payload is wrong at the top level", () => {
    const refusal = refusalOf(parseReviewerPayloadV6(bytes(JSON.stringify(standalone())), { kind: "standalone-review" }));
    expect(refusal).toMatchObject({ code: "invalid-payload", path: "/schemaVersion" });
    expect(refusal.message.endsWith(` ${STANDALONE_V6_ENVELOPE_HINT}`)).toBe(true);
  });

  it("refuses a v6 payload under the contract of its own review, and types an omission only for a Wave's roster (ADR-0182)", () => {
    expect(refusalOf(parseReviewerPayloadV6(waveV6([]), roster)).message).toContain("the issued Wave v6 schema");
    expect(refusalOf(parseReviewerPayloadV6(waveV6({}), { kind: "standalone-review" })).message).toContain("the issued standalone v6 schema");
    expect(refusalOf(parseReviewerPayloadV6(waveV6({ "p-2": cited }), roster)))
      .toMatchObject({ code: "omitted-prior-findings", path: "/prior_findings", omitted: ["p-1"] });
  });

  it.each<[string, unknown, string]>([
    ["an answered ID whose verdict is text", { "p-1": "fixed" }, "/prior_findings/p-1"],
    ["an answered ID whose verdict cites nothing", { "p-1": { ...cited, fixedAt: undefined } }, "/prior_findings/p-1/fixedAt"],
    ["an ID that was not issued", { "p-1": cited, "p-3": cited }, "/prior_findings"],
  ])("refuses %s as that defect, although another issued ID is left out", (_name, prior_findings, path) => {
    expect(refusalOf(parseReviewerPayloadV6(waveV6(prior_findings), roster))).toMatchObject({ code: "invalid-payload", path });
  });

  it("names the whole successor envelope when a v3 payload is wrong at its top level (issue #185)", () => {
    // The live failure: a successor reviewer copied the v2 example.
    for (const value of [standalone([advisory]), { ...REVIEWER_WIRE_CONTRACT_EXAMPLE_V3, findings: undefined }]) {
      const refused = parseStandaloneReviewerPayloadV3(bytes(JSON.stringify(value)));
      expect(refused.ok).toBe(false);
      if (refused.ok) throw new Error("expected whole-response refusal");
      expect(refused.error.message.startsWith("Reviewer payload does not conform to the issued standalone v3 schema: ")).toBe(true);
      expect(refused.error.message.endsWith(` ${STANDALONE_V3_ENVELOPE_HINT}`)).toBe(true);
      expect(bytes(refused.error.message).length).toBeLessThanOrEqual(2_048);
    }
  });

  it("keeps a nested v3 refusal to its own defect, without the envelope", () => {
    const value = { ...REVIEWER_WIRE_CONTRACT_EXAMPLE_V3, priorAssessments: [{ ...REVIEWER_WIRE_CONTRACT_EXAMPLE_V3.priorAssessments[2], origin: "short" }] };
    const refused = parseStandaloneReviewerPayloadV3(bytes(JSON.stringify(value)));
    expect(refused.ok).toBe(false);
    if (refused.ok) throw new Error("expected whole-response refusal");
    expect(refused.error.path).toBe("/priorAssessments/0/origin");
    expect(refused.error.message).not.toContain(STANDALONE_V3_ENVELOPE_HINT);
  });
});

// Compile-time contract: required basis/reason and readonly nested evidence, never optional bags.
function staticContract(payload: ReviewerPayloadV2): void {
  // @ts-expect-error immutable array
  payload.findings.push(advisory);
  const finding = payload.findings[0];
  if (finding?.severity === "critical") {
    const required: FindingBasis = finding.basis;
    // @ts-expect-error immutable nested basis
    required.truthConfidence = 2;
  }
  // @ts-expect-error critical cannot lack basis
  const invalid: ReviewerDraftV2 = { severity: "critical", file: null, line: null, claim: "x" };
  void invalid;
}
void staticContract;
