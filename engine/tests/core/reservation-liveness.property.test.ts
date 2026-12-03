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
  judgeReservationLiveness,
  reclaimableReservations,
  type GraphAgent,
  type GraphAgentObservation,
  type ReservationClaim,
  type ReservationLiveness,
} from "../../src/core/reservation-liveness";
import type { AgentLiveness } from "../../src/core/roster-liveness";
import { RECLAIM_REASONS, reclaimFailureKinds, recordedReclaimOf } from "../../src/core/reclaim-reason";
import { graphFixture, taskFixture } from "../fixtures/task-lifecycle";
import { createImplementationAttemptAuthority, parseIsoInstant, parseReservationId } from "../../src/core/implementation-completion";
import type { TaskGraph } from "../../src/types";

const NOW = Date.parse("2026-11-30T09:00:00.000Z");
const WINDOW = RESERVATION_START_WINDOW_MS;
const DIGEST = "d".repeat(64);
const OTHER_DIGEST = "e".repeat(64);
const SESSION = "11111111-2222-3333-4444-555555555555";
const reservedAgo = (ms: number) => ({ authorityDigest: DIGEST, reservedAt: new Date(NOW - ms).toISOString() });

const LIVE: AgentLiveness = { kind: "live", evidence: { kind: "transcript-active", idleMs: 30_000 } };
const HOST_LIVE: AgentLiveness = { kind: "live", evidence: { kind: "host-running", pid: 77 } };
const UNKNOWN: AgentLiveness = { kind: "unknown", evidence: { kind: "transcript-unreadable", silentMs: 0 } };
const ABORTED: AgentLiveness = { kind: "gone", reason: "aborted" };
const HOST_EXITED: AgentLiveness = { kind: "gone", reason: "host-exited" };

const agent = (agentId: string, liveness: AgentLiveness, agentType: string | null = "code-implementer-agent"): GraphAgent =>
  ({ sessionId: SESSION, agentId, agentType, liveness });
const claim = (agentId: string, liveness: AgentLiveness, authorityDigest = DIGEST): ReservationClaim =>
  ({ sessionId: SESSION, agentId, authorityDigest, liveness });
const graph = (agents: readonly GraphAgent[], claims: readonly ReservationClaim[] = []): GraphAgentObservation => ({ agents, claims });
const judge = (ageMs: number, observed: GraphAgentObservation): ReservationLiveness =>
  judgeReservationLiveness(reservedAgo(ageMs), observed, NOW);

