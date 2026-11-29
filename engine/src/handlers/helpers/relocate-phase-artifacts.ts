/**
 * `helper orchestration relocate-phase-artifacts` (ADR-0106): re-anchor the
 * Phase Artifact paths a TaskGraph recorded as absolute paths under a former
 * checkout. A thin shell over the pure `relocatePhaseArtifacts`: observe the
 * Project Boundary, refuse while a subagent is active, then decide and commit
 * in one StateManager update that re-checks quiescence under the lock.
 */

import { join } from "node:path";
import { observeTaskGraphProjectBoundary, taskGraphPath } from "../../config";
import {
  parsePhaseArtifactRelocationArgs,
  relocatePhaseArtifacts,
  type PhaseArtifactRelocationOutcome,
} from "../../core/phase-artifact-relocation";
import type { ProjectRelativePath } from "../../core/phase-artifact-paths";
import { anyActiveSubagent } from "../../machine/ledger";
import { StateManager } from "../../state-manager";
import type { HookResult } from "../../types";
import { describeCause } from "../../utils/describe-cause";
import { readRunBytesNoFollow } from "../../utils/no-follow-fs";
import { assertQuiescentUnderLock, subagentActiveRefusal, type SubagentActivity } from "./subagent-quiescence";

const OPERATION = "phase artifact relocation";

function outcomeMessage(outcome: PhaseArtifactRelocationOutcome): string {
  if (outcome.kind === "unchanged") return "Every Phase Artifact path is already project-relative; nothing changed.\n";
  const lines = outcome.audit.rewrites.map(({ field, before, after }) => `  ${field}: ${before} -> ${after}`);
  return `Relocated ${lines.length} Phase Artifact path(s) from ${outcome.audit.from}:\n${lines.join("\n")}\n` +
    "Re-read helper orchestration status and continue from its next action.\n";
}

/**
 * Whether `path` names a regular file under `root`. The anchored reader
 * rejects leaf and ancestor symlinks, as phase advancement's probe does, so a
 * relocation cannot adopt bytes from outside the checkout. Absence and a
 * directory are `false`; every other failure reaches the refusal boundary.
 */
function isFileUnder(root: string): (path: ProjectRelativePath) => boolean {
  return (path) => {
    try {
      readRunBytesNoFollow(join(root, path));
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "EISDIR" || code === "ENOTDIR") return false;
      throw new Error(`cannot read ${path} in ${root}: ${describeCause(error)}`, { cause: error });
    }
  };
}

/** The operation over an injected subagent probe; production uses the ledger. */
export function createRelocatePhaseArtifactsOperation(
  subagentActive: SubagentActivity = anyActiveSubagent,
): (args: readonly string[]) => Promise<HookResult> {
  return async (args) => {
    const request = parsePhaseArtifactRelocationArgs(args);
    if (!request.ok) return { kind: "error", message: `relocate-phase-artifacts: ${request.error}` };
    const statePath = taskGraphPath();
    const manager = StateManager.fromPath(statePath);
    if (manager === null) return { kind: "error", message: `relocate-phase-artifacts: No task graph at ${statePath}` };
    const refusal = subagentActiveRefusal(subagentActive, statePath, OPERATION);
    if (refusal !== null) return { kind: "error", message: `relocate-phase-artifacts: ${refusal}` };
    try {
      const projectRoot = observeTaskGraphProjectBoundary(statePath).root;
      const context = Object.freeze({ projectRoot, isFile: isFileUnder(projectRoot) });
      const outcome = await manager.updateAndReturn((locked) => {
        assertQuiescentUnderLock(subagentActive, statePath, OPERATION);
        const decided = relocatePhaseArtifacts(locked, request.value, context);
        if (!decided.ok) throw new Error(decided.error.message);
        return { state: decided.value.kind === "relocated" ? decided.value.graph : locked, value: decided.value };
      });
      if (outcome.kind === "relocated") process.stdout.write(`${JSON.stringify(outcome.audit, null, 2)}\n`);
      process.stdout.write(outcomeMessage(outcome));
      return { kind: "allow" };
    } catch (error) {
      return { kind: "error", message: `relocate-phase-artifacts refused without changing state: ${describeCause(error)}` };
    }
  };
}

export const relocatePhaseArtifactsOperation = createRelocatePhaseArtifactsOperation();
