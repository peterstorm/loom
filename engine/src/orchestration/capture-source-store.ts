/**
 * The run directory's record of each captured attempt's accepted source
 * (`core/accepted-source`): written by the capture runtime before the accepted
 * bytes, and read back by the Refutation Panel's drives and their replay.
 */
import {
  captureSourcePath,
  captureSourceRecord,
  EXTRACTION_SOURCE,
  parseCaptureSourceRecord,
  type AcceptedSource,
} from "../core/accepted-source";
import { sha256Bytes } from "../core/digest";
import type { FinalPayload, HarnessResultIdentity } from "../core/harness-capture";
import type { AgentRequestAuthority, DomainResult } from "../core/orchestration-contract";
import { failure, success } from "../core/orchestration-contract/identity";
import { canonicalJson } from "../core/review-packet";
import { describeCause } from "../utils/describe-cause";
import type { RunDirHandle } from "./run-directory-handle";

/** The bound on one source record: these records are small by construction. */
const CAPTURE_SOURCE_BOUND_BYTES = 16_384;

const bytesEqual = (left: Uint8Array, right: Uint8Array): boolean =>
  left.length === right.length && left.every((byte, index) => byte === right[index]);

/**
 * Publish the accepted source BEFORE the transcript write, through the run
 * directory's no-follow artifact publication.
 *
 * Exact-replay idempotent: a record already published with IDENTICAL bytes
 * (a crash between publication and the transcript write, replayed) proceeds.
 * One that describes a DIFFERENT accepted source is a refusal: the recorded
 * selection is authoritative and is never rewritten.
 */
export async function publishCaptureSource(
  handle: RunDirHandle,
  request: AgentRequestAuthority,
  harness: HarnessResultIdentity["harness"],
  source: AcceptedSource,
  payload: FinalPayload,
): Promise<DomainResult<true, string>> {
  const bytes = new TextEncoder().encode(canonicalJson(captureSourceRecord({ request, payload }, harness, source)));
  if (bytes.length > CAPTURE_SOURCE_BOUND_BYTES) {
    return failure(`capture-source record exceeds the ${CAPTURE_SOURCE_BOUND_BYTES}-byte publication bound`);
  }
  const relativePath = captureSourcePath(request.requestId);
  const prior = handle.readArtifactBytes(relativePath, CAPTURE_SOURCE_BOUND_BYTES);
  if (!prior.ok) return failure(prior.error.message);
  if (prior.value !== null) {
    return bytesEqual(prior.value, bytes)
      ? success(true as const)
      : failure(`capture-source provenance for request ${request.requestId} is already published with a different accepted source; the recorded selection is authoritative and is never rewritten`);
  }
  const published = await handle.publishArtifactSet([{ relativePath, bytes: [...bytes] }]);
  return published.ok ? success(true as const) : failure(published.error.message);
}

/**
 * The source of `captured`, the bytes this attempt's capture stored. No record
 * is the ordinary extraction case: capture writes one only where the issued
 * tool could have answered, and runs before ADR-0212 wrote none on Pi. A record
 * that is there but unreadable, or that describes other bytes, is a failure.
 */
export function readCaptureSource(
  handle: RunDirHandle,
  request: AgentRequestAuthority,
  captured: Uint8Array,
): DomainResult<AcceptedSource, string> {
  const stored = handle.readArtifactBytes(captureSourcePath(request.requestId), CAPTURE_SOURCE_BOUND_BYTES);
  if (!stored.ok) return failure(stored.error.message);
  if (stored.value === null) return success(EXTRACTION_SOURCE);
  let raw: unknown;
  try {
    raw = JSON.parse(Buffer.from(stored.value).toString("utf8"));
  } catch (error) {
    return failure(`the capture-source record of request ${request.requestId} is not JSON: ${describeCause(error)}`);
  }
  const parsed = parseCaptureSourceRecord(raw, {
    request, payload: { digest: sha256Bytes(captured), byteLength: captured.byteLength },
  });
  return parsed.ok ? parsed : failure(`request ${request.requestId}: ${parsed.error}`);
}
