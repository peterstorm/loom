/**
 * Refutation Panel request issuance shared by the standalone and Wave Gate
 * programs: executable verifier spawn tasks (attempt 2 names the rejection),
 * and recovery-or-publication of one verifier's attempt-2 retry, routing a
 * terminal capture rejection back to the panel as data.
 */
import { createHash } from "node:crypto";
import { sameAgentRequestAuthority, type AgentRequestAuthority, type DomainResult, type PublicationAuthorityResolver, type SpawnRequest } from '../../../core/orchestration-contract';
import { observeRefutationRetry } from './retry-appendix-observation';
import type { PreparedVerifierRequest } from '../../../core/refutation-verifiers';
import { panelError, persistentFailure, type PersistentPanelResult } from '../../../core/panel-authority';
import { panelRequestIdentity, submitRefutationVerdict, type PersistentRefutationStep, type RefutationPanelState } from '../../../core/persistent-panel';
import { readCaptureSource } from '../../../orchestration/capture-source-store';
import type { RunDirHandle } from '../../../orchestration/run-directory-handle';
import { durableCaptureRejection, durableRefutationRequests } from './durable-requests';
import { publishLegacyInitialBatch } from './request-publication';
import { renderIssuedRequestBatch } from './spawn-task';

/**
 * Submit the bytes a verifier attempt's capture stored, with the source capture
 * accepted them from. A source record that cannot be read, or that describes
 * other bytes, is damaged evidence: it blocks the drive and costs no attempt.
 */
export function submitCapturedRefutationVerdict(
  handle: RunDirHandle,
  state: RefutationPanelState,
  resolver: PublicationAuthorityResolver,
  request: SpawnRequest,
  captured: Uint8Array,
): PersistentPanelResult<PersistentRefutationStep> {
  const source = readCaptureSource(handle, request.authority, captured);
  return source.ok
    ? submitRefutationVerdict(state, resolver, panelRequestIdentity(request), Buffer.from(captured).toString("utf8"), source.value)
    : persistentFailure(panelError("invalid-authority", source.error));
}

export function executableRefutationRequests(
  handle: RunDirHandle,
  requests: readonly SpawnRequest[],
  retryDiagnostics: RefutationRetryDiagnostics,
): readonly Readonly<SpawnRequest & { task: string }>[] {
  // Attempt 2 names its rejection as an appendix FACT: `appendixText` writes
  // the words, so the panel request and its retry cannot disagree about them.
  const spawns = renderIssuedRequestBatch(handle, requests.map(({ authority }) => ({
    authority,
    // The panel's contract is its own, not the registration's reviewer protocol.
    emissionAuthority: null,
    appendix: authority.attempt === 2
      ? { kind: 'refutation-retry' as const, diagnostic: observedRetryDiagnostic(authority, retryDiagnostics) }
      : { kind: 'none' as const },
  })));
  return requests.map((request, index) => Object.freeze({ ...request, task: spawns[index].task }));
}

/** What each attempt-2 `request` must name, by the retry's own request id. */
export type RefutationRetryDiagnostics = ReadonlyMap<AgentRequestAuthority["requestId"], string>;

/** One retry's observed diagnostic. A retry with none is a programming or
 *  durability error, never a reason to render a notice: the appendix is a fact
 *  the drive observed before it called here. */
function observedRetryDiagnostic(
  authority: AgentRequestAuthority,
  diagnostics: RefutationRetryDiagnostics,
): string {
  const diagnostic = diagnostics.get(authority.requestId);
  if (diagnostic === undefined) {
    throw new Error(`refutation retry ${authority.requestId} reached issuance with no observed rejection diagnostic`);
  }
  return diagnostic;
}

/**
 * Record the panel's rejection of a verifier attempt in the run journal, BEFORE
 * the retry it licenses is published.
 *
 * The panel's own event prefix lives in memory until the whole panel completes,
 * so a published retry had no durable record of why it was owed and a later
 * drive re-issued it with a fixed notice. This is that record: written by the
 * pass that heard the rejection, read back by `observeRefutationRetry` on every
 * drive and by Pi's dispatch check, idempotently (the dedup key is the retry's
 * own request, and re-discovering the same rejection re-appends nothing).
 */
export async function appendRefutationRejection(
  handle: RunDirHandle,
  retry: AgentRequestAuthority,
  diagnostic: string,
): Promise<void> {
  await handle.appendEvent({
    schemaVersion: 1,
    sequence: 0,
    dedupKey: `refutation-result-rejected:${createHash("sha256").update(retry.requestId).digest("hex")}`,
    recordedAtMs: Date.now(),
    event: {
      kind: "refutation-result-rejected",
      runId: handle.runId,
      requestId: retry.requestId,
      slotId: retry.slotId,
      attempt: retry.attempt,
      diagnostic,
    },
  });
}

