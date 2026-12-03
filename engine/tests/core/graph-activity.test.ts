/**
 * Graph Activity (ADR-0123, loom#227): one observation of a TaskGraph's
 * rosters decides whether a quiescent operation may run and names what holds
 * the graph, so a refusal and its explanation can never disagree. Each holder
 * is named with the remedy that is true of it: a live agent is waited for, an
 * agent of unknown liveness is released by its session's silence, and evidence
 * that cannot be judged at all is repaired, never promised a release.
 */
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { graphActivityOf, type GraphRosterObservation } from "../../src/core/graph-activity";
import type { GraphAgent, UnjudgeableEvidence } from "../../src/core/reservation-liveness";
import type { AgentLiveness } from "../../src/core/roster-liveness";
import { FIXTURE_AGENT, FIXTURE_SESSION, IMPLEMENTER, SIBLING_AGENT, fixtureAgent } from "../fixtures/graph-agents";
import type { SessionId } from "../../src/machine/evidence";

const rosterFileOf = (session: SessionId): string => `/tmp/claude-subagents/${session}.active`;
const ROSTER = rosterFileOf(FIXTURE_SESSION);
const LIVE: AgentLiveness = { kind: "live", evidence: { kind: "host-running", pid: 7, reuseGuarded: true } };
const UNRECOGNISED: AgentLiveness = { kind: "unknown", evidence: { kind: "unrecognised-harness", silence: { kind: "silent", ms: 312_000 } } };
const HEARTBEAT_UNREADABLE: AgentLiveness = {
  kind: "unknown", evidence: { kind: "unrecognised-harness", silence: { kind: "unobservable", reason: "EACCES" } },
};
const GONE: AgentLiveness = { kind: "gone", reason: "host-exited" };
const UNREADABLE_ROSTER: UnjudgeableEvidence = { kind: "roster", path: "/tmp/claude-subagents/broken.active", reason: "ELOOP" };
const BAD_SIDECAR: UnjudgeableEvidence = {
  kind: "sidecar", path: "/tmp/claude-subagents/x.zz.implementation-attempt.json", reason: "it has no valid session/agent key",
};

const agent = (liveness: AgentLiveness, agentId = FIXTURE_AGENT): GraphAgent =>
  ({ sessionId: FIXTURE_SESSION, agentId, agentType: IMPLEMENTER, liveness });
const observed = (agents: readonly GraphAgent[], unjudgeable: readonly UnjudgeableEvidence[] = []): GraphRosterObservation =>
  ({ kind: "observed", agents, unjudgeable });
const activity = (observation: GraphRosterObservation) => graphActivityOf(observation, rosterFileOf);

describe("graphActivityOf", () => {
  it("is quiescent when every agent on the graph is proven gone and nothing is unjudgeable", () => {
    expect(activity(observed([]))).toEqual({ kind: "quiescent" });
    expect(activity(observed([agent(GONE)]))).toEqual({ kind: "quiescent" });
  });

  it("names a live holder and its roster file, promising nothing", () => {
    expect(activity(observed([agent(LIVE), agent(GONE, SIBLING_AGENT)]))).toEqual({
      kind: "held",
      holders: `held by ${FIXTURE_AGENT} of ${FIXTURE_SESSION}: live (host process 7 is running) (roster ${ROSTER})`,
    });
  });

  it("names an unknown holder with the silence that will release it", () => {
    expect(activity(observed([agent(UNRECOGNISED)]))).toEqual({
      kind: "held",
      holders: `held by ${FIXTURE_AGENT} of ${FIXTURE_SESSION}: unknown (no harness evidence; session silent 312s) (roster ${ROSTER}); ` +
        "an entry of unknown liveness is released once its session has been silent for an hour",
    });
  });

  it("never promises a release no clock will bring: an unreadable heartbeat, roster or sidecar is repaired", () => {
    for (const observation of [observed([agent(HEARTBEAT_UNREADABLE)]), observed([], [UNREADABLE_ROSTER]), observed([], [BAD_SIDECAR])]) {
      const judged = activity(observation);
      expect(judged.kind).toBe("held");
      expect(judged.kind === "held" ? judged.holders : "").not.toMatch(/released once/u);
    }
    expect(activity(observed([], [UNREADABLE_ROSTER, BAD_SIDECAR]))).toEqual({
      kind: "held",
      holders: "roster /tmp/claude-subagents/broken.active cannot be judged (ELOOP); repair or remove it; " +
        "sidecar /tmp/claude-subagents/x.zz.implementation-attempt.json cannot be judged (it has no valid session/agent key); repair or remove it",
    });
  });

  it("holds the graph, fail closed, when the rosters cannot be observed at all", () => {
    expect(activity({ kind: "unavailable", reason: "cannot read /tmp/claude-subagents (EACCES)" })).toEqual({
      kind: "held",
      holders: "the rosters cannot be judged: cannot read /tmp/claude-subagents (EACCES)",
    });
  });

  it("is held exactly when some agent is not proven gone or some evidence is unjudgeable", () => {
    const anyLiveness = fc.constantFrom(LIVE, UNRECOGNISED, HEARTBEAT_UNREADABLE, GONE);
    const anyAgent = fc.record({
      sessionId: fc.constant(FIXTURE_SESSION),
      agentId: fc.constantFrom(FIXTURE_AGENT, SIBLING_AGENT, fixtureAgent("call_chatcmpl-1")),
      agentType: fc.constant(IMPLEMENTER),
      liveness: anyLiveness,
    });
    fc.assert(fc.property(
      fc.array(anyAgent, { maxLength: 4 }),
      fc.array(fc.constantFrom(UNREADABLE_ROSTER, BAD_SIDECAR), { maxLength: 2 }),
      (agents, unjudgeable) => {
        const held = agents.some(({ liveness }) => liveness.kind !== "gone") || unjudgeable.length > 0;
        expect(activity(observed(agents, unjudgeable)).kind).toBe(held ? "held" : "quiescent");
      },
    ));
  });
});
