/**
 * Reservation Liveness (loom#301, ADR-0123): a held implementation reservation
 * is reclaimed only once the agent serving it is proven gone, and every reclaim
 * names why.
 *
 * The loom#301 run reclaimed 13 reservations through one rule: no subagent
 * anywhere on the graph and a reservation older than a fixed 10 minutes. That
 * rule could not tell a long-running live agent missing from the roster scan
 * from a dead one, held a provably dead agent's reservation while any sibling
 * worked, and recorded no reason.
 */
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import {
  NO_GRAPH_AGENTS,
  RESERVATION_START_WINDOW_MS,
  describeReservationLiveness,
  judgeReservationLiveness,
  reclaimableFrom,
  reservationLivenessByTask,
  type GraphAgent,
  type GraphAgentObservation,
  type GraphAgentsObservation,
  type ReservationClaim,
  type ReservationLiveness,
  type UnjudgeableEvidence,
} from "../../src/core/reservation-liveness";
import type { AgentLiveness } from "../../src/core/roster-liveness";
import { RECLAIM_REASONS, reclaimFailureKinds, recordedReclaimOf } from "../../src/core/reclaim-reason";
import { graphFixture, taskFixture } from "../fixtures/task-lifecycle";
import {
  FIXTURE_AGENT,
  FIXTURE_SESSION,
  IMPLEMENTER,
  SIBLING_AGENT,
  fixtureAgent,
  fixtureAgentType,
  graphObservedAt,
  heldAuthority,
  heldReservation,
} from "../fixtures/graph-agents";
import type { AgentType } from "../../src/machine/evidence";
import type { TaskGraph } from "../../src/types";

const NOW = Date.parse("2026-11-30T09:00:00.000Z");
const WINDOW = RESERVATION_START_WINDOW_MS;
const iso = (ms: number): string => new Date(ms).toISOString();
const HELD = heldAuthority("T1", iso(NOW));
const OTHER = heldAuthority("T9", iso(NOW));
const reservedAgo = (ms: number) => ({ authorityDigest: HELD.authorityDigest, reservedAt: heldAuthority("T1", iso(NOW - ms)).reservedAt });

const LIVE: AgentLiveness = { kind: "live", evidence: { kind: "transcript-active", idleMs: 30_000 } };
const HOST_LIVE: AgentLiveness = { kind: "live", evidence: { kind: "host-running", pid: 77, reuseGuarded: true } };
const UNKNOWN: AgentLiveness = { kind: "unknown", evidence: { kind: "transcript-unreadable", silence: { kind: "silent", ms: 0 } } };
const ABORTED: AgentLiveness = { kind: "gone", reason: "aborted" };
const HOST_EXITED: AgentLiveness = { kind: "gone", reason: "host-exited" };
const REVIEWER = fixtureAgentType("code-reviewer");
const PI_ROW = fixtureAgent("call_chatcmpl-1");
const UNREADABLE_ROSTER: UnjudgeableEvidence = { kind: "roster", path: "/tmp/claude-subagents/s.active", reason: "EIO: i/o error" };

const agent = (agentId = FIXTURE_AGENT, liveness: AgentLiveness = LIVE, agentType: AgentType | null = IMPLEMENTER): GraphAgent =>
  ({ sessionId: FIXTURE_SESSION, agentId, agentType, liveness });
const claim = (agentId = FIXTURE_AGENT, liveness: AgentLiveness = LIVE, authorityDigest = HELD.authorityDigest): ReservationClaim =>
  ({ sessionId: FIXTURE_SESSION, agentId, authorityDigest, liveness });
const graph = (
  agents: readonly GraphAgent[],
  claims: readonly ReservationClaim[] = [],
  unjudgeable: readonly UnjudgeableEvidence[] = [],
): GraphAgentObservation => ({ agents, claims, unjudgeable });
const judge = (ageMs: number, observed: GraphAgentObservation): ReservationLiveness =>
  judgeReservationLiveness(reservedAgo(ageMs), graphObservedAt(NOW, observed));

