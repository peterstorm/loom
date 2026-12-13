/**
 * The quiescence protocol of the operator helpers that rewrite the protected
 * TaskGraph in one StateManager update: refuse while a subagent is active for
 * the TaskGraph, then check again under the lock, so a subagent that starts
 * between the first check and the commit still refuses the write.
 *
 * Every refusal names what holds the graph (loom#227, ADR-0123): the roster
 * entries no judgment releases, their liveness and the roster files they sit
 * in, and any roster or sidecar that cannot be judged, instead of a bare "a
 * subagent is active". The decision and its holders come from ONE observation
 * (`GraphActivity`), so they can never disagree.
 */

import { taskGraphPath } from "../../config";
import type { GraphActivity } from "../../core/graph-activity";
import type { DomainResult } from "../../core/orchestration-contract";
import { observeGraphActivity } from "../../machine/ledger";
import { StateManager } from "../../state-manager";
import type { TaskGraph } from "../../types";

/** Whether this TaskGraph is quiescent, or what holds it: the injected probe
 *  the evidence ledger answers in production and a test fake answers in the
 *  helpers' tests. */
export type SubagentActivity = (statePath: string) => GraphActivity;

/** The production probe: the graph's roster entries, judged (ADR-0123), in one observation. */
export const graphSubagentActivity: SubagentActivity = (statePath) => observeGraphActivity(statePath);

/** The helpers that follow the protocol. */
export type QuiescentOperation =
  | "Contract Revision"
  | "spec trace amendment"
  | "spec amendment"
  | "spec trace upgrade"
  | "task reopening"
  | "task re-scope"
  | "dependency edit"
  | "export binding amendment"
  | "phase artifact relocation"
  | "adding a Task"
  | "withdrawing a Task"
  | "engine-run test evidence adoption"
  | "engine revision adoption"
  | "red-window waiver adoption"
  | "reopening re-scope"
  | "skeleton refresh"
  | "advisory disposition";

/** What each operation tells the operator to wait for before retrying. */
const SETTLE: Readonly<Record<QuiescentOperation, string>> = Object.freeze({
  "Contract Revision": "wait for it to settle and retry",
  "spec trace amendment": "wait for it to settle and retry",
  "spec amendment": "wait for it to settle and retry",
  "spec trace upgrade": "wait for the exact roster to settle and retry",
  "task reopening": "wait for it to settle and retry",
  "task re-scope": "wait for it to settle and retry",
  "dependency edit": "wait for it to settle and retry",
  "export binding amendment": "wait for it to settle and retry",
  "phase artifact relocation": "wait for it to settle and retry",
  "adding a Task": "wait for it to settle and retry",
  "withdrawing a Task": "wait for it to settle and retry",
  "engine-run test evidence adoption": "wait for it to settle and retry",
  "engine revision adoption": "wait for it to settle and retry",
  "red-window waiver adoption": "wait for it to settle and retry",
  "reopening re-scope": "wait for it to settle and retry",
  "skeleton refresh": "wait for it to settle and retry",
  "advisory disposition": "wait for it to settle and retry",
});

/** The pre-lock refusal for `operation`, naming the holders, or null when the graph is quiescent. */
export function subagentActiveRefusal(
  subagentActive: SubagentActivity,
  statePath: string,
  operation: QuiescentOperation,
): string | null {
  const activity = subagentActive(statePath);
  if (activity.kind === "quiescent") return null;
  const subject = operation.charAt(0).toUpperCase() + operation.slice(1);
  return `${subject} refused while a subagent is active for this TaskGraph (${activity.holders}); ${SETTLE[operation]}`;
}

/** The in-lock re-check: throws, aborting the locked update and naming the
 *  holders, when a subagent became active after the pre-lock check. */
export function assertQuiescentUnderLock(
  subagentActive: SubagentActivity,
  statePath: string,
  operation: QuiescentOperation,
): void {
  const activity = subagentActive(statePath);
  if (activity.kind === "held") {
    throw new Error(`A subagent became active before the ${operation} could commit (${activity.holders})`);
  }
}

/**
 * One operator operation over the protected TaskGraph under the protocol:
 * open the graph at the configured path, refuse while a subagent is active,
 * then run `decide` inside one StateManager update that re-checks quiescence
 * under the lock and commits the state it returns. A missing graph and an
 * active subagent are the error, prefixed with `command`; whatever `decide`
 * throws aborts the update unwritten and propagates for the caller to word.
 */
export async function updateQuiescentGraph<T>(
  command: string,
  operation: QuiescentOperation,
  subagentActive: SubagentActivity,
  decide: (locked: TaskGraph, statePath: string) => Readonly<{ state: TaskGraph; value: T }>,
): Promise<DomainResult<T, string>> {
  const statePath = taskGraphPath();
  const manager = StateManager.fromPath(statePath);
  if (manager === null) return { ok: false, error: `${command}: No task graph at ${statePath}` };
  const refusal = subagentActiveRefusal(subagentActive, statePath, operation);
  if (refusal !== null) return { ok: false, error: `${command}: ${refusal}` };
  const value = await manager.updateAndReturn((locked) => {
    assertQuiescentUnderLock(subagentActive, statePath, operation);
    return decide(locked, statePath);
  });
  return { ok: true, value };
}