describe("judgeReservationLiveness — the loom#301 cases", () => {
  it("holds a long-running live agent's reservation however old, even when no roster scan finds it", () => {
    // The claimant's sidecar names this exact authority and its transcript was
    // written moments ago; the graph-wide roster scan found nobody serving it.
    // The pre-ADR-0123 rule saw "no subagent active" and a 45-minute-old
    // reservation and reclaimed it.
    expect(judge(45 * 60_000, graph([], [claim("a0123456789abcdef", LIVE)]))).toEqual({
      kind: "live",
      agent: { sessionId: SESSION, agentId: "a0123456789abcdef" },
      evidence: { kind: "transcript-active", idleMs: 30_000 },
    });
  });

  it("reclaims an aborted claimant at once, while a sibling implementer is still live", () => {
    // T37 and T86 in Wave 14: an API error ended both agents. The old rule
    // waited out its fixed window, and any live sibling held it longer.
    const observed = graph(
      [agent("a0123456789abcdef", ABORTED), agent("afedcba9876543210", LIVE)],
      [claim("a0123456789abcdef", ABORTED), claim("afedcba9876543210", LIVE, OTHER_DIGEST)],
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
    const pending = agent("a0123456789abcdef", LIVE);
    expect(judge(WINDOW * 6, graph([pending]))).toEqual({
      kind: "unknown",
      why: { kind: "unattributed-agents", agents: [pending] },
    });
  });

  it("does not let a reviewer, or an implementer bound to another reservation, hold an unclaimed one", () => {
    const observed = graph(
      [agent("a0123456789abcdef", LIVE, "code-reviewer"), agent("afedcba9876543210", LIVE)],
      [claim("afedcba9876543210", LIVE, OTHER_DIGEST)],
    );
    expect(judge(WINDOW, observed)).toEqual({ kind: "gone", reason: "unclaimed" });
  });

  it("holds an unclaimed reservation behind a live Pi host and releases it once the host exits", () => {
    // Pi children carry no claim; the host column of their roster entries does.
    expect(judge(WINDOW * 6, graph([agent("call_chatcmpl-1", HOST_LIVE, null)])).kind).toBe("unknown");
    expect(judge(WINDOW * 6, graph([agent("call_chatcmpl-1", HOST_EXITED, null)]))).toEqual({ kind: "gone", reason: "unclaimed" });
  });

  it("holds behind an unknown claimant, and releases with the claimant's own reason once it is gone", () => {
    expect(judge(WINDOW * 6, graph([], [claim("a0123456789abcdef", UNKNOWN)])).kind).toBe("unknown");
    expect(judge(0, graph([], [claim("a0123456789abcdef", { kind: "gone", reason: "silent" })])))
      .toEqual({ kind: "gone", reason: "agent-silent" });
  });
});

describe("reclaimableReservations", () => {
  const authorityOf = (taskId: string, reservedAt: string) => {
    const instant = parseIsoInstant(reservedAt);
    const reservation = parseReservationId(`reservation-${taskId}`);
    if (!instant.ok || !reservation.ok) throw new Error("fixture");
    const authority = createImplementationAttemptAuthority({
      taskId, wave: 1, semanticAttempt: 1, reservationId: reservation.value, headSha: "1".repeat(40),
      reservedAt: instant.value, taskScopeBaseline: [], dirtySetBaseline: [],
    });
    if (!authority.ok) throw new Error(authority.error.errors.join("; "));
    return authority.value;
  };
  const held = (taskId: string, ageMs: number, status: "pending" | "completed" = "pending") => {
    const authority = authorityOf(taskId, new Date(NOW - ageMs).toISOString());
    return {
      authority,
      task: taskFixture({
        id: taskId, description: taskId, agent: "code-implementer-agent", wave: 1, status, depends_on: [],
        file_list: [`src/${taskId}.ts`], active_implementation_attempt: authority, reserved_at: authority.reservedAt,
      }),
    };
  };

  it("names each reclaimable reservation with its reason, and only those", () => {
    const young = held("T1", 60_000);
    const stranded = held("T2", WINDOW * 2);
    const aborted = held("T3", 60_000);
    const state: TaskGraph = { ...graphFixture([young.task, stranded.task, aborted.task]), executing_tasks: ["T1", "T2", "T3"] };
    const observed = graph([], [claim("a0123456789abcdef", ABORTED, aborted.authority.authorityDigest)]);
    expect([...reclaimableReservations(state, observed, NOW)]).toEqual([["T2", "unclaimed"], ["T3", "agent-aborted"]]);
  });

  it("never reclaims a completed Task's reservation", () => {
    const done = held("T1", WINDOW * 2, "completed");
    const state: TaskGraph = { ...graphFixture([done.task]), executing_tasks: ["T1"] };
    expect(reclaimableReservations(state, NO_GRAPH_AGENTS, NOW).size).toBe(0);
  });
});

const anyLiveness: fc.Arbitrary<AgentLiveness> = fc.constantFrom<AgentLiveness>(
  LIVE, HOST_LIVE, UNKNOWN, ABORTED, HOST_EXITED,
  { kind: "gone", reason: "stopped" },
  { kind: "unknown", evidence: { kind: "starting", enrolledForMs: 1 } },
);
const anyType = fc.constantFrom<string | null>(null, "code-implementer-agent", "distill-agent", "code-reviewer", "spec-check-invoker");
const anyId = fc.constantFrom("a0123456789abcdef", "afedcba9876543210", "a1111111111111111", "call_chatcmpl-1", "pi-grant-2");
const anyAgent: fc.Arbitrary<GraphAgent> = fc.record({ sessionId: fc.constant(SESSION), agentId: anyId, agentType: anyType, liveness: anyLiveness });
const anyClaim: fc.Arbitrary<ReservationClaim> = fc.record({
  sessionId: fc.constant(SESSION), agentId: anyId, authorityDigest: fc.constantFrom(DIGEST, OTHER_DIGEST), liveness: anyLiveness,
});
const anyGraph: fc.Arbitrary<GraphAgentObservation> = fc.record({
  agents: fc.array(anyAgent, { maxLength: 4 }),
  claims: fc.array(anyClaim, { maxLength: 3 }),
});
const anyAge = fc.nat({ max: WINDOW * 12 });

describe("judgeReservationLiveness — properties", () => {
  it("a live claimant holds its reservation whatever its age and whatever else the graph shows", () => {
    fc.assert(fc.property(anyGraph, anyAge, (observed, ageMs) => {
      const withLive = { ...observed, claims: [...observed.claims, claim("a9999999999999999", LIVE)] };
      expect(judge(ageMs, withLive).kind).toBe("live");
    }));
  });

  it("a reservation is reclaimed only when it has a gone claimant and no other, or no claimant at all", () => {
    fc.assert(fc.property(anyGraph, anyAge, (observed, ageMs) => {
      const judged = judge(ageMs, observed);
      fc.pre(judged.kind === "gone");
      const claims = observed.claims.filter((candidate) => candidate.authorityDigest === DIGEST);
      expect(claims.every((candidate) => candidate.liveness.kind === "gone")).toBe(true);
      if (claims.length === 0) expect(judged).toEqual({ kind: "gone", reason: "unclaimed" });
    }));
  });

  it("no reservation is reclaimed by age alone: an unclaimed one inside its start window is held", () => {
    fc.assert(fc.property(anyGraph, fc.nat({ max: WINDOW - 1 }), (observed, ageMs) => {
      const unclaimed = { ...observed, claims: observed.claims.filter((candidate) => candidate.authorityDigest !== DIGEST) };
      expect(judge(ageMs, unclaimed).kind).toBe("unknown");
    }));
  });

  it("another live implementation-capable agent never makes a held unclaimed reservation reclaimable", () => {
    fc.assert(fc.property(anyGraph, anyAge, anyType, (observed, ageMs, agentType) => {
      const unclaimed = { ...observed, claims: observed.claims.filter((candidate) => candidate.authorityDigest !== DIGEST) };
      fc.pre(judge(ageMs, unclaimed).kind !== "gone");
      const more = { ...unclaimed, agents: [...unclaimed.agents, agent("aaaaaaaaaaaaaaaa0", LIVE, agentType)] };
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
