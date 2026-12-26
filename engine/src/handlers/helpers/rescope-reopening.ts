/**
 * `helper orchestration rescope-reopening` (ADR-0149, ADR-0151, ADR-0159):
 * re-scope a reopened Task that still awaits its attempt or retry as a full
 * re-implementation (its reopening granted no scope, or the scope it granted
 * ended when the lineage escalated and was remediated) to comments only, when
 * the Finding it fixes touched only a comment, or to a refactor, when it asked
 * for a behaviour-preserving change. Its attempt then owes the scope's Proof,
 * not the I6 order neither fix can show. Or widen a Task still under a scope
 * to a full re-implementation, when its work shows the Finding needs one
 * (ADR-0189).
 *
 * A thin shell over the pure `rescopePendingReopening`: under the quiescence
 * protocol (`updateQuiescentGraph`), inside the one locked update, read (for
 * `--needs comments`) the Task's Review Basis from `--runs-root` and its files
 * from the worktree (`observeCommentScope`), decide, and commit. Idempotent:
 * a re-scope already recorded is answered without a write.
 */

import { observeTaskGraphProjectBoundary } from "../../config";
import {
  parseReopeningRescopeArgs,
  rescopePendingReopening,
  type ReopeningRescope,
  type ReopeningRescopeRefusal,
} from "../../core/reopening-rescope";
import type { RescopeNeeds } from "../../core/reopen-scope";
import { isolatesAttempts } from "../../core/verification-manifest";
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

type Widening = Extract<ReopeningRescope, { kind: "widened" }>;

const RESCOPED_TO: Readonly<Record<RescopeNeeds, string>> = Object.freeze({
  comments: "comments only", refactor: "a refactor", implementation: "a full re-implementation",
});

/** Where a widened Task's next attempt gets its red from, or nothing when it owes none: a change already made has no red of its own left to show. */
function wideningRed({ graph, changedFiles }: Widening, owed: readonly string[]): string {
  if (!owed.includes("red-then-green")) return "";
  const red = " A test the last attempt left failing is its red: it runs that test before its first implementation write.";
  if (changedFiles.length === 0) return red;
  const undo = isolatesAttempts(graph.verification_manifest) ? "" : ", or undo that change before you dispatch";
  return `${red} Its last judged attempt already changed ${changedFiles.join(", ")}, so a test of that change starts green and shows no red: ` +
    `have the next attempt add a test that fails against the changed code${undo}.`;
}

/** A committed widening: what the next attempt may change and owes. */
function wideningMessage(widening: Widening): string {
  const { wave, taskId, reopening } = widening.audit;
  const obligations = widening.graph.tasks.flatMap(({ id, proof }) => id === taskId ? proof?.obligations ?? [] : []);
  const owed = [...new Set(obligations.map(({ kind }) => kind))];
  return `Wave ${wave}: ${taskId}'s ${widening.ended} reopening ${reopening} is widened to a full re-implementation. Its next attempt may change ` +
    `every file of its file list and owes ${owed.join(", ")}.${wideningRed(widening, owed)} Its attempt history, failure and owed retry are kept. ` +
    "Run helper orchestration brief " +
    `--task ${taskId} to dispatch it.\n`;
}

function outcomeMessage(outcome: ReopeningRescope): string {
  if (outcome.kind === "widened") return wideningMessage(outcome);
  const { wave, taskId, reopening, needs } = outcome.audit;
  const scopeName = RESCOPED_TO[needs];
  if (outcome.kind === "already-rescoped") {
    return `Wave ${wave}: ${taskId}'s reopening ${reopening} is already re-scoped to ${scopeName}; nothing changed.\n`;
  }
  const owed = outcome.scope.needs === "comments"
    ? `changes to ${outcome.scope.implementationFiles.map(({ path }) => path).join(", ")} that touch only comments since its ` +
      "Review Basis, and passing tests"
    : `a green run of ${outcome.scope.testFiles.join(", ")} before its first write to ` +
      `${outcome.scope.implementationFiles.join(", ")}, a changed implementation file, and passing tests`;
  return `Wave ${wave}: ${taskId}'s reopening ${reopening} is re-scoped to ${scopeName}. Its next attempt owes ${owed}, ` +
    `and no red-then-green order; its attempt history, failure and owed retry are kept. Run helper orchestration brief ` +
    `--task ${taskId} to dispatch it.\n`;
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
        const observation = task === undefined || request.value.needs !== "comments"
          ? undefined
          : observeCommentScope(task, request.value.runsRoot, resolveBaseDirectory(observeTaskGraphProjectBoundary(statePath).root));
        const decided = rescopePendingReopening(locked, request.value, observation);
        if (!decided.ok) throw new RescopeRefused(decided.error);
        return { state: decided.value.kind === "already-rescoped" ? locked : decided.value.graph, value: decided.value };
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