/**
 * The rejection each re-issued attempt-2 request must name, read back from the
 * run journal — the record the discovering pass appended before it published
 * the retry. A retry with no record has no fact to name, so this refuses and
 * the drive blocks: a notice is not an observation.
 */
export async function observedRefutationRetryDiagnostics(
  handle: RunDirHandle,
  requests: readonly SpawnRequest[],
): Promise<DomainResult<RefutationRetryDiagnostics, string>> {
  const diagnostics = new Map<AgentRequestAuthority["requestId"], string>();
  for (const request of requests) {
    if (request.authority.attempt !== 2) continue;
    const observed = await observeRefutationRetry({ handle, authority: request.authority });
    if (!observed.ok) return { ok: false, error: observed.error };
    diagnostics.set(request.authority.requestId, observed.value.diagnostic);
  }
  return { ok: true, value: diagnostics };
}

/**
 * What recovering (or publishing) one refutation attempt-2 retry turned up.
 *
 * `capture-rejected` is a PANEL rejection, not a publication failure: the
 * attempt's bytes never landed (the harness terminally rejected the capture),
 * so re-issuing the spawn can never land evidence. The failure carries the
 * rejection and the durable attempt-2 request AS DATA — the identity the
 * panel rejection records — so the caller routes it into the panel's own
 * rejection path (`rejectRefutationVerdict`) instead of matching prose. The
 * tombstone proves the attempt was issued, so the durable request is
 * recoverable here; `null` request degrades only when the prepared input
 * itself is gone, and the caller falls back to the raw message.
 */
export type RefutationRetryRecovery =
  | Readonly<{ ok: true; request: SpawnRequest }>
  | Readonly<{ ok: false; kind: "capture-rejected"; rejection: string; request: SpawnRequest | null; message: string }>
  | Readonly<{ ok: false; kind: "unrecoverable"; message: string }>;

export async function recoverOrPublishRefutationRetry(
  handle: RunDirHandle,
  authority: AgentRequestAuthority,
  retryInputs: readonly PreparedVerifierRequest[],
  resolver: PublicationAuthorityResolver,
  label: string,
): Promise<RefutationRetryRecovery> {
  const rejection = await durableCaptureRejection(handle, authority);
  const prepared = retryInputs.find(({ input }) => input.authority.requestId === authority.requestId);
  const retryLabel = `${label}-retry:${authority.slotId}`;
  if (rejection !== null) {
    // The attempt-2 capture was TERMINALLY rejected: the capture runtime
    // refuses any future capture for this slot, so re-issuing the spawn can
    // never land evidence — that is the attempt-2 doom loop this guard exists
    // to break. The tombstone proves the attempt was issued, so the durable
    // request the panel rejection records is recoverable here; the panel
    // machine owns the rejection decision, and the failure carries it as data
    // instead of leaving the caller to match prose.
    const recovered = prepared === undefined ? { kind: "absent" as const }
      : durableRefutationRequests(handle, [prepared.input], resolver, retryLabel);
    return {
      ok: false,
      kind: "capture-rejected" as const,
      rejection,
      request: recovered.kind === "found" ? recovered.requests[0]! : null,
      message: `refutation attempt 2 exhausted after capture rejection: ${rejection}`,
    };
  }
  // The prepared retry is the panel's recorded (or, for an unrecorded panel,
  // freshly minted) authority: it is compared as it is, never re-minted
  // against today's catalog (ADR-0023).
  if (prepared === undefined || !sameAgentRequestAuthority(prepared.input.authority, authority)) {
    return { ok: false, kind: "unrecoverable" as const, message: `refutation retry ${authority.requestId} is not exact prepared attempt-2 authority` };
  }
  const recovered = durableRefutationRequests(handle, [prepared.input], resolver, retryLabel);
  if (recovered.kind === "corrupt") return { ok: false, kind: "unrecoverable" as const, message: recovered.message };
  if (recovered.kind === "found") return { ok: true, request: recovered.requests[0]! };
  const published = await publishLegacyInitialBatch(handle, [prepared.input], [prepared.packet], retryLabel);
  return published.ok
    ? { ok: true, request: published.requests[0]! }
    : { ok: false, kind: "unrecoverable" as const, message: published.message };
}
