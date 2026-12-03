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

import { join, resolve } from "node:path";
import { subagentDir } from "./config";
import type { GraphRosterObservation } from "./core/graph-activity";
import type { GraphAgent, GraphAgentsObservation, ReservationClaim, UnjudgeableEvidence } from "./core/reservation-liveness";
import { judgeClaimant, observeGraphRosterAgents, type AgentEvidenceObservers } from "./machine";
import {
  describeUnplaceableSidecar,
  observeTaskGraphImplementationSidecars,
  parseImplementationAttemptSidecarLeaf,
  resolveCanonicalTaskGraphPath,
  type TaskGraphImplementationSidecars,
  type UnplaceableSidecar,
} from "./implementation-attempt-sidecar";
import { describeCause } from "./utils/describe-cause";

/** What observing a graph's agents reads, injectable for tests. */
export type GraphAgentPorts = Readonly<{
  /** The agent evidence observers; undefined reads the live ones. */
  observers: AgentEvidenceObservers | undefined;
  observeRosters: (taskGraphPath: string, nowMs: number, observers: AgentEvidenceObservers | undefined) => GraphRosterObservation;
  listSidecars: (taskGraphPath: string) => TaskGraphImplementationSidecars;
}>;

const LIVE_PORTS: GraphAgentPorts = Object.freeze({
  observers: undefined,
  observeRosters: observeGraphRosterAgents,
  listSidecars: (taskGraphPath: string) => observeTaskGraphImplementationSidecars(resolveCanonicalTaskGraphPath(resolve(taskGraphPath))),
});

/**
 * An unplaceable sidecar as evidence: its keyed agent, judged, when its file
 * name keys one; otherwise the sidecar itself, which cannot be judged and so
 * holds every unclaimed reservation until it is repaired or removed.
 */
type UnplaceableEvidence =
  | Readonly<{ kind: "agent"; agent: GraphAgent }>
  | Readonly<{ kind: "unjudgeable"; evidence: UnjudgeableEvidence }>;

function unplaceableEvidence(entry: UnplaceableSidecar, nowMs: number, observers: AgentEvidenceObservers | undefined): UnplaceableEvidence {
  const key = parseImplementationAttemptSidecarLeaf(entry.leaf);
  if (key.kind === "sidecar") {
    const liveness = judgeClaimant(key.sessionId, key.agentId, nowMs, observers);
    return { kind: "agent", agent: Object.freeze({ sessionId: key.sessionId, agentId: key.agentId, agentType: null, liveness }) };
  }
  const path = join(subagentDir(), entry.leaf);
  return { kind: "unjudgeable", evidence: Object.freeze({ kind: "sidecar", path, reason: describeUnplaceableSidecar(entry) }) };
}

/**
 * Every agent serving the TaskGraph at `taskGraphPath`, every claim its
 * Implementation Bindings make, and every roster or sidecar of it that cannot
 * be judged, observed at `nowMs`. A sidecar that may name this graph but
 * cannot be read is no claim: its keyed agent is reported as an unattributed
 * agent, holding an unclaimed reservation for exactly as long as that agent is
 * not proven gone, and one whose key does not parse is unjudgeable evidence.
 */
export function observeGraphAgents(
  taskGraphPath: string,
  nowMs: number = Date.now(),
  ports: Partial<GraphAgentPorts> = {},
): GraphAgentsObservation {
  const { observers, observeRosters, listSidecars } = { ...LIVE_PORTS, ...ports };
  const roster = observeRosters(taskGraphPath, nowMs, observers);
  if (roster.kind === "unavailable") return roster;
  let sidecars: TaskGraphImplementationSidecars;
  try {
    sidecars = listSidecars(taskGraphPath);
  } catch (cause) {
    return Object.freeze({ kind: "unavailable", reason: `cannot list implementation sidecars: ${describeCause(cause)}` });
  }
  const claims = sidecars.sidecars.map(({ sessionId, agentId, authority }): ReservationClaim => Object.freeze({
    sessionId,
    agentId,
    authorityDigest: authority.authorityDigest,
    liveness: judgeClaimant(sessionId, agentId, nowMs, observers),
  }));
  const unplaceable = sidecars.unplaceable.map((entry) => {
    process.stderr.write(`loom: ${describeUnplaceableSidecar(entry)}\n`);
    return unplaceableEvidence(entry, nowMs, observers);
  });
  return Object.freeze({
    kind: "observed",
    observedAtMs: nowMs,
    graph: Object.freeze({
      agents: Object.freeze([...roster.agents, ...unplaceable.flatMap((found) => found.kind === "agent" ? [found.agent] : [])]),
      claims: Object.freeze(claims),
      unjudgeable: Object.freeze([
        ...roster.unjudgeable,
        ...unplaceable.flatMap((found) => found.kind === "unjudgeable" ? [found.evidence] : []),
      ]),
    }),
  });
}
