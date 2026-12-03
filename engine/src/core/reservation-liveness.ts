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
 *   implementation-capable agent of the graph is live or unknown, or some
 *   roster or sidecar of the graph cannot be judged at all (it may name the
 *   agent serving it), and is reclaimed as `unclaimed` once none is;
 * - when the graph's agents could not be observed at all, every reservation
 *   is held, and says why.
 * No reservation is reclaimed by age alone, and none is held by an agent
 * proven gone. An unknown agent holds only until its own silence is measured
 * past the horizon (`roster-liveness.ts`). Evidence that cannot be read at
 * all (an unreadable roster, a sidecar with no valid key, a session heartbeat
 * that cannot be read) holds until it is repaired: failing closed, it is
 * never promised a release no clock will bring.
 *
 * Every judgment is made at the instant its observation was taken
 * (`observedAtMs`), the one clock of a dispatch.
 *
 * Pure.
 */

import { match } from "ts-pattern";
import type { TaskGraph } from "../types";
import type { AgentId, AgentType, SessionId } from "../machine/evidence";
import { isImplementationAgent } from "./agent-catalog-projections";
import type { ImplementationAttemptAuthority, ImplementationAuthorityDigest } from "./implementation-completion";
import { claimantGone, type JudgedReclaim } from "./reclaim-reason";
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
export type AgentRef = Readonly<{ sessionId: SessionId; agentId: AgentId }>;

/** One roster entry serving the TaskGraph, judged. `agentType` is null when the entry records none (Pi's). */
export type GraphAgent = AgentRef & Readonly<{ agentType: AgentType | null; liveness: AgentLiveness }>;

/** An Implementation Binding found on disk: the agent holding one exact attempt authority, judged. */
export type ReservationClaim = AgentRef & Readonly<{ authorityDigest: ImplementationAuthorityDigest; liveness: AgentLiveness }>;

/**
 * A roster or Implementation Binding sidecar of the graph that exists but
 * cannot be judged: an unreadable roster, a roster named by no valid session,
 * a sidecar with no valid session and agent key. It may name the agent serving
 * an unclaimed reservation, so it holds every one until it is repaired.
 */
export type UnjudgeableEvidence = Readonly<{ kind: "roster" | "sidecar"; path: string; reason: string }>;

/** Every agent the shell found serving one TaskGraph, every Implementation Binding it found for that graph, and what it could not judge. */
export type GraphAgentObservation = Readonly<{
  agents: readonly GraphAgent[];
  claims: readonly ReservationClaim[];
  unjudgeable: readonly UnjudgeableEvidence[];
}>;

/** A graph no agent serves. */
export const NO_GRAPH_AGENTS: GraphAgentObservation = Object.freeze({
  agents: Object.freeze([]),
  claims: Object.freeze([]),
  unjudgeable: Object.freeze([]),
});

/** A graph's agents as observed at one instant: the clock every judgment of it uses. */
export type ObservedGraphAgents = Readonly<{ kind: "observed"; observedAtMs: number; graph: GraphAgentObservation }>;

/**
 * What the shell could observe of a graph's agents, and when. `unavailable`
 * (an unreadable roster directory or sidecar listing) judges nothing, so every
 * reservation is held on it.
 */
export type GraphAgentsObservation =
  | ObservedGraphAgents
  | Readonly<{ kind: "unavailable"; reason: string }>;

/** Why a held reservation cannot be judged yet. */
export type ReservationUnknown =
  | Readonly<{ kind: "awaiting-start"; remainingMs: number }>
  | Readonly<{ kind: "claimant-unknown"; agent: AgentRef; evidence: UnknownEvidence }>
  /** Unclaimed past its start window, and some agent or unjudgeable evidence of the graph may be serving it: at least one of the two is non-empty. */
  | Readonly<{ kind: "unattributed"; agents: readonly GraphAgent[]; unjudgeable: readonly UnjudgeableEvidence[] }>
  /** The graph's agents could not be observed at all. */
  | Readonly<{ kind: "unobserved"; reason: string }>;

/** What the engine can prove about the agent serving one reservation. Only `gone` is reclaimable. */
export type ReservationLiveness =
  | Readonly<{ kind: "live"; agent: AgentRef; evidence: LiveEvidence }>
  | Readonly<{ kind: "gone"; reason: JudgedReclaim }>
  | Readonly<{ kind: "unknown"; why: ReservationUnknown }>;

/** The two facts of a reservation the policy reads, exactly as its attempt authority carries them. */
export type HeldReservation = Pick<ImplementationAttemptAuthority, "authorityDigest" | "reservedAt">;

const sameAgent = (left: AgentRef, right: AgentRef): boolean =>
  left.sessionId === right.sessionId && left.agentId === right.agentId;

const refOf = ({ sessionId, agentId }: AgentRef): AgentRef => Object.freeze({ sessionId, agentId });

/** Whether an agent of this recorded type could be serving an implementation reservation. Untyped could. */
const mayImplement = (agentType: AgentType | null): boolean => agentType === null || isImplementationAgent(agentType);

/** How alive a judgment is: a claimed reservation follows its most alive claimant. */
const ALIVENESS = Object.freeze({ live: 0, unknown: 1, gone: 2 } as const satisfies Record<AgentLiveness["kind"], number>);

const unknownBecause = (why: ReservationUnknown): ReservationLiveness => Object.freeze({ kind: "unknown", why: Object.freeze(why) });

