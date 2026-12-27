/**
 * What a Claude Code stop does with a phase agent whose artifact the later
 * phase would refuse (ADR-0202): hold the same agent open with the parser's
 * own message, or, when it cannot be held any longer, settle refused and
 * leave a note for the orchestrating model. The phase advances in neither case.
 *
 * Pure: the decision, the note, its parse from a sidecar's bytes and the rendering.
 */

import { PHASES, type Phase } from "./phases";
import type { StopCheckBlockCount } from "./affected-stop-check-types";

/** How many times one phase agent's stop is blocked over its artifact; the next refusal settles. */
export const PHASE_END_MAX_BLOCKS = 3;

/** Whether a block can reach the agent whose stop this is, and how often it was blocked already. */
export type PhaseAgentHold =
  | Readonly<{ kind: "holdable"; issued: StopCheckBlockCount }>
  | Readonly<{ kind: "unholdable"; why: string }>;

export type PhaseEndDecision =
  /** Keep the same agent working; `blocks` is its count with this one. */
  | Readonly<{ kind: "hold-open"; blocks: number; message: string }>
  /** The agent cannot be held; `why` says so. The phase stays as it is. */
  | Readonly<{ kind: "settle"; why: string }>;

export function decideRefusedPhaseEnd(diagnostic: string, hold: PhaseAgentHold): PhaseEndDecision {
  if (hold.kind === "unholdable") return { kind: "settle", why: hold.why };
  const { issued } = hold;
  if (issued.kind === "unreadable") return { kind: "settle", why: `the count of its earlier blocks cannot be read: ${issued.reason}` };
  if (issued.blocks >= PHASE_END_MAX_BLOCKS) return { kind: "settle", why: `the agent was held open ${PHASE_END_MAX_BLOCKS} times over it` };
  const blocks = issued.blocks + 1;
  return {
    kind: "hold-open",
    blocks,
    message: `${diagnostic}\n\nFix this in the files you wrote, then end your turn again: the same check runs again ` +
      `(block ${blocks} of ${PHASE_END_MAX_BLOCKS}).`,
  };
}

/** A refusal that settled, for the orchestrating model: a SubagentStop error reaches only the operator's terminal. */
export type PhaseRefusalNote = Readonly<{ kind: "phase-refused"; phase: Phase; message: string }>;

const isPhase = (raw: unknown): raw is Phase => (PHASES as readonly unknown[]).includes(raw);

/** A sidecar's JSON as a phase refusal note, or null when it is not one. */
export function parsePhaseRefusalNote(raw: unknown): PhaseRefusalNote | null {
  if (typeof raw !== "object" || raw === null) return null;
  const { kind, phase, message } = raw as Readonly<Record<string, unknown>>;
  return kind === "phase-refused" && isPhase(phase) && typeof message === "string" && message.trim() !== ""
    ? Object.freeze({ kind, phase, message })
    : null;
}

/** One block for the orchestrating model: each refusal, then what to do about it. Null when there is none. */
export function renderPhaseRefusals(notes: readonly PhaseRefusalNote[]): string | null {
  if (notes.length === 0) return null;
  return [
    "Loom refused to end a phase: a later phase would refuse the document its agent left.",
    ...notes.map(({ phase, message }) => `- ${phase}: ${message.trim().split("\n").join("\n  ")}`),
    "The phase has not advanced. Re-spawn its agent with the refusal above in its prompt; do not start the next phase.",
  ].join("\n");
}
