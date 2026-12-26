/**
 * The Run Directory half of the Attempt Backend (ADR-0195): one small artifact
 * per child that answered an issued request, and the backend of the child a
 * request attempt records. The rules are `core/attempt-backend.ts`.
 *
 * Artifact publication is immutable, so the first record of a child is kept and
 * a second delivery of its result changes nothing.
 */
import {
  attemptBackendPath,
  parseAttemptBackend,
  serializeAttemptBackend,
  unknownBackend,
  type AttemptBackend,
} from "../core/attempt-backend";
import { boundedThrownCause, type AgentRequestAuthority } from "../core/orchestration-contract";
import { recordedChild, type AttemptSpawn } from "../core/request-attempt";
import type { RunDirHandle } from "./run-directory-handle";

const RECORD_MAX_BYTES = 16_384;

/** Record that `spawn` answered `request` on `backend`; the problem when it could not be kept, else null. */
export async function recordAttemptBackend(
  handle: Pick<RunDirHandle, "readArtifactBytes" | "publishArtifactSet">,
  request: AgentRequestAuthority,
  spawn: AttemptSpawn,
  backend: AttemptBackend,
): Promise<string | null> {
  const relativePath = attemptBackendPath(request, spawn);
  const kept = handle.readArtifactBytes(relativePath, RECORD_MAX_BYTES);
  if (!kept.ok) return kept.error.message;
  if (kept.value !== null) return null;
  const published = await handle.publishArtifactSet([{ relativePath, bytes: [...Buffer.from(serializeAttemptBackend(request, spawn, backend))] }]);
  return published.ok ? null : published.error.message;
}

/** The backend of the child `request`'s attempt records, or null when the run says nothing of it: no child, or one from before backends were recorded. */
export function readAttemptBackend(
  handle: Pick<RunDirHandle, "readArtifactBytes" | "readRequestAttempt">,
  request: AgentRequestAuthority,
): AttemptBackend | null {
  const attempt = handle.readRequestAttempt(request);
  if (!attempt.ok) return unknownBackend(attempt.error.message);
  const child = recordedChild(attempt.value);
  if (child === null) return null;
  const bytes = handle.readArtifactBytes(attemptBackendPath(request, child), RECORD_MAX_BYTES);
  if (!bytes.ok) return unknownBackend(bytes.error.message);
  if (bytes.value === null) return null;
  try {
    const raw: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.value));
    const backend = parseAttemptBackend(raw, request, child);
    return backend.ok ? backend.value : unknownBackend(backend.error);
  } catch (thrown) {
    return unknownBackend(`the record of its backend is unreadable (${boundedThrownCause(thrown, "attempt backend").message})`);
  }
}
