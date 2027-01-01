/**
 * Where the accepted bytes of one captured attempt came from (FR-009/FR-011):
 * the issued emission tool, or extraction from the final message.
 *
 * The capture seam selects the bytes once (`selectCanonicalPayload`) and stores
 * this source beside them, as the attempt's capture-source record. The
 * Refutation Panel reads that record back and carries the source on its
 * accepted verdict event, so the panel states what capture decided and selects
 * nothing itself (ADR-0212). One shape serves both durable forms.
 *
 * Pure module: no I/O, no clock, no randomness.
 */
import { match } from "ts-pattern";
import type { IngestionSelection } from "./emission-ingestion";
import { EMISSION_SCHEMA_VERSIONS, type EmissionSchemaVersion, type IssuedEmissionBinding } from "./emission-tool";
import { isCaptureHarness, type HarnessResultIdentity } from "./harness-capture";
import {
  canonicalRecord,
  parseArtifactDigest,
  type AgentRequestAuthority,
  type ArtifactDigest,
  type DomainResult,
} from "./orchestration-contract";
import { failure, success } from "./orchestration-contract/identity";
import { hasExactKeys, isRecord } from "./plain-record";

/** Why the emission calls before the accepted payload were refused (FR-006), in
 *  its durable form. The code is never parsed again. */
export type RetainedEmissionRefusal = Readonly<{ code: string; message: string }>;

/**
 * A closed union: an extraction source with a call or schema identity, or an
 * emission source missing any of it, is not representable. The producer kind
 * stays the string that was recorded.
 */
export type AcceptedSource =
  | Readonly<{
      source: "emission-tool";
      toolCallId: string;
      producerKind: string;
      emissionSchemaVersion: EmissionSchemaVersion;
      schemaDigest: ArtifactDigest;
      emissionRefusal?: RetainedEmissionRefusal;
    }>
  | Readonly<{ source: "extraction"; emissionRefusal?: RetainedEmissionRefusal }>;

/** The final message was accepted, and no emission call was made. */
export const EXTRACTION_SOURCE: AcceptedSource = canonicalRecord({ source: "extraction" as const });

type AcceptedSelection = Extract<
  IngestionSelection,
  Readonly<{ kind: "emission-tool-arguments" | "final-message-extraction" | "extraction-over-refused-call" }>
>;

const retained = (refusal: RetainedEmissionRefusal | undefined): Readonly<{ emissionRefusal?: RetainedEmissionRefusal }> =>
  refusal === undefined ? {} : { emissionRefusal: canonicalRecord({ code: refusal.code, message: refusal.message }) };

/** The source of an accepted selection, taken from the decision itself and
 *  never reconstructed from a transcript. */
export function acceptedSourceOf(binding: IssuedEmissionBinding, accepted: AcceptedSelection): AcceptedSource {
  return match<AcceptedSelection, AcceptedSource>(accepted)
    .with({ kind: "emission-tool-arguments" }, ({ call, emissionRefusal }) => canonicalRecord({
      source: "emission-tool" as const,
      toolCallId: call.toolCallId,
      producerKind: call.kind.kind,
      emissionSchemaVersion: binding.version,
      schemaDigest: binding.schemaDigest,
      ...retained(emissionRefusal),
    }))
    .with({ kind: "final-message-extraction" }, () => EXTRACTION_SOURCE)
    .with({ kind: "extraction-over-refused-call" }, ({ emissionRefusal }) => canonicalRecord({
      source: "extraction" as const,
      ...retained(emissionRefusal),
    }))
    .exhaustive();
}

const isEmissionSchemaVersion = (raw: unknown): raw is EmissionSchemaVersion =>
  (EMISSION_SCHEMA_VERSIONS as readonly unknown[]).includes(raw);

const isText = (raw: unknown): raw is string => typeof raw === "string" && raw.length > 0;

/** The optional refusal of a recorded source, the same beside either arm. */
function parseRetainedRefusal(raw: Readonly<Record<string, unknown>>): DomainResult<RetainedEmissionRefusal | undefined, string> {
  if (!("emissionRefusal" in raw)) return success(undefined);
  const refusal = raw["emissionRefusal"];
  if (!isRecord(refusal) || !hasExactKeys(refusal, ["code", "message"]) || !isText(refusal["code"]) || !isText(refusal["message"])) {
    return failure("a retained emission refusal must carry exactly a non-empty code and message");
  }
  return success({ code: refusal["code"], message: refusal["message"] });
}

