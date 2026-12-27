/**
 * The first request of a restarted slot (ADR-0204): published under an effect
 * of its own, because the batch its slot began in is a receipt that never
 * changes. The fresh slot's attempt 2 is published and recovered like every retry.
 */
import type { AgentRequestAuthority, PublicationAuthorityResolver, SpawnRequest } from '../../../core/orchestration-contract';
import type { ContextPacket, StandaloneReviewerContextPacketV3 } from '../../../core/context-packets';
import { slotRestarts } from '../../../core/standalone-slot-restart';
import type { RunDirHandle } from '../../../orchestration/run-directory-handle';
import { durableRefutationRequests, type DurableRequestRecovery } from './durable-requests';
import type { ProgramParse } from './program-result';
import type { RegisteredStandaloneProgram } from './registration';
import { publishLegacyInitialBatch, publishReviewInitialBatch } from './request-publication';

const restartLabel = (slotId: string): string => `slot-restart:${slotId}`;

const requestInput = (authority: AgentRequestAuthority) => Object.freeze({
  authority,
  context: Object.freeze({
    digest: authority.contextDigest,
    slot: Object.freeze({ kind: "fixed-artifact-slot" as const, path: `contexts/${authority.contextDigest}.json` }),
  }),
});

/** The published first request of the restarted slot `authority` is in. */
export function durableRestartedRequest(
  handle: RunDirHandle,
  authority: AgentRequestAuthority,
  resolver: PublicationAuthorityResolver,
): DurableRequestRecovery {
  return durableRefutationRequests(handle, [requestInput(authority)], resolver, restartLabel(authority.slotId));
}

/** `requests`, the batch a panel began with, as `inForce` has it: each restarted slot's own first request in the place of the one it replaced. */
export function withRestartedRequests(
  handle: RunDirHandle,
  requests: readonly SpawnRequest[],
  inForce: readonly AgentRequestAuthority[],
  resolver: PublicationAuthorityResolver,
): DurableRequestRecovery {
  const current: SpawnRequest[] = [];
  for (const [index, authority] of inForce.entries()) {
    if (slotRestarts(authority.slotId) === 0) {
      current.push(requests[index]);
      continue;
    }
    const fresh = durableRestartedRequest(handle, authority, resolver);
    if (fresh.kind !== "found") return fresh;
    current.push(...fresh.requests);
  }
  return { kind: "found", requests: Object.freeze(current) };
}

/** The stored Context Packet one request of a standalone run was issued with. */
export function storedRequestPacket(
  handle: RunDirHandle,
  { program, contextDigest }: AgentRequestAuthority,
  registration: RegisteredStandaloneProgram,
): ProgramParse<ContextPacket | StandaloneReviewerContextPacketV3> {
  const packet = program === "standalone-review" && registration.schemaVersion === 3
    ? handle.readStandaloneSuccessorContext(contextDigest)
    : handle.readContext(contextDigest);
  return packet.ok ? packet : { ok: false, message: packet.error.message };
}

/**
 * Publish the first request of every restarted slot in `inForce` that has none
 * yet: a crash after the restart was recorded leaves it unpublished. The
 * problem when one cannot be published, else null.
 */
export async function publishRestartedRequests(
  handle: RunDirHandle,
  inForce: readonly AgentRequestAuthority[],
  resolver: PublicationAuthorityResolver,
  registration: RegisteredStandaloneProgram,
): Promise<string | null> {
  for (const authority of inForce.filter(({ slotId }) => slotRestarts(slotId) > 0)) {
    const durable = durableRestartedRequest(handle, authority, resolver);
    if (durable.kind === "corrupt") return durable.message;
    if (durable.kind === "found") continue;
    const packet = storedRequestPacket(handle, authority, registration);
    if (!packet.ok) return packet.message;
    const batch = [handle, [requestInput(authority)], [packet.value], restartLabel(authority.slotId)] as const;
    const published = authority.program === "standalone-review"
      ? await publishReviewInitialBatch(...batch, registration)
      : await publishLegacyInitialBatch(...batch);
    if (!published.ok) return published.message;
  }
  return null;
}
