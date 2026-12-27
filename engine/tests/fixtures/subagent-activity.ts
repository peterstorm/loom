import { QUIESCENT, type GraphActivity } from "../../src/core/graph-activity";
import type { SubagentActivity } from "../../src/handlers/helpers/subagent-quiescence";

/** What the fake probes name as holding a graph. */
export const FAKE_HOLDERS = "held by a0123456789abcdef of 11111111-2222-3333-4444-555555555555: live (transcript written 1s ago) (roster /r/s.active)";

const HELD_GRAPH: GraphActivity = Object.freeze({ kind: "held", holders: FAKE_HOLDERS });

/** A subagent probe that always finds the graph quiescent. */
export const quiescentActivity: SubagentActivity = () => QUIESCENT;

/** A subagent probe that always finds the graph held, by {@link FAKE_HOLDERS}. */
export const heldActivity: SubagentActivity = () => HELD_GRAPH;

/** A subagent probe that reports a subagent from its `from`th observation on.
 *  By default the second: quiet at a helper's pre-lock check, active at its
 *  in-lock re-check. */
export function appearsUnderTheLock(from = 2) {
  let observations = 0;
  const probe: SubagentActivity = () => (observations += 1) >= from ? HELD_GRAPH : QUIESCENT;
  return { probe, observations: () => observations };
}
