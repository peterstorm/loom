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
  type CaptureSourceSubject,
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

/**
 * Publish the accepted source BEFORE the transcript write, through the run
 * directory's no-follow artifact publication.
 *
 * Idempotent by the bytes: a sound record of the same bytes stands, whether this
 * capture is replayed or an ended child had delivered them first. One that is
 * damaged is a refusal, never rewritten.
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
  const relativePath = captureSourcePath(request.requestId, payload.digest);
  const prior = readRecord(handle, relativePath, { request, payload });
  if (!prior.ok) return prior;
  if (prior.value !== null) return success(true as const);
  const published = await handle.publishArtifactSet([{ relativePath, bytes: [...bytes] }]);
  return published.ok ? success(true as const) : failure(published.error.message);
}

/** The sound record at `relativePath`, or null when there is none. */
function readRecord(
  handle: RunDirHandle,
  relativePath: string,
  subject: CaptureSourceSubject,
): DomainResult<AcceptedSource | null, string> {
  const stored = handle.readArtifactBytes(relativePath, CAPTURE_SOURCE_BOUND_BYTES);
  if (!stored.ok) return failure(stored.error.message);
  if (stored.value === null) return success(null);
  const of = `the capture-source record of request ${subject.request.requestId}`;
  let raw: unknown;
  try {
    raw = JSON.parse(Buffer.from(stored.value).toString("utf8"));
  } catch (error) {
    return failure(`${of} is not JSON: ${describeCause(error)}`);
  }
  const parsed = parseCaptureSourceRecord(raw, subject);
  return parsed.ok ? parsed : failure(`${of} is unusable: ${parsed.error}`);
}

/**
 * The source of `captured`, the bytes this attempt's capture stored. No record
 * is the ordinary extraction case: capture writes one only where the issued
 * tool could have answered, and runs before ADR-0212 wrote none on Pi. A record
 * of these bytes that cannot be read is a failure.
 */
export function readCaptureSource(
  handle: RunDirHandle,
  request: AgentRequestAuthority,
  captured: Uint8Array,
): DomainResult<AcceptedSource, string> {
  const payload = { digest: sha256Bytes(captured), byteLength: captured.byteLength };
  const record = readRecord(handle, captureSourcePath(request.requestId, payload.digest), { request, payload });
  return record.ok ? success(record.value ?? EXTRACTION_SOURCE) : record;
}
