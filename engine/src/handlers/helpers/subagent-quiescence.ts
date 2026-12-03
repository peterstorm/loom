/**
 * The quiescence protocol of the operator helpers that rewrite the protected
 * TaskGraph in one StateManager update: refuse while a subagent is active for
 * the TaskGraph, then check again under the lock, so a subagent that starts
 * between the first check and the commit still refuses the write.
 *
 * A refusal names what holds the graph when the probe can say (loom#227,
 * ADR-0123): the roster entries no judgment releases, their liveness and the
 * roster files they sit in, instead of a bare "a subagent is active".
 */

import { anyActiveSubagent, explainGraphActivity } from "../../machine/ledger";

/** Whether a subagent is active for this TaskGraph: the injected probe the
 *  evidence ledger answers in production and a test fake answers in the
 *  helpers' tests. `explain`, when present, names what holds the graph. */
export interface SubagentActivity {
  (statePath: string): boolean;
  readonly explain?: (statePath: string) => string | null;
}

/** The production probe: the graph's roster entries, judged (ADR-0123), and the entries that hold it. */
export const graphSubagentActivity: SubagentActivity = Object.assign(
  (statePath: string) => anyActiveSubagent(statePath),
  { explain: explainGraphActivity },
);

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
  "advisory disposition": "wait for it to settle and retry",
});

/** The pre-lock refusal for `operation`, or null when no subagent is active. */
export function subagentActiveRefusal(
  subagentActive: SubagentActivity,
  statePath: string,
  operation: QuiescentOperation,
): string | null {
  if (!subagentActive(statePath)) return null;
  const subject = operation.charAt(0).toUpperCase() + operation.slice(1);
  const holders = subagentActive.explain?.(statePath) ?? null;
  return `${subject} refused while a subagent is active for this TaskGraph${holders === null ? "" : ` (${holders})`}; ${SETTLE[operation]}`;
}

/** The in-lock re-check: throws, aborting the locked update, when a subagent
 *  became active after the pre-lock check. */
export function assertQuiescentUnderLock(
  subagentActive: SubagentActivity,
  statePath: string,
  operation: QuiescentOperation,
): void {
  if (subagentActive(statePath)) throw new Error(`A subagent became active before the ${operation} could commit`);
}