describe("judgeReservationLiveness — the loom#301 cases", () => {
  it("holds a long-running live agent's reservation however old, even when no roster scan finds it", () => {
    // The claimant's sidecar names this exact authority and its transcript was
    // written moments ago; the graph-wide roster scan found nobody serving it.
    // The pre-ADR-0123 rule saw "no subagent active" and a 45-minute-old
    // reservation and reclaimed it.
    expect(judge(45 * 60_000, graph([], [claim()]))).toEqual({
      kind: "live",
      agent: { sessionId: FIXTURE_SESSION, agentId: FIXTURE_AGENT },
      evidence: { kind: "transcript-active", idleMs: 30_000 },
    });
  });

  it("reclaims an aborted claimant at once, while a sibling implementer is still live", () => {
    // T37 and T86 in Wave 14: an API error ended both agents. The old rule
    // waited out its fixed window, and any live sibling held it longer.
    const observed = graph(
      [agent(FIXTURE_AGENT, ABORTED), agent(SIBLING_AGENT, LIVE)],
      [claim(FIXTURE_AGENT, ABORTED), claim(SIBLING_AGENT, LIVE, OTHER.authorityDigest)],
    );
    expect(judge(60_000, observed)).toEqual({ kind: "gone", reason: "agent-aborted" });
  });

  it("reclaims a reservation stranded by a spawn refused after admission once its start window passes", () => {
    // W1 and W4: the harness refused the Agent call after the registration hook
    // reserved the Tasks, so no agent ever started.
    expect(judge(WINDOW - 1, NO_GRAPH_AGENTS).kind).toBe("unknown");
    expect(judge(WINDOW, NO_GRAPH_AGENTS)).toEqual({ kind: "gone", reason: "unclaimed" });
  });

  it("holds an unclaimed reservation while an implementer with a pending binding may be serving it", () => {
    const pending = agent();
    expect(judge(WINDOW * 6, graph([pending]))).toEqual({
      kind: "unknown",
      why: { kind: "unattributed", agents: [pending], unjudgeable: [] },
    });
  });

  it("does not let a reviewer, or an implementer bound to another reservation, hold an unclaimed one", () => {
    const observed = graph(
      [agent(FIXTURE_AGENT, LIVE, REVIEWER), agent(SIBLING_AGENT, LIVE)],
      [claim(SIBLING_AGENT, LIVE, OTHER.authorityDigest)],
    );
    expect(judge(WINDOW, observed)).toEqual({ kind: "gone", reason: "unclaimed" });
  });

  it("holds an unclaimed reservation behind a live Pi host and releases it once the host exits", () => {
    // Pi children carry no claim; the host column of their roster entries does.
    expect(judge(WINDOW * 6, graph([agent(PI_ROW, HOST_LIVE, null)])).kind).toBe("unknown");
    expect(judge(WINDOW * 6, graph([agent(PI_ROW, HOST_EXITED, null)]))).toEqual({ kind: "gone", reason: "unclaimed" });
  });

  it("holds behind an unknown claimant, and releases with the claimant's own reason once it is gone", () => {
    expect(judge(WINDOW * 6, graph([], [claim(FIXTURE_AGENT, UNKNOWN)])).kind).toBe("unknown");
    expect(judge(0, graph([], [claim(FIXTURE_AGENT, { kind: "gone", reason: "silent" })])))
      .toEqual({ kind: "gone", reason: "agent-silent" });
  });
});

describe("judgeReservationLiveness — evidence it cannot judge fails closed", () => {
  it("holds an unclaimed reservation behind a roster or sidecar it cannot read, naming the repair", () => {
    const judged = judge(WINDOW * 100, graph([], [], [UNREADABLE_ROSTER]));
    expect(judged).toEqual({ kind: "unknown", why: { kind: "unattributed", agents: [], unjudgeable: [UNREADABLE_ROSTER] } });
    expect(describeReservationLiveness(judged)).toBe(
      "unclaimed, but roster /tmp/claude-subagents/s.active cannot be judged (EIO: i/o error); repair or remove it",
    );
  });

  it("never promises an unjudgeable holder releases itself", () => {
    expect(describeReservationLiveness(judge(WINDOW * 100, graph([], [], [UNREADABLE_ROSTER])))).not.toMatch(/silent|hour|released/u);
  });

  it("does not let unjudgeable evidence hold a claimed reservation: the claimant decides", () => {
    expect(judge(0, graph([], [claim(FIXTURE_AGENT, ABORTED)], [UNREADABLE_ROSTER]))).toEqual({ kind: "gone", reason: "agent-aborted" });
  });
});

