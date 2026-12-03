/**
 * Graph Activity (ADR-0123, loom#227): whether a TaskGraph is quiescent, and
 * if not, what holds it, both decided from ONE observation of the graph's
 * rosters. A quiescent operation's refusal and its explanation therefore can
 * never disagree: a second look could find a different roster.
 *
 * The graph is held by every roster entry not proven gone, by every roster or
 * sidecar that cannot be judged at all, and by rosters that could not be
 * observed. Each holder is named with the remedy that is true of it: a live
 * agent is waited for; an agent of unknown liveness whose session silence is
 * measured is released once that silence passes the horizon; evidence that
 * cannot be read is repaired, never promised a release no clock will bring.
 *
 * Pure.
 */

import { match } from "ts-pattern";
import type { SessionId } from "../machine/evidence";
import { describeUnjudgeable, type GraphAgent, type UnjudgeableEvidence } from "./reservation-liveness";
import { describeAgentLiveness, type AgentLiveness } from "./roster-liveness";

/** What the shell observed of the rosters serving one TaskGraph. */
export type GraphRosterObservation =
  | Readonly<{ kind: "observed"; agents: readonly GraphAgent[]; unjudgeable: readonly UnjudgeableEvidence[] }>
  | Readonly<{ kind: "unavailable"; reason: string }>;

/** Whether a TaskGraph is quiescent, or what holds it, as one diagnostic phrase. */
export type GraphActivity =
  | Readonly<{ kind: "quiescent" }>
  | Readonly<{ kind: "held"; holders: string }>;

export const QUIESCENT: GraphActivity = Object.freeze({ kind: "quiescent" });

const held = (holders: string): GraphActivity => Object.freeze({ kind: "held", holders });

/** Whether this liveness is released by its session's measured silence passing the horizon. */
const releasedBySilence = (liveness: AgentLiveness): boolean => match(liveness)
  .with({ kind: "unknown", evidence: { kind: "transcript-unreadable" } }, { kind: "unknown", evidence: { kind: "host-unobservable" } },
    { kind: "unknown", evidence: { kind: "unrecognised-harness" } }, ({ evidence }) => evidence.silence.kind === "silent")
  .otherwise(() => false);

const SILENCE_RELEASE = "an entry of unknown liveness is released once its session has been silent for an hour";

/** The graph's activity from one roster observation; `rosterFileOf` names a session's roster file. */
export function graphActivityOf(
  observation: GraphRosterObservation,
  rosterFileOf: (session: SessionId) => string,
): GraphActivity {
  return match(observation)
    .with({ kind: "unavailable" }, ({ reason }) => held(`the rosters cannot be judged: ${reason}`))
    .with({ kind: "observed" }, ({ agents, unjudgeable }) => {
      const holding = agents.filter(({ liveness }) => liveness.kind !== "gone");
      if (holding.length === 0 && unjudgeable.length === 0) return QUIESCENT;
      const named = holding.map(({ sessionId, agentId, liveness }) =>
        `held by ${agentId} of ${sessionId}: ${describeAgentLiveness(liveness)} (roster ${rosterFileOf(sessionId)})`);
      const remedy = holding.some(({ liveness }) => releasedBySilence(liveness)) ? [SILENCE_RELEASE] : [];
      return held([...named, ...unjudgeable.map(describeUnjudgeable), ...remedy].join("; "));
    })
    .exhaustive();
}
