/**
 * Reservation Liveness (loom#301, ADR-0123): whether the agent serving one
 * held implementation reservation is live, gone or unknown, judged from that
 * agent's own evidence, and why a reclaimed reservation was reclaimed.
 *
 * An implementation reservation is committed at spawn admission, before its
 * agent exists. From then on it is served by at most one agent:
 * - on Claude Code the Implementation Binding names it exactly: a sidecar
 *   binds one session and agent to the reservation's attempt authority (a
 *   {@link ReservationClaim}), and that agent's Agent Liveness decides;
 * - an agent whose binding is still pending (it has not written yet), and
 *   every Pi child (Pi binds through Write Grants and keeps no claim), serves
 *   a reservation the engine cannot attribute. Such a reservation is
 *   unclaimed, and any implementation-capable agent on the graph that is not
 *   proven gone may be serving it.
 *
 * The policy, total over those cases:
 * - a claimed reservation is exactly as live as its claimant: live and
 *   unknown claimants hold it, a gone claimant releases it with its reason,
 *   whatever its age and whatever else the graph shows;
 * - an unclaimed reservation is held through its start window
 *   ({@link RESERVATION_START_WINDOW_MS}: before SubagentStart there is no
 *   evidence of its agent at all, so the window bounds transport start
 *   latency, never an agent's lifetime), then while some unattributed
 *   implementation-capable agent of the graph is live or unknown, and is
 *   reclaimed as `unclaimed` once none is.
 * No reservation is reclaimed by age alone, and none is held by an agent
 * proven gone. An unknown agent holds only until its own silence passes the
 * horizon (`roster-liveness.ts`), so nothing holds forever.
 *
 * Pure.
 */

import { match } from "ts-pattern";
import type { TaskGraph } from "../types";
import { isImplementationAgent } from "./agent-catalog-projections";
import { claimantGone, type ReclaimReason } from "./reclaim-reason";
import {
  describeAgentLiveness,
  type AgentLiveness,
  type LiveEvidence,
  type UnknownEvidence,
} from "./roster-liveness";

/**
 * How long an unclaimed reservation waits for its agent to start. Between
 * admission and SubagentStart a reservation whose spawn will start is
 * indistinguishable from one whose spawn was refused after admission (a
 * sibling hook's veto, the harness's own refusal); the transport exposes no
 * upper bound on start latency, so the window is a deliberately conservative
 * fixed bound. It never applies to a reservation an agent has claimed.
 */
export const RESERVATION_START_WINDOW_MS = 10 * 60_000;

/** One agent, by the session roster and id it is known under. */
export type AgentRef = Readonly<{ sessionId: string; agentId: string }>;

/** One roster entry serving the TaskGraph, judged. `agentType` is null when the entry records none (Pi's). */
export type GraphAgent = AgentRef & Readonly<{ agentType: string | null; liveness: AgentLiveness }>;

/** An Implementation Binding found on disk: the agent holding one exact attempt authority, judged. */
export type ReservationClaim = AgentRef & Readonly<{ authorityDigest: string; liveness: AgentLiveness }>;

/** Every agent the shell found serving one TaskGraph, and every Implementation Binding it found for that graph. */
export type GraphAgentObservation = Readonly<{
  agents: readonly GraphAgent[];
  claims: readonly ReservationClaim[];
}>;

/** A graph no agent serves. */
export const NO_GRAPH_AGENTS: GraphAgentObservation = Object.freeze({
  agents: Object.freeze([]),
  claims: Object.freeze([]),
});

/**
 * What the shell could observe of a graph's agents, and when. `unavailable`
 * (an unreadable roster directory or sidecar listing) judges nothing, so no
 * reservation is reclaimed on it.
 */
export type GraphAgentsObservation =
  | Readonly<{ kind: "observed"; observedAtMs: number; graph: GraphAgentObservation }>
  | Readonly<{ kind: "unavailable"; reason: string }>;

/** Why a held reservation cannot be judged yet. */
export type ReservationUnknown =
  | Readonly<{ kind: "awaiting-start"; remainingMs: number }>
  | Readonly<{ kind: "claimant-unknown"; agent: AgentRef; evidence: UnknownEvidence }>
  | Readonly<{ kind: "unattributed-agents"; agents: readonly GraphAgent[] }>;

/** What the engine can prove about the agent serving one reservation. Only `gone` is reclaimable. */
export type ReservationLiveness =
  | Readonly<{ kind: "live"; agent: AgentRef; evidence: LiveEvidence }>
  | Readonly<{ kind: "gone"; reason: ReclaimReason }>
  | Readonly<{ kind: "unknown"; why: ReservationUnknown }>;

/** The two facts of a reservation the policy reads. */
export type HeldReservation = Readonly<{ authorityDigest: string; reservedAt: string }>;

const sameAgent = (left: AgentRef, right: AgentRef): boolean =>
  left.sessionId === right.sessionId && left.agentId === right.agentId;

const refOf = ({ sessionId, agentId }: AgentRef): AgentRef => Object.freeze({ sessionId, agentId });

/** Whether an agent of this recorded type could be serving an implementation reservation. Untyped could. */
const mayImplement = (agentType: string | null): boolean => agentType === null || isImplementationAgent(agentType);

