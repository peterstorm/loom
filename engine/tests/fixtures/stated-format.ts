import { ANSWER_FORMATS } from "../../src/core/answer-formats";
import type { LoomAgentName } from "../../src/core/model-profiles";

/** The answer format the engine states to `agent` (ADR-0214), in its request or at its spawn. */
export function formatOf(agent: LoomAgentName): string {
  const answer = ANSWER_FORMATS[agent];
  if (answer.kind !== "issued" && answer.kind !== "spawned") throw new Error(`${agent} states no format`);
  return answer.format;
}
