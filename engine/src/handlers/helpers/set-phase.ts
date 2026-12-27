/**
 * Set the current phase in the task graph state (the loop-back).
 * Usage: bun cli.ts helper set-phase --phase architecture [--clear-artifact plan-alignment]
 *
 * `core/set-phase.ts` parses and applies the request. It refuses `execute`,
 * since only populate-task-graph may enter that Phase (issue #50).
 * Optional --clear-artifact removes a key from phase_artifacts (for loop-back cleanup).
 *
 * A move forward cannot step over the check a phase ends on (ADR-0202): the
 * artifact of each phase it passes is judged as that phase's end judges it.
 * An artifact that does not exist stays the operator's decision.
 */

import type { HookHandler, TaskGraph } from "../../types";
import { TASK_GRAPH_PATH, observeTaskGraphProjectBoundary } from "../../config";
import { StateManager } from "../../state-manager";
import { applySetPhase, parseSetPhaseArgs, passedPhases, type LoopBackPhase } from "../../core/set-phase";
import { parseSpecArtifactDirectory } from "../../core/phase-artifact-paths";
import { describeCause } from "../../utils/describe-cause";
import { observePhaseTransition } from "../subagent-stop/advance-phase";

/** What the ends of the phases a forward move passes would refuse, one line each. Throws when an artifact cannot be read. */
function passedDefects(state: TaskGraph, target: LoopBackPhase, statePath: string): readonly string[] {
  const passed = passedPhases(state.current_phase, target);
  if (passed.length === 0) return [];
  const specDir = parseSpecArtifactDirectory(state.spec_dir);
  if (!specDir.ok) return [specDir.message];
  const { root } = observeTaskGraphProjectBoundary(statePath);
  // Specify and clarify end on the same spec, so its defect is named once.
  return [...new Set(passed.flatMap((phase) => {
    const { resolution } = observePhaseTransition(phase, state, specDir.value, root, []);
    return resolution.kind === "defective" ? [resolution.reason] : [];
  }))];
}

const handler: HookHandler = async (_stdin, args) => {
  const mgr = StateManager.fromPath(TASK_GRAPH_PATH);
  if (!mgr) return { kind: "error", message: "No active task graph found" };

  const request = parseSetPhaseArgs(args);
  if (!request.ok) return { kind: "error", message: request.error };
  const { phase } = request.value;

  let defects: readonly string[];
  try {
    defects = passedDefects(mgr.load(), phase, mgr.getPath());
  } catch (e) {
    return { kind: "error", message: `set-phase: cannot judge the phases before ${phase}: ${describeCause(e)}` };
  }
  if (defects.length > 0) {
    return {
      kind: "error",
      message: `set-phase: cannot move forward to ${phase}; fix the document, or loop back to the phase that writes it:\n${defects.join("\n")}`,
    };
  }

  try {
    await mgr.update((s) => applySetPhase(s, request.value, new Date().toISOString()));
  } catch (e) {
    const msg = `set-phase: failed to write state (phase=${phase}): ${(e as Error).message}`;
    process.stderr.write(msg + "\n");
    return { kind: "error", message: msg };
  }

  process.stderr.write(`Phase set to: ${phase}\n`);
  return { kind: "allow" };
};

export default handler;
