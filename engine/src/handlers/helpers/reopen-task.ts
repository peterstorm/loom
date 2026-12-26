/**
 * `helper orchestration reopen-task`: reopen implemented Tasks of the active
 * Wave for re-implementation, with `--needs tests` for tests only (ADR-0093),
 * with `--needs comments` for comments only (ADR-0149), or with `--needs
 * refactor` for a behaviour-preserving change (ADR-0151), so a Wave Gate
 * advisory or surviving critical on them can be fixed after the run is
 * abandoned. A thin shell over the pure `reopenImplementedTasks`: refuse while
 * a subagent is active, then decide and commit in one StateManager update that
 * re-checks quiescence under the lock. Under `--needs comments` it reads, under
 * that lock, each target's Review Basis from `--runs-root` and its files from
 * the worktree (`observeCommentScopes`), and the core decides from those.
 */

import { observeTaskGraphProjectBoundary, taskGraphPath } from "../../config";
import { attestationExitNote } from "../../core/attestation-mode";
import { NO_COMMENT_SCOPE_OBSERVATIONS } from "../../core/comments-only-reopening";
import { resolveBaseDirectory } from "../../utils/no-follow-fs";
import { observeCommentScopes } from "./comment-scope-observation";
import {
  parseTaskReopeningArgs,
  reopenImplementedTasks,
  sweptDistillTaskIdsOf,
  type TaskReopening,
} from "../../core/task-reopening";
import { reopenedFindingName } from "../../core/reopening-findings";
import { reopeningNeedsOf, type ReopenNeeds } from "../../core/reopen-scope";
import { StateManager } from "../../state-manager";
import type { HookResult } from "../../types";
import { assertQuiescentUnderLock, subagentActiveRefusal, graphSubagentActivity, type SubagentActivity } from "./subagent-quiescence";

const OPERATION = "task reopening";

function outcomeMessage(outcome: TaskReopening): string {
  const { wave, reopenedTaskIds } = outcome.audit;
  const tasks = reopenedTaskIds.join(", ");
  if (outcome.kind === "already-reopened") return `Wave ${wave}: ${tasks} already reopened; nothing changed.\n`;
  const sweptIds = sweptDistillTaskIdsOf(outcome.audit);
  const swept = sweptIds.length === 0
    ? ""
    : ` The engine reopened ${sweptIds.join(", ")} with them: it is the Wave's distill pass ` +
      "and is dispatched again once the other Tasks settle.";
  const named = (outcome.audit.findings ?? []).map(reopenedFindingName);
  const briefed = named.length === 0 ? " (with --note for what to change)" : ` (its brief carries each Finding you named: ${named.join(", ")})`;
  const scope = NEEDS_TEXT[reopeningNeedsOf(outcome.audit)];
  return `Wave ${wave}: ${tasks} reopened${scope}.${swept} Run helper orchestration brief --task <id> ` +
    `to dispatch each${briefed}, then start a fresh Wave Gate once they settle.\n`;
}

const NEEDS_TEXT: Readonly<Record<ReopenNeeds, string>> = Object.freeze({
  implementation: " for re-implementation",
  tests: " for tests only: each attempt owes changed test files, no change to an implementation file and passing tests, " +
    "and no red-then-green order",
  comments: " for comments only: each attempt owes implementation files that differ from the reviewed bytes only in their " +
    "comments, and passing tests, and no red-then-green order",
  refactor: " for a refactor: each attempt owes a green run of its test files before its first implementation write, a changed " +
    "implementation file, and passing tests, and no red-then-green order",
});

/** The operation over an injected subagent probe; production uses the evidence ledger. */
export function createReopenTaskOperation(
  subagentActive: SubagentActivity = graphSubagentActivity,
): (args: readonly string[]) => Promise<HookResult> {
  return async (args) => {
    const request = parseTaskReopeningArgs(args);
    if (!request.ok) return { kind: "error", message: `reopen-task: ${request.error}` };
    const statePath = taskGraphPath();
    const manager = StateManager.fromPath(statePath);
    if (manager === null) return { kind: "error", message: `reopen-task: No task graph at ${statePath}` };
    const refusal = subagentActiveRefusal(subagentActive, statePath, OPERATION);
    if (refusal !== null) return { kind: "error", message: `reopen-task: ${refusal}` };
    try {
      const { outcome, exits } = await manager.updateAndReturn((locked) => {
        assertQuiescentUnderLock(subagentActive, statePath, OPERATION);
        const observed = request.value.needs === "comments"
          ? observeCommentScopes(
              locked,
              request.value.taskIds,
              request.value.runsRoot,
              resolveBaseDirectory(observeTaskGraphProjectBoundary(statePath).root),
            )
          : NO_COMMENT_SCOPE_OBSERVATIONS;
        const decided = reopenImplementedTasks(locked, request.value, observed);
        if (!decided.ok) throw new Error(decided.error.message);
        const state = decided.value.kind === "reopened" ? decided.value.graph : locked;
        return { state, value: { outcome: decided.value, exits: attestationExitNote(locked.tasks, state.tasks) } };
      });
      process.stdout.write(`${JSON.stringify(outcome.audit, null, 2)}\n`);
      process.stdout.write(outcomeMessage(outcome) + exits);
      return { kind: "allow" };
    } catch (error) {
      return {
        kind: "error",
        message: `reopen-task refused without changing state: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  };
}

export const reopenTaskOperation = createReopenTaskOperation();
