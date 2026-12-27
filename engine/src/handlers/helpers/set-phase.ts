/**
 * Set the current phase in the task graph state: back (the loop-back), or
 * forward past phases whose documents are checked.
 * Usage: bun cli.ts helper set-phase --phase architecture [--clear-artifact plan-alignment]
 *
 * `core/set-phase.ts` parses and applies the request. It refuses `execute`,
 * since only populate-task-graph may enter that Phase (issue #50).
 * Optional --clear-artifact removes a key from phase_artifacts (for loop-back cleanup).
 *
 * A move forward cannot step over the parser check a phase ends on (ADR-0202):
 * the spec or plan of each phase it passes is judged as that phase's end
 * judges it. Three things stay the operator's decision, because this helper
 * refuses a defective document and nothing else:
 * - an artifact that does not exist;
 * - a second plan: no agent's writes are read here, so none is observed;
 * - markers left open in the spec, which the end of clarify refuses.
 */

import type { HookHandler, TaskGraph } from "../../types";
import { TASK_GRAPH_PATH, observeTaskGraphProjectBoundary } from "../../config";
import { StateManager } from "../../state-manager";
import { applySetPhase, parseSetPhaseArgs, passedPhases, type SettablePhase } from "../../core/set-phase";
import { parseSpecArtifactDirectory } from "../../core/phase-artifact-paths";
import { describeCause } from "../../utils/describe-cause";
import { observePhaseTransition, transitionAuthority, transitionAuthorityMatches } from "./phase-end-judgement";

/** What the ends of the phases a forward move passes would refuse, one line each. Throws when an artifact cannot be read. */
function passedDefects(state: TaskGraph, target: SettablePhase, statePath: string): readonly string[] {
  const passed = passedPhases(state.current_phase, target);
  if (passed.length === 0) return [];
  const specDir = parseSpecArtifactDirectory(state.spec_dir);
  if (!specDir.ok) return [specDir.message];
  const { root } = observeTaskGraphProjectBoundary(statePath);
  // Specify and clarify end on the same spec, so its defect is named once.
  return [...new Set(passed.flatMap((phase) => {
    const { resolution } = observePhaseTransition(phase, state, specDir.value, root, { kind: "not-observed" });
    return resolution.kind === "defective" ? [resolution.reason] : [];
  }))];
}

const handler: HookHandler = async (_stdin, args) => {
  const mgr = StateManager.fromPath(TASK_GRAPH_PATH);
  if (!mgr) return { kind: "error", message: "No active task graph found" };

  const request = parseSetPhaseArgs(args);
  if (!request.ok) return { kind: "error", message: request.error };
  const { phase } = request.value;

  let observed: TaskGraph;
  let defects: readonly string[];
  try {
    observed = mgr.load();
    defects = passedDefects(observed, phase, mgr.getPath());
  } catch (e) {
    return { kind: "error", message: `set-phase: cannot judge the phases before ${phase}: ${describeCause(e)}` };
  }
  if (defects.length > 0) {
    return {
      kind: "error",
      message: `set-phase: cannot move forward to ${phase}; fix the document, or loop back to the phase that writes it:\n${defects.join("\n")}`,
    };
  }

  // The judgement was made before the lock. It holds only for the phase and
  // the artifacts it was made from, so a graph that moved since is left alone.
  const authority = transitionAuthority(observed);
  let applied: boolean;
  try {
    applied = await mgr.updateAndReturn((locked) => transitionAuthorityMatches(locked, authority)
      ? { state: applySetPhase(locked, request.value, new Date().toISOString()), value: true }
      : { state: locked, value: false });
  } catch (e) {
    const msg = `set-phase: failed to write state (phase=${phase}): ${(e as Error).message}`;
    process.stderr.write(msg + "\n");
    return { kind: "error", message: msg };
  }
  if (!applied) {
    return {
      kind: "error",
      message: `set-phase: the TaskGraph's phase or artifacts changed while the move to ${phase} was judged; nothing was written. Run it again`,
    };
  }

  process.stderr.write(`Phase set to: ${phase}\n`);
  return { kind: "allow" };
};

export default handler;