describe("judgeReservationLiveness — one clock", () => {
  it("judges at the instant the graph was observed, never at a later one", () => {
    const reservation = { authorityDigest: HELD.authorityDigest, reservedAt: HELD.reservedAt };
    expect(judgeReservationLiveness(reservation, graphObservedAt(NOW + WINDOW - 1)).kind).toBe("unknown");
    expect(judgeReservationLiveness(reservation, graphObservedAt(NOW + WINDOW))).toEqual({ kind: "gone", reason: "unclaimed" });
  });
});

describe("reservationLivenessByTask and reclaimableFrom", () => {
  const held = (taskId: string, ageMs: number, status: "pending" | "completed" = "pending") =>
    taskFixture({
      id: taskId, description: taskId, agent: "code-implementer-agent", wave: 1, status, depends_on: [],
      file_list: [`src/${taskId}.ts`], ...heldReservation(taskId, iso(NOW - ageMs)),
    });
  const reclaimable = (state: TaskGraph, observation: GraphAgentsObservation) =>
    [...reclaimableFrom(state, reservationLivenessByTask(state, observation))];

  it("names each reclaimable reservation with its reason, and only those", () => {
    const aborted = held("T3", 60_000);
    const state: TaskGraph = { ...graphFixture([held("T1", 60_000), held("T2", WINDOW * 2), aborted]), executing_tasks: ["T1", "T2", "T3"] };
    const observed = graph([], [claim(FIXTURE_AGENT, ABORTED, aborted.active_implementation_attempt!.authorityDigest)]);
    expect(reclaimable(state, graphObservedAt(NOW, observed))).toEqual([["T2", "unclaimed"], ["T3", "agent-aborted"]]);
  });

  it("never reclaims a completed Task's reservation", () => {
    const state: TaskGraph = { ...graphFixture([held("T1", WINDOW * 2, "completed")]), executing_tasks: ["T1"] };
    expect(reclaimable(state, graphObservedAt(NOW))).toEqual([]);
  });

  it("holds every reservation when the graph's agents could not be observed, saying why", () => {
    const state: TaskGraph = { ...graphFixture([held("T1", WINDOW * 100)]), executing_tasks: ["T1"] };
    const judged = reservationLivenessByTask(state, { kind: "unavailable", reason: "cannot read /tmp/claude-subagents (EACCES)" });
    expect([...judged]).toEqual([["T1", { kind: "unknown", why: { kind: "unobserved", reason: "cannot read /tmp/claude-subagents (EACCES)" } }]]);
    expect(describeReservationLiveness(judged.get("T1")!))
      .toBe("its agent cannot be judged: the graph's agents could not be observed (cannot read /tmp/claude-subagents (EACCES))");
    expect(reclaimableFrom(state, judged).size).toBe(0);
  });
});

const anyLiveness: fc.Arbitrary<AgentLiveness> = fc.constantFrom<AgentLiveness>(
  LIVE, HOST_LIVE, UNKNOWN, ABORTED, HOST_EXITED,
  { kind: "gone", reason: "stopped" },
  { kind: "unknown", evidence: { kind: "starting", enrolledForMs: 1 } },
);
const anyType = fc.constantFrom<AgentType | null>(null, IMPLEMENTER, fixtureAgentType("distill-agent"), REVIEWER, fixtureAgentType("spec-check-invoker"));
const anyId = fc.constantFrom(FIXTURE_AGENT, SIBLING_AGENT, fixtureAgent("a1111111111111111"), PI_ROW, fixtureAgent("pi-grant-2"));
const anyAgent: fc.Arbitrary<GraphAgent> = fc.record({ sessionId: fc.constant(FIXTURE_SESSION), agentId: anyId, agentType: anyType, liveness: anyLiveness });
const anyClaim: fc.Arbitrary<ReservationClaim> = fc.record({
  sessionId: fc.constant(FIXTURE_SESSION), agentId: anyId, authorityDigest: fc.constantFrom(HELD.authorityDigest, OTHER.authorityDigest), liveness: anyLiveness,
});
const anyGraph: fc.Arbitrary<GraphAgentObservation> = fc.record({
  agents: fc.array(anyAgent, { maxLength: 4 }),
  claims: fc.array(anyClaim, { maxLength: 3 }),
  unjudgeable: fc.array(fc.constant(UNREADABLE_ROSTER), { maxLength: 1 }),
});
const anyAge = fc.nat({ max: WINDOW * 12 });
const withoutHeldClaims = (observed: GraphAgentObservation): GraphAgentObservation =>
  ({ ...observed, claims: observed.claims.filter((candidate) => candidate.authorityDigest !== HELD.authorityDigest) });

