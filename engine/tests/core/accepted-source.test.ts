/**
 * The source of an accepted attempt: taken from the selection, written as the
 * attempt's capture-source record, and parsed back only for exactly the bytes
 * it describes.
 */
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import {
  acceptedSourceOf,
  captureSourcePath,
  captureSourceRecord,
  EXTRACTION_SOURCE,
  parseAcceptedSource,
  parseCaptureSourceRecord,
  type AcceptedSource,
} from "../../src/core/accepted-source";
import { selectCanonicalPayload } from "../../src/core/emission-ingestion";
import { observeEmissionCalls } from "../../src/core/emission-observation";
import { sha256Hex } from "../../src/core/digest";
import { canonicalJson } from "../../src/core/review-packet";
import { emissionSource } from "../fixtures/accepted-source";
import { validRefutationArguments } from "../fixtures/emission-arguments";
import { REFUTATION_V1 } from "../fixtures/issued-emission";
import { catalogAuthority } from "../fixtures/reviewer-request";

const MESSAGE = [{ origin: "content[0].text", text: "the final message" }];
const select = (args: unknown | null) => selectCanonicalPayload(
  REFUTATION_V1,
  observeEmissionCalls(args === null ? [] : [{
    kind: "complete" as const,
    calledAt: 0,
    call: { requestId: REFUTATION_V1.requestId, toolCallId: "call-1", kind: REFUTATION_V1.kind, version: REFUTATION_V1.version, arguments: args },
  }]),
  MESSAGE,
);

describe("acceptedSourceOf", () => {
  it("names the accepted call and the schema it was issued under", () => {
    const selection = select(validRefutationArguments("reproduction"));
    if (selection.kind !== "emission-tool-arguments") throw new Error(selection.kind);
    expect(acceptedSourceOf(REFUTATION_V1, selection)).toEqual(emissionSource("call-1"));
  });

  it("keeps why the calls before the accepted one failed", () => {
    const call = { requestId: REFUTATION_V1.requestId, toolCallId: "call-1", kind: REFUTATION_V1.kind, version: REFUTATION_V1.version, arguments: {} };
    const selection = selectCanonicalPayload(REFUTATION_V1, observeEmissionCalls([
      { kind: "failed", call, calledAt: 0, toldAt: 1, reason: "no reasoning" },
      { kind: "complete", call: { ...call, toolCallId: "call-2", arguments: validRefutationArguments("reproduction") }, calledAt: 2 },
    ]), MESSAGE);
    if (selection.kind !== "emission-tool-arguments") throw new Error(selection.kind);
    expect(acceptedSourceOf(REFUTATION_V1, selection)).toEqual({
      ...emissionSource("call-2"), emissionRefusal: { code: "failed-call", message: "no reasoning" },
    });
  });

  it("is plain extraction without a call, and keeps a refused call's refusal", () => {
    const none = select(null);
    const refused = select({ arbitrary: true });
    if (none.kind !== "final-message-extraction" || refused.kind !== "extraction-over-refused-call") throw new Error("fixture selections");
    expect(acceptedSourceOf(REFUTATION_V1, none)).toEqual({ source: "extraction" });
    expect(acceptedSourceOf(REFUTATION_V1, refused)).toEqual({
      source: "extraction", emissionRefusal: { code: refused.emissionRefusal.code, message: refused.emissionRefusal.message },
    });
  });
});

