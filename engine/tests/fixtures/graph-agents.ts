/**
 * Graph agent observations for tests of Reservation Liveness (ADR-0123):
 * a graph no agent serves, and one a live implementer serves without a
 * published Implementation Binding, which holds every unclaimed reservation.
 */
import {
  NO_GRAPH_AGENTS,
  type GraphAgentObservation,
  type GraphAgentsObservation,
} from "../../src/core/reservation-liveness";
import { createImplementationAttemptAuthority } from "../../src/core/implementation-completion";
import type { Task } from "../../src/types";
import { labelledValue } from "./parse-result";

/** A graph one live implementer serves whose binding is still pending: every unclaimed reservation is held. */
export const LIVE_UNBOUND_IMPLEMENTER: GraphAgentObservation = Object.freeze({
  agents: Object.freeze([Object.freeze({
    sessionId: "11111111-2222-3333-4444-555555555555",
    agentId: "a0123456789abcdef",
    agentType: "code-implementer-agent",
    liveness: Object.freeze({ kind: "live", evidence: Object.freeze({ kind: "transcript-active", idleMs: 1_000 }) }),
  })]),
  claims: Object.freeze([]),
});

/** The graph's agents as observed at `observedAtMs`: by default none, so every reservation past its start window is reclaimable. */
export const graphObservedAt = (
  observedAtMs: number,
  graph: GraphAgentObservation = NO_GRAPH_AGENTS,
): GraphAgentsObservation => Object.freeze({ kind: "observed", observedAtMs, graph });

/** The observation registration takes now: no agent serves the graph. */
export const noAgentsNow = (): GraphAgentsObservation => graphObservedAt(Date.now());

/**
 * The Task fields of a reservation held since `reservedAt`: its exact attempt
 * authority and the matching `reserved_at` (ADR-0098: every executing Task
 * holds one). Reservation Liveness judges the authority, so a fixture that
 * sets `reserved_at` alone holds nothing it can judge.
 */
export function heldReservation(taskId: string, reservedAt: string, wave = 1): Pick<Task, "active_implementation_attempt" | "reserved_at"> {
  const authority = labelledValue("held reservation", createImplementationAttemptAuthority({
    taskId, wave, semanticAttempt: 1, reservationId: `held-${taskId}`, headSha: "1".repeat(40),
    reservedAt, taskScopeBaseline: [], dirtySetBaseline: [],
  }));
  return { active_implementation_attempt: authority, reserved_at: authority.reservedAt };
}
