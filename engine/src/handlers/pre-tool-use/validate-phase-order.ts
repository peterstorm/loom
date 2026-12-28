/**
 * Enforce phase ordering: brainstorm → specify → clarify → architecture → plan-alignment → decompose → execute
 *
 * Claude Code wrapper — delegates to core/.
 */

import type { TaskGraph } from "../../types";
import { failClosedGuard } from "./pre-tool-use-input";
import {
  validatePhaseOrder,
  type PhaseOrderDeps,
} from "../../core/validate-phase-order";
import { SUBAGENT_SPAWN_TOOLS } from "../../core/tool-vocabulary";
import { pathExistsFailClosed, taskGraphPath } from "../../config";
import { StateManager } from "../../state-manager";
import { artifactProbeOf } from "../../orchestration/artifact-probe";
import { spawnVetoRoute } from "./spawn-markers";
import type { SpawnVetoEntry } from "./spawn-veto-entry";

/**
 * The real protected-state read. It lives HERE rather than in the gate core
 * because `StateManager` is the sole writer of the task graph: keeping the
 * import in the shell means the gate cannot, even accidentally, write the
 * state it exists to judge.
 *
 * ENOENT is the ONLY absent answer. Bare `existsSync` returns `false` for ANY
 * error — EACCES, ELOOP, ENOTDIR, EIO all read as "no graph" — and `null` here
 * means "no active plan", which `validatePhaseOrder` answers with `allow`. An
 * unreadable task graph would therefore have disarmed this spawn gate while
 * its siblings (block-direct-edits, validate-template-substitution,
 * guard-state-file) stayed armed on the same file. `StateManager.fromPath`
 * now uses the same fail-closed probe; this shell keeps the probe explicit so
 * the gate's sole absent answer is visible here without performing that probe
 * twice. A present-but-unreadable graph raises out of `load()`, and
 * `pre-tool-use/validate-phase-order` is a FAIL_CLOSED_ROUTE, so the crash
 * exits 2 (block).
 *
 * The caller names the graph, and the artifacts it records are read in its
 * project: a Pi batch may target another repository than the one the process
 * runs in (loom#484).
 */
export const phaseOrderDepsAt = (statePath: string): PhaseOrderDeps => ({
  loadState: (): TaskGraph | null =>
    pathExistsFailClosed(statePath) ? new StateManager(statePath).load() : null,
  artifacts: artifactProbeOf(statePath),
});

// Malformed hook input on a spawn-gate route: fail CLOSED. Returning
// allow here would exit 0 and let a Task spawn out of phase order.
const handler = failClosedGuard("validate-phase-order", (input) => {
  if (!SUBAGENT_SPAWN_TOOLS.has(input.tool_name)) return { kind: "allow" };

  // Never strip the namespace here: the core needs it to tell a Loom agent
  // from another plugin's agent of the same bare name.
  return validatePhaseOrder({
    agentType: (input.tool_input?.subagent_type as string) ?? (input.tool_input?.agent as string) ?? "",
    prompt: (input.tool_input?.prompt as string) ?? (input.tool_input?.task as string) ?? "",
  }, phaseOrderDepsAt(taskGraphPath()));
});

/** This veto, as `SPAWN_VETOES` composes it: a spawn marker is judged as the text it expands to. */
export const PHASE_ORDER_VETO: SpawnVetoEntry = Object.freeze({ name: "validate-phase-order", judges: "expanded-prompt", handler });

export default spawnVetoRoute(PHASE_ORDER_VETO);

// Re-export for tests that import from handler path
export { detectPhase, checkArtifacts, isPanelAgent, canRunPanelAgent } from "../../core/validate-phase-order";
export type { ArtifactProbe, ArtifactState } from "../../core/validate-phase-order";
