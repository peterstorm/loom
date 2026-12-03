/**
 * The imperative shell of Reservation Liveness (ADR-0123): every agent
 * serving one TaskGraph and every Implementation Binding naming it, each agent
 * judged from its own harness's evidence. The judgments themselves are pure
 * (`core/roster-liveness.ts`, `core/reservation-liveness.ts`); this module
 * only reads the rosters, transcripts, host processes and sidecars.
 *
 * It lives outside `machine/` because the sidecar reader imports the machine
 * barrel; the ledger supplies the roster half and the claimant judgment.
 */

import { resolve } from "node:path";
import type { GraphAgent, GraphAgentsObservation, ReservationClaim } from "./core/reservation-liveness";
import { judgeClaimant, observeGraphRosterAgents, type AgentEvidenceObservers } from "./machine";
import {
  describeUnplaceableSidecar,
  observeTaskGraphImplementationSidecars,
  parseImplementationAttemptSidecarLeaf,
  resolveCanonicalTaskGraphPath,
} from "./implementation-attempt-sidecar";
import { describeCause } from "./utils/describe-cause";

/**
 * Every agent serving the TaskGraph at `taskGraphPath`, and every claim its
 * Implementation Bindings make, judged at `nowMs`. A sidecar that may name
 * this graph but cannot be read is no claim; its keyed agent is reported as
 * an unattributed agent instead, so it may hold an unclaimed reservation for
 * exactly as long as that agent is not proven gone.
 */
export function observeGraphAgents(
  taskGraphPath: string,
  nowMs: number = Date.now(),
  observers?: AgentEvidenceObservers,
): GraphAgentsObservation {
  const roster = observeGraphRosterAgents(taskGraphPath, nowMs, observers);
  if (roster.kind === "unavailable") return roster;
  let sidecars: ReturnType<typeof observeTaskGraphImplementationSidecars>;
  try {
    sidecars = observeTaskGraphImplementationSidecars(resolveCanonicalTaskGraphPath(resolve(taskGraphPath)));
  } catch (cause) {
    return Object.freeze({ kind: "unavailable", reason: `cannot list implementation sidecars: ${describeCause(cause)}` });
  }
  const claims = sidecars.sidecars.map(({ sessionId, agentId, authority }): ReservationClaim => Object.freeze({
    sessionId,
    agentId,
    authorityDigest: authority.authorityDigest,
    liveness: judgeClaimant(sessionId, agentId, nowMs, observers),
  }));
  const unreadable = sidecars.unplaceable.flatMap((entry): GraphAgent[] => {
    process.stderr.write(`loom: ${describeUnplaceableSidecar(entry)}\n`);
    const key = parseImplementationAttemptSidecarLeaf(entry.leaf);
    return key.kind === "sidecar"
      ? [Object.freeze({ sessionId: key.sessionId, agentId: key.agentId, agentType: null, liveness: judgeClaimant(key.sessionId, key.agentId, nowMs, observers) })]
      : [];
  });
  return Object.freeze({
    kind: "observed",
    observedAtMs: nowMs,
    graph: Object.freeze({ agents: Object.freeze([...roster.agents, ...unreadable]), claims: Object.freeze(claims) }),
  });
}