/** How alive a judgment is: a claimed reservation follows its most alive claimant. */
const ALIVENESS = Object.freeze({ live: 0, unknown: 1, gone: 2 } as const satisfies Record<AgentLiveness["kind"], number>);

/** A claimed reservation's liveness: its most alive claimant's. */
function judgeClaimed(claims: readonly [ReservationClaim, ...ReservationClaim[]]): ReservationLiveness {
  const [first, ...rest] = claims;
  const claimant = rest.reduce((best, claim) =>
    ALIVENESS[claim.liveness.kind] < ALIVENESS[best.liveness.kind] ? claim : best, first);
  return match(claimant.liveness)
    .with({ kind: "live" }, ({ evidence }): ReservationLiveness =>
      Object.freeze({ kind: "live", agent: refOf(claimant), evidence }))
    .with({ kind: "unknown" }, ({ evidence }): ReservationLiveness =>
      Object.freeze({ kind: "unknown", why: Object.freeze({ kind: "claimant-unknown", agent: refOf(claimant), evidence }) }))
    .with({ kind: "gone" }, ({ reason }): ReservationLiveness =>
      Object.freeze({ kind: "gone", reason: claimantGone(reason) }))
    .exhaustive();
}

/** Judge one held reservation. Total. */
export function judgeReservationLiveness(
  reservation: HeldReservation,
  graph: GraphAgentObservation,
  nowMs: number,
): ReservationLiveness {
  const [firstClaim, ...moreClaims] = graph.claims.filter((claim) => claim.authorityDigest === reservation.authorityDigest);
  if (firstClaim !== undefined) return judgeClaimed([firstClaim, ...moreClaims]);
  const remainingMs = RESERVATION_START_WINDOW_MS - (nowMs - Date.parse(reservation.reservedAt));
  if (remainingMs > 0) {
    return Object.freeze({ kind: "unknown", why: Object.freeze({ kind: "awaiting-start", remainingMs }) });
  }
  const unattributed = graph.agents.filter((agent) =>
    agent.liveness.kind !== "gone" &&
    mayImplement(agent.agentType) &&
    !graph.claims.some((claim) => sameAgent(claim, agent)));
  return unattributed.length > 0
    ? Object.freeze({ kind: "unknown", why: Object.freeze({ kind: "unattributed-agents", agents: Object.freeze(unattributed) }) })
    : Object.freeze({ kind: "gone", reason: "unclaimed" });
}

/** The liveness of every reservation the graph holds, by Task id, in `executing_tasks` order. */
export function reservationLivenessByTask(
  state: TaskGraph,
  graph: GraphAgentObservation,
  nowMs: number,
): ReadonlyMap<string, ReservationLiveness> {
  return new Map((state.executing_tasks ?? []).flatMap((taskId): readonly [string, ReservationLiveness][] => {
    const authority = state.tasks.find((task) => task.id === taskId)?.active_implementation_attempt;
    return authority === undefined ? [] : [[taskId, judgeReservationLiveness(authority, graph, nowMs)]];
  }));
}

/**
 * The judged reservations whose agent is proven gone, with the reason each is
 * reclaimed. A completed Task is never re-executed, so its reservation is
 * never reclaimed here.
 */
export function reclaimableFrom(
  state: TaskGraph,
  liveness: ReadonlyMap<string, ReservationLiveness>,
): ReadonlyMap<string, ReclaimReason> {
  const completed = new Set(state.tasks.filter((task) => task.status === "completed").map((task) => task.id));
  return new Map([...liveness].flatMap(([taskId, judged]) =>
    judged.kind === "gone" && !completed.has(taskId) ? [[taskId, judged.reason] as const] : []));
}

/** The reservations the graph holds whose agent is proven gone, with the reason each is reclaimed. */
export const reclaimableReservations = (
  state: TaskGraph,
  graph: GraphAgentObservation,
  nowMs: number,
): ReadonlyMap<string, ReclaimReason> => reclaimableFrom(state, reservationLivenessByTask(state, graph, nowMs));

const minutes = (ms: number): string => `${Math.max(1, Math.ceil(ms / 60_000))}m`;

/** One phrase naming why a reservation is held or reclaimable, for status. */
export function describeReservationLiveness(liveness: ReservationLiveness): string {
  return match(liveness)
    .with({ kind: "live" }, ({ agent, evidence }) =>
      `agent ${agent.agentId} is ${describeAgentLiveness({ kind: "live", evidence })}`)
    .with({ kind: "gone" }, ({ reason }) => `reclaimable (${reason})`)
    .with({ kind: "unknown", why: { kind: "awaiting-start" } }, ({ why }) =>
      `awaiting its agent's start (reclaimable as unclaimed in ${minutes(why.remainingMs)} if none claims it)`)
    .with({ kind: "unknown", why: { kind: "claimant-unknown" } }, ({ why }) =>
      `agent ${why.agent.agentId} is ${describeAgentLiveness({ kind: "unknown", evidence: why.evidence })}`)
    .with({ kind: "unknown", why: { kind: "unattributed-agents" } }, ({ why }) =>
      `unclaimed, but ${why.agents.map(({ agentId, liveness }) => `${agentId} (${describeAgentLiveness(liveness)})`).join(", ")} may be serving it`)
    .exhaustive();
}