describe("parseAcceptedSource", () => {
  it("reads absence as extraction: attempts accepted before sources were recorded were extracted", () => {
    expect(parseAcceptedSource(undefined)).toEqual({ ok: true, value: EXTRACTION_SOURCE });
  });

  it("refuses every present form that is not exact, never downgrading it to extraction", () => {
    const tool = emissionSource("call-1");
    for (const malformed of [
      null, "extraction", 7, [], {}, { source: "unknown" },
      { source: "emission-tool" }, { ...tool, extra: 1 }, { ...tool, toolCallId: "" }, { ...tool, producerKind: 3 },
      { ...tool, emissionRefusal: null }, { ...tool, emissionRefusal: { code: "x" } }, { ...tool, emissionRefusal: { code: "x", message: "m" }, extra: 1 },
      { source: "emission-tool", emissionRefusal: { code: "x", message: "m" } },
      { ...tool, emissionSchemaVersion: "v99" }, { ...tool, schemaDigest: "not-a-digest" },
      { source: "extraction", toolCallId: "call-1" }, { source: "extraction", emissionRefusal: null },
      { source: "extraction", emissionRefusal: { code: "x" } }, { source: "extraction", emissionRefusal: { code: "", message: "m" } },
      { source: "extraction", emissionRefusal: { code: "x", message: "" } }, { source: "extraction", emissionRefusal: { code: "x", message: "m", extra: 1 } },
      { source: "extraction", emissionRefusal: { code: "x", message: "m" }, extra: 1 },
    ]) expect(parseAcceptedSource(malformed).ok, JSON.stringify(malformed)).toBe(false);
  });
});

const text = fc.string({ minLength: 1, maxLength: 40 });
const refusal = fc.record({ code: text, message: text });
const anySource: fc.Arbitrary<AcceptedSource> = fc.oneof(
  fc.constant(EXTRACTION_SOURCE),
  text.map(emissionSource),
  fc.tuple(text, refusal).map(([id, emissionRefusal]) => ({ ...emissionSource(id), emissionRefusal })),
  refusal.map((emissionRefusal) => ({ source: "extraction" as const, emissionRefusal })),
);

describe("the capture-source record", () => {
  const request = catalogAuthority({ role: "review-verifier-agent", program: "refutation-panel", requestId: "request:source-1" });
  const payload = { digest: sha256Hex("accepted bytes"), byteLength: 14 };
  const subject = { request, payload };
  const stored = (source: AcceptedSource, harness: "pi" | "claude" | "agy" = "pi"): Record<string, unknown> =>
    JSON.parse(canonicalJson(captureSourceRecord(subject, harness, source)));

  it("is one flat record, named by its request and the bytes it describes", () => {
    expect(captureSourcePath(request.requestId, payload.digest)).toBe(`capture-sources/request:source-1/${payload.digest}.json`);
    expect(stored(emissionSource("call-1"), "claude")).toEqual({
      schemaVersion: 1, kind: "capture-source", requestId: request.requestId, slotId: request.slotId, attempt: 1, harness: "claude",
      payloadDigest: payload.digest, payloadByteLength: 14, ...emissionSource("call-1"),
    });
  });

  it("round-trips every source for the bytes it describes (property)", () => {
    fc.assert(fc.property(anySource, fc.constantFrom("pi" as const, "claude" as const, "agy" as const), (source, harness) => {
      expect(parseCaptureSourceRecord(stored(source, harness), subject)).toEqual({ ok: true, value: source });
    }));
  });

  it("refuses a record of another attempt, of other bytes, or with a field this version does not know", () => {
    const record = stored(emissionSource("call-1"));
    for (const [field, other] of [
      ["requestId", "request:other"], ["slotId", "slot:other"], ["attempt", 2], ["payloadDigest", sha256Hex("other")],
      ["payloadByteLength", 15], ["schemaVersion", 2], ["kind", "capture"],
    ] as const) {
      const parsed = parseCaptureSourceRecord({ ...record, [field]: other }, subject);
      expect(parsed, field).toMatchObject({ ok: false, error: expect.stringContaining(field) });
    }
    expect(parseCaptureSourceRecord({ ...record, harness: "gemini" }, subject).ok).toBe(false);
    expect(parseCaptureSourceRecord({ ...record, note: "?" }, subject).ok).toBe(false);
    expect(parseCaptureSourceRecord([record], subject).ok).toBe(false);
    const { source: _source, ...without } = record;
    expect(parseCaptureSourceRecord(without, subject).ok, "a record that names no source").toBe(false);
  });
});