/** A claimed reservation's liveness: its most alive claimant's. */
function judgeClaimed(claims: readonly [ReservationClaim, ...ReservationClaim[]]): ReservationLiveness {
  const [first, ...rest] = claims;
  const claimant = rest.reduce((best, claim) =>
    ALIVENESS[claim.liveness.kind] < ALIVENESS[best.liveness.kind] ? claim : best, first);
  return match(claimant.liveness)
    .with({ kind: "live" }, ({ evidence }): ReservationLiveness =>
      Object.freeze({ kind: "live", agent: refOf(claimant), evidence }))
    .with({ kind: "unknown" }, ({ evidence }) => unknownBecause({ kind: "claimant-unknown", agent: refOf(claimant), evidence }))
    .with({ kind: "gone" }, ({ reason }): ReservationLiveness =>
      Object.freeze({ kind: "gone", reason: claimantGone(reason) }))
    .exhaustive();
}

/** Judge one held reservation at the instant its graph was observed. Total. */
export function judgeReservationLiveness(reservation: HeldReservation, observed: ObservedGraphAgents): ReservationLiveness {
  const { graph, observedAtMs } = observed;
  const [firstClaim, ...moreClaims] = graph.claims.filter((claim) => claim.authorityDigest === reservation.authorityDigest);
  if (firstClaim !== undefined) return judgeClaimed([firstClaim, ...moreClaims]);
  const remainingMs = RESERVATION_START_WINDOW_MS - (observedAtMs - Date.parse(reservation.reservedAt));
  if (remainingMs > 0) return unknownBecause({ kind: "awaiting-start", remainingMs });
  const agents = graph.agents.filter((agent) =>
    agent.liveness.kind !== "gone" &&
    mayImplement(agent.agentType) &&
    !graph.claims.some((claim) => sameAgent(claim, agent)));
  return agents.length > 0 || graph.unjudgeable.length > 0
    ? unknownBecause({ kind: "unattributed", agents: Object.freeze(agents), unjudgeable: graph.unjudgeable })
    : Object.freeze({ kind: "gone", reason: "unclaimed" });
}

/**
 * The liveness of every reservation the graph holds, by Task id, in
 * `executing_tasks` order. When the graph's agents could not be observed,
 * every reservation is held as `unobserved`, carrying why.
 */
export function reservationLivenessByTask(
  state: TaskGraph,
  observation: GraphAgentsObservation,
): ReadonlyMap<string, ReservationLiveness> {
  const judge = match(observation)
    .with({ kind: "observed" }, (observed) => (authority: HeldReservation) => judgeReservationLiveness(authority, observed))
    .with({ kind: "unavailable" }, ({ reason }) => () => unknownBecause({ kind: "unobserved", reason }))
    .exhaustive();
  return new Map((state.executing_tasks ?? []).flatMap((taskId): readonly [string, ReservationLiveness][] => {
    const authority = state.tasks.find((task) => task.id === taskId)?.active_implementation_attempt;
    return authority === undefined ? [] : [[taskId, judge(authority)]];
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
): ReadonlyMap<string, JudgedReclaim> {
  const completed = new Set(state.tasks.filter((task) => task.status === "completed").map((task) => task.id));
  return new Map([...liveness].flatMap(([taskId, judged]) =>
    judged.kind === "gone" && !completed.has(taskId) ? [[taskId, judged.reason] as const] : []));
}

/** One phrase naming evidence that cannot be judged, with the remedy that is true of it: repair. */
export const describeUnjudgeable = ({ kind, path, reason }: UnjudgeableEvidence): string =>
  `${kind} ${path} cannot be judged (${reason}); repair or remove it`;

const minutes = (ms: number): string => `${Math.max(1, Math.ceil(ms / 60_000))}m`;

function describeUnattributed(agents: readonly GraphAgent[], unjudgeable: readonly UnjudgeableEvidence[]): string {
  const serving = agents.length === 0
    ? []
    : [`${agents.map(({ agentId, liveness }) => `${agentId} (${describeAgentLiveness(liveness)})`).join(", ")} may be serving it`];
  return `unclaimed, but ${[...serving, ...unjudgeable.map(describeUnjudgeable)].join(", and ")}`;
}

/** One phrase naming why a reservation is held or reclaimable, for status and refusals. */
export function describeReservationLiveness(liveness: ReservationLiveness): string {
  return match(liveness)
    .with({ kind: "live" }, ({ agent, evidence }) =>
      `agent ${agent.agentId} is ${describeAgentLiveness({ kind: "live", evidence })}`)
    .with({ kind: "gone" }, ({ reason }) => `reclaimable (${reason})`)
    .with({ kind: "unknown", why: { kind: "awaiting-start" } }, ({ why }) =>
      `awaiting its agent's start (reclaimable as unclaimed in ${minutes(why.remainingMs)} if none claims it)`)
    .with({ kind: "unknown", why: { kind: "claimant-unknown" } }, ({ why }) =>
      `agent ${why.agent.agentId} is ${describeAgentLiveness({ kind: "unknown", evidence: why.evidence })}`)
    .with({ kind: "unknown", why: { kind: "unattributed" } }, ({ why }) => describeUnattributed(why.agents, why.unjudgeable))
    .with({ kind: "unknown", why: { kind: "unobserved" } }, ({ why }) =>
      `its agent cannot be judged: the graph's agents could not be observed (${why.reason})`)
    .exhaustive();
}
