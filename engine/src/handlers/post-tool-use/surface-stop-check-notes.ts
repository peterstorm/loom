/**
 * PostToolUse on the orchestrator's Task/Agent calls: hand the model every
 * stop-check note its session's agents left (#121). A SubagentStop
 * `systemMessage` reaches only the operator's terminal, so without this the
 * orchestrating session could not tell that an I7 run timed out or never
 * launched. The notes reach the model as `additionalContext` and the operator
 * as a `systemMessage`.
 *
 * The same channel carries every engine-revision refusal a hook of the
 * session raised (loom#245): which graph, both revisions, and the adoption
 * that recovers. A refusal whose graph has since moved off the refused pin
 * (adopted, or archived) is dropped: its recovery is already made. And it
 * carries each phase whose end settled refused over its artifact (ADR-0202).
 *
 * Only the orchestrator's own calls drain: Claude Code stamps `agent_id` on
 * every hook fired inside a subagent, and a nested spawn must not take notes
 * meant for the orchestrating session.
 *
 * Fail-open: this is context, never a gate. A sidecar it cannot read is named
 * to both, and the tool result stands.
 */

import { CLAUDE_SPAWN_TOOLS } from "../../core/tool-vocabulary";
import { renderStopCheckNotes } from "../../core/stop-check-note";
import {
  heldEngineRevisionRefusals,
  renderEngineRevisionRefusals,
  type AdoptionCommand,
  type PinAtDrain,
} from "../../core/engine-revision-refusal-note";
import { success } from "../../core/orchestration-contract/identity";
import { renderPhaseRefusals } from "../../core/phase-end-refusal";
import { drainStopCheckNotes } from "../../stop-check-note-sidecar";
import { StateManager } from "../../state-manager";
import { enteredLoomCommands } from "../../utils/loom-package-root";
import { passthroughResult, postToolUseContextResult, type HookHandler, type HookResult } from "../../types";

const UNPINNED: PinAtDrain = Object.freeze({ kind: "unpinned" });

/**
 * The pin the graph at `statePath` carries now; a graph that is gone is
 * unpinned, one that cannot be read is unreadable.
 *
 * Read through `StateManager`, so the State File's strict no-follow rule
 * holds: a path with a symlinked ancestor is refused, and is unreadable here.
 * A refusal's `statePath` is the path the write boundary itself opened under
 * that rule, so a real note's path always reads; a symlink on it now means the
 * graph was re-bound since, and its note is held rather than dropped.
 */
export function graphPinAt(statePath: string): PinAtDrain {
  try {
    const pin = StateManager.fromPath(statePath)?.load().engine_revision;
    return pin?.kind === "pinned" ? Object.freeze({ kind: "pinned", revision: pin.revision }) : UNPINNED;
  } catch {
    return Object.freeze({ kind: "unreadable" });
  }
}

/** What the refusal half reads beyond the sidecars: the graphs' pins now, and the adoption to print. */
export type RefusalPorts = Readonly<{ pinAt: (statePath: string) => PinAtDrain; adoption: () => AdoptionCommand }>;

export const PRODUCTION_REFUSAL_PORTS: RefusalPorts = Object.freeze({
  pinAt: graphPinAt,
  adoption: () => {
    const entered = enteredLoomCommands();
    return entered.ok ? success(entered.value.adoptEngineRevision) : entered;
  },
});

/** The notes for one PostToolUse input, drained from `directory`. Total. */
export function surfaceStopCheckNotes(raw: unknown, directory?: string, ports: RefusalPorts = PRODUCTION_REFUSAL_PORTS): HookResult {
  if (typeof raw !== "object" || raw === null) return passthroughResult();
  const { session_id: sessionId, tool_name: toolName, agent_id: agentId } = raw as Readonly<Record<string, unknown>>;
  if (typeof sessionId !== "string" || sessionId === "" || typeof toolName !== "string" || !CLAUDE_SPAWN_TOOLS.has(toolName)) {
    return passthroughResult();
  }
  if (agentId !== undefined && agentId !== null && agentId !== "") return passthroughResult();
  const { notes, refusals, phaseRefusals, faults } = drainStopCheckNotes(sessionId, directory);
  const unread = faults.length === 0 ? null : `Loom could not read ${faults.length} stop-check note(s): ${faults.join("; ")}`;
  const parts = [
    renderEngineRevisionRefusals(heldEngineRevisionRefusals(refusals, ports.pinAt), ports.adoption()),
    renderPhaseRefusals(phaseRefusals),
    renderStopCheckNotes(notes),
    unread,
  ].filter((part): part is string => part !== null);
  if (parts.length === 0) return passthroughResult();
  const rendered = parts.join("\n");
  return postToolUseContextResult(rendered, rendered);
}

const handler: HookHandler = async (stdin) => {
  try {
    return surfaceStopCheckNotes(JSON.parse(stdin) as unknown);
  } catch (error) {
    return passthroughResult(`Loom stop-check notes were not surfaced: ${error instanceof Error ? error.message : String(error)}`);
  }
};

export default handler;