/**
 * Parse a recorded source. `undefined` is the historical form: an attempt
 * accepted before sources were recorded was extracted. A source that IS there
 * must be exact, so a damaged one is refused and never read as extraction.
 */
export function parseAcceptedSource(raw: unknown): DomainResult<AcceptedSource, string> {
  if (raw === undefined) return success(EXTRACTION_SOURCE);
  if (!isRecord(raw)) return failure("an accepted source must be an exact data record when present");
  const refusal = parseRetainedRefusal(raw);
  if (!refusal.ok) return refusal;
  const { emissionRefusal: _parsed, ...source } = raw;
  if (raw["source"] === "emission-tool") {
    if (!hasExactKeys(source, ["source", "toolCallId", "producerKind", "emissionSchemaVersion", "schemaDigest"])) {
      return failure("an emission-tool source must carry exactly its call identity, its issued schema identity and any retained emission refusal");
    }
    const { toolCallId, producerKind, emissionSchemaVersion } = raw;
    const schemaDigest = parseArtifactDigest(raw["schemaDigest"]);
    if (!isText(toolCallId) || !isText(producerKind) || !isEmissionSchemaVersion(emissionSchemaVersion) || !schemaDigest.ok) {
      return failure("an emission-tool source carries a malformed call or schema identity");
    }
    return success(canonicalRecord({
      source: "emission-tool" as const, toolCallId, producerKind, emissionSchemaVersion, schemaDigest: schemaDigest.value,
      ...retained(refusal.value),
    }));
  }
  if (raw["source"] !== "extraction") return failure(`an accepted source must be "emission-tool" or "extraction"`);
  if (!hasExactKeys(source, ["source"])) return failure("an extraction source carries only its optional retained emission refusal");
  return success(canonicalRecord({ source: "extraction" as const, ...retained(refusal.value) }));
}

/**
 * The run-directory artifact that records where `payloadDigest`, bytes of one
 * attempt, came from. It is written before those bytes are stored, so a store
 * that fails leaves it behind. Named by the bytes, such a record says nothing
 * of what a later child of the attempt answers, and stands in no one's way.
 */
export const captureSourcePath = (requestId: string, payloadDigest: string): string =>
  `capture-sources/${requestId}/${payloadDigest}.json`;

/** What the record binds its source to: the attempt, the harness that captured
 *  it, and the accepted bytes. */
export type CaptureSourceSubject = Readonly<{
  request: Pick<AgentRequestAuthority, "requestId" | "slotId" | "attempt">;
  payload: Readonly<{ digest: string; byteLength: number }>;
}>;

const subjectFields = ({ request, payload }: CaptureSourceSubject) => ({
  schemaVersion: 1,
  kind: "capture-source" as const,
  requestId: request.requestId,
  slotId: request.slotId,
  attempt: request.attempt,
  payloadDigest: payload.digest,
  payloadByteLength: payload.byteLength,
});

/** The record of one accepted capture. Deterministic in its inputs, so an exact
 *  replay writes byte-identical bytes. */
export const captureSourceRecord = (
  subject: CaptureSourceSubject,
  harness: HarnessResultIdentity["harness"],
  source: AcceptedSource,
) => canonicalRecord({ ...subjectFields(subject), harness, ...source });

/** Parse a stored record as the source of exactly `subject`: a record of another
 *  attempt, or of other bytes, says nothing about these. */
export function parseCaptureSourceRecord(raw: unknown, subject: CaptureSourceSubject): DomainResult<AcceptedSource, string> {
  if (!isRecord(raw)) return failure("a capture-source record must be an exact data record");
  const { harness, ...rest } = raw;
  if (!isCaptureHarness(harness)) return failure("a capture-source record names no known harness");
  const expected: Readonly<Record<string, unknown>> = subjectFields(subject);
  const foreign = Object.keys(expected).filter((field) => rest[field] !== expected[field]);
  if (foreign.length > 0) return failure(`the capture-source record does not describe this attempt's accepted bytes (${foreign.join(", ")})`);
  return parseAcceptedSource(Object.fromEntries(Object.entries(rest).filter(([field]) => !(field in expected))));
}
