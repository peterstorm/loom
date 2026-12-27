/**
 * Claude Code's half of a refused phase end (ADR-0202): block the stop so the
 * same agent repairs its artifact, or settle it refused and tell the
 * orchestrating model. `decideRefusedPhaseEnd` decides; this shell keeps the
 * agent's block count and publishes the note.
 */

import type { HookResult, Phase } from "../../types";
import { decideRefusedPhaseEnd, type PhaseAgentHold } from "../../core/phase-end-refusal";
import { publishPhaseRefusalNote } from "../../stop-check-note-sidecar";
import { describeCause } from "../../utils/describe-cause";
import { PHASE_END_BLOCKS } from "./acceptance-stop-check";

/** The stop of one phase agent. `ended` says why a block cannot reach the agent, or is null when it can. */
export type PhaseAgentStop = Readonly<{ sessionId: string; agentId: string | null; phase: Phase; ended: string | null }>;

const blockKey = (sessionId: string, agentId: string): string => `${sessionId}.${agentId}`;

/** Forget the agent's blocks: its stop is proceeding. A count left behind only shortens a later hold. */
export function releasePhaseAgent(sessionId: string, agentId: string | null): void {
  if (agentId === null) return;
  try {
    PHASE_END_BLOCKS.clear(blockKey(sessionId, agentId));
  } catch (error) {
    process.stderr.write(`advance-phase: the phase agent's block count could not be cleared: ${describeCause(error)}\n`);
  }
}

function settleRefused({ sessionId, agentId, phase }: PhaseAgentStop, diagnostic: string, why: string): HookResult {
  releasePhaseAgent(sessionId, agentId);
  const published = publishPhaseRefusalNote(sessionId, { kind: "phase-refused", phase, message: diagnostic });
  const untold = published.ok ? "" : ` The orchestrating session could not be told: ${published.reason}.`;
  return {
    kind: "error",
    message: `advance-phase: ${diagnostic}\nphase NOT advanced, and the agent cannot be held open: ${why}. ` +
      `Re-spawn it with this refusal in its prompt.${untold}`,
  };
}

/** Block the stop while the agent can still be held; otherwise settle it refused. Never advances. */
export function refusePhaseEnd(stop: PhaseAgentStop, diagnostic: string): HookResult {
  const { sessionId, agentId, ended } = stop;
  if (agentId === null) return settleRefused(stop, diagnostic, "its stop carries no agent_id");
  const key = blockKey(sessionId, agentId);
  const hold: PhaseAgentHold = ended === null
    ? { kind: "holdable", issued: PHASE_END_BLOCKS.issued(key) }
    : { kind: "unholdable", why: ended };
  const decision = decideRefusedPhaseEnd(diagnostic, hold);
  if (decision.kind === "settle") return settleRefused(stop, diagnostic, decision.why);
  try {
    PHASE_END_BLOCKS.record(key, decision.blocks);
  } catch (error) {
    // An uncounted block could repeat without end.
    return settleRefused(stop, diagnostic, `this block cannot be counted: ${describeCause(error)}`);
  }
  return { kind: "block", message: `advance-phase: ${decision.message}` };
}
