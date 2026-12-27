/**
 * Claude Code's half of a refused phase end (ADR-0202): block the stop so the
 * same agent repairs its artifact, or settle it refused and tell the
 * orchestrating model. `decideRefusedPhaseEnd` decides; this shell keeps the
 * agent's block count, through the counter it is given, and publishes the note.
 */

import type { HookResult, Phase } from "../../types";
import { claudeFinalTurnHandedBack, type ClaudeTranscript } from "../../core/claude-transcript-projection";
import { decideRefusedPhaseEnd } from "../../core/phase-end-refusal";
import { publishPhaseRefusalNote } from "../../stop-check-note-sidecar";
import { describeCause } from "../../utils/describe-cause";
import type { PhaseEndBlockCounter } from "./stop-block-counters";

/** The agent of a phase stop: whether a block can reach it, and why not. */
export type StoppedPhaseAgent =
  | Readonly<{ kind: "reachable"; agentId: string }>
  | Readonly<{ kind: "unreachable"; agentId: string | null; why: string }>;

/** The stop of one phase agent. */
export type PhaseAgentStop = Readonly<{ sessionId: string; phase: Phase; agent: StoppedPhaseAgent }>;

/** A block needs an agent_id to be counted under, and reaches only an agent its transcript shows still running. */
export function stoppedPhaseAgent(agentId: string | null, transcript: ClaudeTranscript | null): StoppedPhaseAgent {
  if (agentId === null) return { kind: "unreachable", agentId, why: "its stop carries no agent_id" };
  if (transcript === null) return { kind: "unreachable", agentId, why: "its transcript is unavailable" };
  return claudeFinalTurnHandedBack(transcript)
    ? { kind: "unreachable", agentId, why: "it already handed back" }
    : { kind: "reachable", agentId };
}

const blockKey = (sessionId: string, agentId: string): string => `${sessionId}.${agentId}`;

/** Forget the agent's blocks: its stop is proceeding. A count left behind only shortens a later hold. */
export function releasePhaseAgent({ sessionId, agent: { agentId } }: PhaseAgentStop, blocks: PhaseEndBlockCounter): void {
  if (agentId === null) return;
  try {
    blocks.clear(blockKey(sessionId, agentId));
  } catch (error) {
    process.stderr.write(`advance-phase: the phase agent's block count could not be cleared: ${describeCause(error)}\n`);
  }
}

function settleRefused(stop: PhaseAgentStop, diagnostic: string, why: string, blocks: PhaseEndBlockCounter): HookResult {
  const { sessionId, phase } = stop;
  releasePhaseAgent(stop, blocks);
  const published = publishPhaseRefusalNote(sessionId, { kind: "phase-refused", phase, message: diagnostic });
  const untold = published.ok ? "" : ` The orchestrating session could not be told: ${published.reason}.`;
  return {
    kind: "error",
    message: `advance-phase: ${diagnostic}\nphase NOT advanced, and the agent cannot be held open: ${why}. ` +
      `Re-spawn it with this refusal in its prompt.${untold}`,
  };
}

/** Block the stop while the agent can still be held; otherwise settle it refused. Never advances. */
export function refusePhaseEnd(stop: PhaseAgentStop, diagnostic: string, blocks: PhaseEndBlockCounter): HookResult {
  const { sessionId, agent } = stop;
  if (agent.kind === "unreachable") return settleRefused(stop, diagnostic, agent.why, blocks);
  const key = blockKey(sessionId, agent.agentId);
  const decision = decideRefusedPhaseEnd(diagnostic, blocks.issued(key));
  if (decision.kind === "settle") return settleRefused(stop, diagnostic, decision.why, blocks);
  try {
    blocks.record(key, decision.blocks);
  } catch (error) {
    // An uncounted block could repeat without end.
    return settleRefused(stop, diagnostic, `this block cannot be counted: ${describeCause(error)}`, blocks);
  }
  return { kind: "block", message: `advance-phase: ${decision.message}` };
}
