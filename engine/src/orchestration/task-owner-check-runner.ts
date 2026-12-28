/**
 * The Task owner check's execution shell (ADR-0092). It runs what
 * `helper owner-check` asks for and decides nothing: the duty is the pure
 * core's (`core/task-owner-check.ts`), and each obligation's run is the Wave
 * Gate's own (`verifyObligations` in `owner-verification-runner.ts`):
 * coverage over the paths the duty says are due at this stop, then the gate's
 * mutation plan over the owner's Wave base, in one isolated worktree, through
 * the frozen runner that owns the matrix test, over that test.
 *
 * What differs from the gate is only the deadline: a mutant's run launches
 * only while the time left before `TASK_RECORD_CHECK_DEADLINE_MS` holds its
 * whole time limit, and the unmutated run gets what is left. A run it cannot
 * hold is not launched, and reads as the gate's own `spawn-failed` outcome
 * naming the deadline, so its obligation's mutation half is an infrastructure
 * verdict while its coverage is still judged. The real workspace is only ever
 * read.
 *
 * `runTaskOwnerCheck` never throws: whatever a step throws is the
 * `unavailable` result naming it.
 */

import { mapNonEmpty } from "../core/orchestration-contract/identity";
import { shortenedTo } from "../core/completion-suite";
import { ranUnder, unmutatedLimit } from "../core/owner-verification/mutation-plan";
import { obligationRunOf } from "../core/owner-verification/owed-verification";
import type { MatrixTestRun } from "../core/owner-verification/types";
import {
  taskOwnerCheckResult,
  taskOwnerCheckUnavailable,
  type OwedTaskOwnerCheck,
  type TaskOwnerCheckResult,
} from "../core/task-owner-check";
import type { TaskGraph } from "../types";
import { describeCause } from "../utils/describe-cause";
import type { CanonicalRepositoryRoot } from "../utils/workspace-digest";
import { runOnce, type ExecuteMatrixTest } from "./mutation-run-steps";
import { verifyObligations, type ScopedRun } from "./owner-verification-runner";
import { TASK_RECORD_CHECK_DEADLINE_MS } from "../core/task-record";

export type TaskOwnerCheckRunInput = Readonly<{
  /** The real workspace. It is only ever read. */
  root: CanonicalRepositoryRoot;
  /** The Tasks whose listings choose each owner's Wave base. */
  graph: Pick<TaskGraph, "tasks" | "acceptance_contracts">;
  duty: OwedTaskOwnerCheck;
  now: () => number;
}>;

/** The run that was not launched because `leftMs` before the deadline does not hold the `neededMs` it needs. */
const notLaunched = (leftMs: number, neededMs: number): MatrixTestRun => ({
  kind: "spawn-failed",
  message: `not launched: the Task owner check's ${TASK_RECORD_CHECK_DEADLINE_MS / 1000} s deadline cannot hold another run ` +
    `(${Math.max(leftMs, 0)} ms left, it needs ${neededMs} ms)`,
});

/** `execute` behind the deadline: a mutant's run launches only when its whole limit fits, and the unmutated one gets its `unmutatedLimit`. */
export function withinDeadline(execute: ExecuteMatrixTest, deadlineMs: number, now: () => number): ExecuteMatrixTest {
  return async (workspace, command, owner): Promise<MatrixTestRun> => {
    const leftMs = deadlineMs - now();
    if (owner.kind === "mutant") {
      return leftMs >= command.timeoutMs ? execute(workspace, command, owner) : notLaunched(leftMs, command.timeoutMs);
    }
    const limit = unmutatedLimit({ longestRunMs: command.timeoutMs, leftMs });
    if (limit.kind === "too-late") return notLaunched(leftMs, limit.neededMs);
    return ranUnder(limit, await execute(workspace, shortenedTo(command, limit.limitMs), owner));
  };
}

/** Each owed obligation's run with the paths its duty says are due: mutation through the duty's runner that owns the matrix test unless exempt. */
const dutyRuns = (duty: OwedTaskOwnerCheck) =>
  mapNonEmpty(duty.obligations, ({ obligation, due }): ScopedRun => ({
    run: obligationRunOf(obligation, duty.mutation === "owed" ? duty.runners : {}),
    due,
  }));

/**
 * Run the Task owner check for a Task that owes it. Never throws: whatever a
 * step throws is the `unavailable` result naming it. `execute` is the gate's
 * `runOnce` in production.
 */
export async function runTaskOwnerCheck(input: TaskOwnerCheckRunInput, execute: ExecuteMatrixTest = runOnce): Promise<TaskOwnerCheckResult> {
  try {
    const { duty } = input;
    const deadlineMs = input.now() + TASK_RECORD_CHECK_DEADLINE_MS;
    const scope = { root: input.root, graph: input.graph, wave: duty.wave, execute: withinDeadline(execute, deadlineMs, input.now), now: input.now };
    const ran = await verifyObligations(scope, dutyRuns(duty));
    return taskOwnerCheckResult(ran.verdicts);
  } catch (cause) {
    return taskOwnerCheckUnavailable(`the check failed while it ran: ${describeCause(cause)}`);
  }
}
