/**
 * Retire a finished orchestration.
 * Usage: bun cli.ts helper complete-orchestration
 *
 * Refuses unless every Task is completed and no Wave Gate run is active. Then,
 * under the TaskGraph lock, it archives the exact graph bytes beside the live
 * graph (`completed_task_graph-<issue>-<stamp>.json`) and removes the live one,
 * which lifts every Loom guard keyed on it. Deferrals that outlive the run
 * (ADR-0131) are written beside the archive as
 * `deferred_advisories-<issue>-<stamp>.md`. Use `cleanup-state` only to
 * abort an unfinished orchestration; it keeps no copy.
 */

import { basename, dirname, join } from "node:path";
import type { HookHandler, HookResult } from "../../types";
import { TASK_GRAPH_PATH } from "../../config";
import { attemptGraphOf } from "../../orchestration/attempt-code-root";
import { sweepFinishedAttempts } from "../../orchestration/attempt-settlement";
import { StateManager } from "../../state-manager";
import {
  completionArchive,
  judgeOrchestrationCompletion,
  renderCompletionRefusal,
} from "../../core/orchestration-completion";

export async function completeOrchestration(graphPath: string, nowMs: number): Promise<HookResult> {
  const manager = StateManager.fromPath(graphPath);
  if (manager === null) return { kind: "error", message: "No active task graph found" };
  // Named before the file is removed; its attempts' worktrees go only once it is (ADR-0167).
  const attempts = attemptGraphOf(graphPath);
  const archived = await manager.archiveAndRemove((graph) => {
    const completion = judgeOrchestrationCompletion(graph);
    return completion.kind === "complete"
      ? { ok: true, value: completionArchive(graph, nowMs) }
      : { ok: false, error: renderCompletionRefusal(basename(graphPath), completion.shortfalls) };
  });
  if (!archived.ok) return { kind: "error", message: archived.error };
  for (const problem of sweepFinishedAttempts(graphPath, attempts, [])) process.stderr.write(`Attempt worktree left in place: ${problem}\n`);
  const beside = (leaf: string): string => join(dirname(graphPath), leaf);
  const exported = archived.value.companions.map(({ leaf }) => ` Wrote the deferrals that outlive the run to ${beside(leaf)}.`).join("");
  process.stderr.write(
    `Orchestration complete. Archived ${beside(archived.value.archiveLeaf)}; removed ${graphPath}.${exported}\n`,
  );
  return { kind: "allow" };
}

const handler: HookHandler = async () => {
  try {
    return await completeOrchestration(TASK_GRAPH_PATH, Date.now());
  } catch (error) {
    return {
      kind: "error",
      message: `complete-orchestration: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
};

export default handler;
