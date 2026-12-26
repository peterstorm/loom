/**
 * `helper orchestration disposition` (ADR-0090): record the operator's
 * decision on advisories of the active Wave on the TaskGraph. A thin shell
 * over the pure `recordAdvisoryDispositions`: parse stdin, refuse while a
 * subagent is active, observe the reviewed workspace of each Task whose Finding
 * an entry anchors with the observer Wave review issuance uses (the anchor
 * bytes), then decide and commit in one StateManager update that re-checks
 * quiescence under the lock.
 */

import { taskGraphPath } from "../../config";
import {
  dispositionEntries,
  dispositionWorkspaceTasks,
  parseDispositionInput,
  recordAdvisoryDispositions,
  type DispositionOutcome,
} from "../../core/advisory-disposition-record";
import type { ReviewedWorkspaceObservation } from "../../core/reviewed-workspace";
import { StateManager } from "../../state-manager";
import type { HookResult, Task } from "../../types";
import { describeCause } from "../../utils/describe-cause";
import { observeReviewedWorkspace } from "./reviewed-workspace";
import { assertQuiescentUnderLock, subagentActiveRefusal, graphSubagentActivity, type SubagentActivity } from "./subagent-quiescence";

const OPERATION = "advisory disposition";

/** Reads the reviewed workspace of each Task it is given; production reads the repository. */
export type ReviewedWorkspaceObserver = (tasks: readonly Task[]) => readonly ReviewedWorkspaceObservation[];

/** The operation over an injected subagent probe and workspace observer; production uses the ledger and the repository. */
export function createAdvisoryDispositionOperation(
  subagentActive: SubagentActivity = graphSubagentActivity,
  observe: ReviewedWorkspaceObserver = (tasks) => observeReviewedWorkspace(tasks),
): (stdin: string) => Promise<HookResult> {
  return async (stdin) => {
    const request = parseDispositionInput(stdin);
    if (!request.ok) return { kind: "error", message: `disposition: ${request.error}` };
    const statePath = taskGraphPath();
    const manager = StateManager.fromPath(statePath);
    if (manager === null) return { kind: "error", message: `disposition: No task graph at ${statePath}` };
    const refusal = subagentActiveRefusal(subagentActive, statePath, OPERATION);
    if (refusal !== null) return { kind: "error", message: `disposition: ${refusal}` };
    let outcome: DispositionOutcome;
    try {
      const graph = manager.load();
      const requested = dispositionEntries(graph, request.value);
      if (!requested.ok) throw new Error(requested.error.message);
      const workspaces = observe(dispositionWorkspaceTasks(graph, requested.value));
      outcome = await manager.updateAndReturn((locked) => {
        assertQuiescentUnderLock(subagentActive, statePath, OPERATION);
        // Read again: what is open, and so what `remaining` defers, may have moved.
        const entries = dispositionEntries(locked, request.value);
        if (!entries.ok) throw new Error(entries.error.message);
        const decided = recordAdvisoryDispositions(locked, entries.value, workspaces);
        if (!decided.ok) throw new Error(decided.error.message);
        return { state: decided.value.graph, value: decided.value };
      });
    } catch (error) {
      return { kind: "error", message: `disposition refused without changing state: ${describeCause(error)}` };
    }
    // Reported only once committed: a failed write here can never read as a refusal.
    process.stdout.write(`${JSON.stringify({
      kind: "advisory-dispositions-recorded",
      recorded: outcome.recorded,
      unchanged: outcome.unchanged,
    }, null, 2)}\n`);
    return { kind: "allow" };
  };
}

export const advisoryDispositionOperation = createAdvisoryDispositionOperation();
