/**
 * `helper orchestration rescope-reopening` (ADR-0147): re-scope a Task that
 * was reopened for a full re-implementation, and still awaits its attempt or
 * retry, to comments only, when the Finding it fixes touched only a comment.
 * Its attempt then owes comment-only implementation changes since its Review
 * Basis and passing tests, not the I6 order a comment fix cannot show.
 *
 * A thin shell over the pure `rescopePendingReopening`: under the quiescence
 * protocol (`updateQuiescentGraph`), inside the one locked update, read the Task's Review Basis from `--runs-root`
 * and its files from the worktree (`observeCommentScope`), decide, and
 * commit. Idempotent: a re-scope already recorded is answered without a write.
 */

import { observeTaskGraphProjectBoundary } from "../../config";
import {
  parseReopeningRescopeArgs,
  rescopePendingReopening,
  type ReopeningRescope,
  type ReopeningRescopeRefusal,
} from "../../core/reopening-rescope";
import type { HookResult } from "../../types";
import { resolveBaseDirectory } from "../../utils/no-follow-fs";
import { observeCommentScope } from "./comment-scope-observation";
import { graphSubagentActivity, updateQuiescentGraph, type SubagentActivity } from "./subagent-quiescence";

const COMMAND = "rescope-reopening";
const OPERATION = "reopening re-scope";

/** A refusal decided under the lock: the update aborts and nothing is written. */
class RescopeRefused extends Error {
  constructor(readonly refusal: ReopeningRescopeRefusal) {
    super(refusal.message);
  }
}

function outcomeMessage(outcome: ReopeningRescope): string {
  const { wave, taskId, reopening } = outcome.audit;
  if (outcome.kind === "already-rescoped") {
    return `Wave ${wave}: ${taskId}'s reopening ${reopening} is already re-scoped to comments only; nothing changed.\n`;
  }
  const files = outcome.scope.implementationFiles.map(({ path }) => path).join(", ");
  return `Wave ${wave}: ${taskId}'s reopening ${reopening} is re-scoped to comments only. Its next attempt owes changes to ` +
    `${files} that touch only comments since its Review Basis, and passing tests, and no red-then-green order; its attempt ` +
    `history, failure and owed retry are kept. Run helper orchestration brief --task ${taskId} to dispatch it.\n`;
}

/** The operation over an injected subagent probe; production uses the evidence ledger. */
export function createRescopeReopeningOperation(
  subagentActive: SubagentActivity = graphSubagentActivity,
): (args: readonly string[]) => Promise<HookResult> {
  return async (args) => {
    const request = parseReopeningRescopeArgs(args);
    if (!request.ok) return { kind: "error", message: `${COMMAND}: ${request.error}` };
    try {
      const outcome = await updateQuiescentGraph(COMMAND, OPERATION, subagentActive, (locked, statePath) => {
        const task = locked.tasks.find(({ id }) => id === request.value.taskId);
        const observation = task === undefined
          ? undefined
          : observeCommentScope(task, request.value.runsRoot, resolveBaseDirectory(observeTaskGraphProjectBoundary(statePath).root));
        const decided = rescopePendingReopening(locked, request.value, observation);
        if (!decided.ok) throw new RescopeRefused(decided.error);
        return { state: decided.value.kind === "rescoped" ? decided.value.graph : locked, value: decided.value };
      });
      if (!outcome.ok) return { kind: "error", message: outcome.error };
      process.stdout.write(`${JSON.stringify(outcome.value.audit, null, 2)}\n`);
      process.stdout.write(outcomeMessage(outcome.value));
      return { kind: "allow" };
    } catch (error) {
      if (error instanceof RescopeRefused) {
        return { kind: "error", message: `${COMMAND} refused without changing state (${error.refusal.kind}): ${error.refusal.message}` };
      }
      return {
        kind: "error",
        message: `${COMMAND} refused without changing state: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  };
}

export const rescopeReopeningOperation = createRescopeReopeningOperation();