describe("judgeReservationLiveness — properties", () => {
  it("a live claimant holds its reservation whatever its age and whatever else the graph shows", () => {
    fc.assert(fc.property(anyGraph, anyAge, (observed, ageMs) => {
      const withLive = { ...observed, claims: [...observed.claims, claim(fixtureAgent("a9999999999999999"), LIVE)] };
      expect(judge(ageMs, withLive).kind).toBe("live");
    }));
  });

  it("a reservation is reclaimed only when it has a gone claimant and no other, or no claimant at all", () => {
    fc.assert(fc.property(anyGraph, anyAge, (observed, ageMs) => {
      const judged = judge(ageMs, observed);
      fc.pre(judged.kind === "gone");
      const claims = observed.claims.filter((candidate) => candidate.authorityDigest === HELD.authorityDigest);
      expect(claims.every((candidate) => candidate.liveness.kind === "gone")).toBe(true);
      if (claims.length === 0) expect(judged).toEqual({ kind: "gone", reason: "unclaimed" });
    }));
  });

  it("no reservation is reclaimed by age alone: an unclaimed one inside its start window is held", () => {
    fc.assert(fc.property(anyGraph, fc.nat({ max: WINDOW - 1 }), (observed, ageMs) => {
      expect(judge(ageMs, withoutHeldClaims(observed)).kind).toBe("unknown");
    }));
  });

  it("an unclaimed reservation is never reclaimed while unjudgeable evidence may name its agent", () => {
    fc.assert(fc.property(anyGraph, anyAge, (observed, ageMs) => {
      expect(judge(ageMs, { ...withoutHeldClaims(observed), unjudgeable: [UNREADABLE_ROSTER] }).kind).not.toBe("gone");
    }));
  });

  it("another live implementation-capable agent never makes a held unclaimed reservation reclaimable", () => {
    fc.assert(fc.property(anyGraph, anyAge, anyType, (observed, ageMs, agentType) => {
      const unclaimed = withoutHeldClaims(observed);
      fc.pre(judge(ageMs, unclaimed).kind !== "gone");
      const more = { ...unclaimed, agents: [...unclaimed.agents, agent(fixtureAgent("aaaaaaaaaaaaaaaa0"), LIVE, agentType)] };
      expect(judge(ageMs, more).kind).not.toBe("gone");
    }));
  });

  it("time only moves a reservation toward reclaim: reclaimable now stays reclaimable later", () => {
    fc.assert(fc.property(anyGraph, anyAge, fc.nat({ max: WINDOW * 12 }), (observed, ageMs, laterMs) => {
      const now = judge(ageMs, observed);
      fc.pre(now.kind === "gone");
      expect(judge(ageMs + laterMs, observed)).toEqual(now);
    }));
  });
});

describe("the reclaim receipt codec", () => {
  it("round-trips every reason through sorted, distinct failure kinds", () => {
    for (const reason of RECLAIM_REASONS) {
      const kinds = reclaimFailureKinds(reason);
      expect([...kinds]).toEqual([...new Set(kinds)].sort());
      expect(recordedReclaimOf(kinds)).toBe(reason);
    }
  });

  it("reads a receipt from before reasons were recorded as unrecorded, and a non-reclaim as none", () => {
    expect(recordedReclaimOf(["reservation-reclaimed"])).toBe("unrecorded");
    expect(recordedReclaimOf(["reclaim-reason:bogus", "reservation-reclaimed"])).toBe("unrecorded");
    expect(recordedReclaimOf(["implementation-observation-unavailable"])).toBeNull();
  });
});
