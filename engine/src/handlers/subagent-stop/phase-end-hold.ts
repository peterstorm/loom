/**
 * The shell of a refused phase end (ADR-0202). `holdPhaseEnd` serves both
 * harnesses: `decideRefusedPhaseEnd` decides, and the block is counted, through
 * the counter it is given, before anyone delivers it. A Pi child holds itself
 * with it (ADR-0216). The rest is Claude Code's half: block the stop so the
 * same agent repairs its artifact, or settle it refused and leave the note for
 * the orchestrating model.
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

/** What a harness does with a phase agent it can reach: hold it with `message`, its block counted, or let it end, `why` says so. */
export type PhaseEndHold =
  | Readonly<{ kind: "hold"; message: string }>
  | Readonly<{ kind: "let-go"; why: string }>;

/** Hold the agent `key` over `diagnostic` and count the block. One that cannot be counted is never delivered: it could repeat without end. */
export function holdPhaseEnd(key: string, diagnostic: string, blocks: PhaseEndBlockCounter): PhaseEndHold {
  const decision = decideRefusedPhaseEnd(diagnostic, blocks.issued(key));
  if (decision.kind === "settle") return { kind: "let-go", why: decision.why };
  try {
    blocks.record(key, decision.blocks);
  } catch (error) {
    return { kind: "let-go", why: `this block cannot be counted: ${describeCause(error)}` };
  }
  return { kind: "hold", message: decision.message };
}

/** Block the stop while the agent can still be held; otherwise settle it refused. Never advances. */
export function refusePhaseEnd(stop: PhaseAgentStop, diagnostic: string, blocks: PhaseEndBlockCounter): HookResult {
  const { sessionId, agent } = stop;
  if (agent.kind === "unreachable") return settleRefused(stop, diagnostic, agent.why, blocks);
  const held = holdPhaseEnd(blockKey(sessionId, agent.agentId), diagnostic, blocks);
  return held.kind === "hold"
    ? { kind: "block", message: `advance-phase: ${held.message}` }
    : settleRefused(stop, diagnostic, held.why, blocks);
}
