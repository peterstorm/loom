/**
 * `helper orchestration rescope-task` (loom#198, Cause 3): add files to, or
 * remove files from, one pending Task's `file_list`, declare listed files
 * deleted (ADR-0134), waive files for the types and functions it reshapes
 * (ADR-0168), or mark files that may stay unchanged (ADR-0174), audited as a
 * `WavePlanEdit`. A thin shell over the pure `rescopeTask`:
 *
 * 1. refuse while a subagent is active;
 * 2. read the added files at the Task's `start_sha` when its population
 *    baseline must be extended (`rescopeBaselineDuty`), and the repository
 *    files the previewed edit owes the Removal rule
 *    (`observePlanEditRemovals`, ADR-0143), and ask the affected runner
 *    whether it collects each test file the edit answers for
 *    (`observePlanEditCollection`, ADR-0175), outside the lock, because all
 *    three are slow;
 * 3. decide and commit in one StateManager update that re-checks quiescence
 *    under the lock. The decision refuses baselines read at any revision but
 *    the locked Task's `start_sha`, so a Task re-registered in between never
 *    takes bytes from the wrong commit, and refuses an edit that leaves a
 *    Declared Deletion's references out of scope (`planEditRemovalRefusal`)
 *    or answers for a test file the runner does not collect (`judgePlanEditCollection`).
 */

import { observeTaskGraphProjectBoundary, taskGraphPath } from "../../config";
import {
  parseTaskRescopeArgs,
  rescopeBaselineDuty,
  rescopeTask,
  type ObservedBaselines,
  type RescopeBaselineDuty,
  type TaskRescope,
} from "../../core/task-rescope";
import { planEditRemovalNotices, planEditRemovalRefusal } from "../../core/plan-edit-removals";
import { reshapedName } from "../../core/type-reshapes";
import { StateManager } from "../../state-manager";
import type { HookResult, TaskGraph } from "../../types";
import { describeCause } from "../../utils/describe-cause";
import { captureDeclaredArtifactBaselineAtRevision } from "../../utils/declared-artifact-snapshot";
import { resolveBaseDirectory } from "../../utils/no-follow-fs";
import { judgePlanEditCollection, renderCollectionNotice } from "../../core/test-collection";
import { probeCollection, type ProbeCollection } from "../../orchestration/test-collection-probe";
import { observePlanEditCollection } from "./plan-edit-collection";
import { observePlanEditRemovals } from "./plan-edit-removals";
import { assertQuiescentUnderLock, subagentActiveRefusal, graphSubagentActivity, type SubagentActivity } from "./subagent-quiescence";

const OPERATION = "task re-scope";

/** Reads `duty.paths` as Git held them at `duty.revision`, in the repository owning `statePath`. */
export type BaselineReader = (statePath: string, duty: RescopeBaselineDuty) => ObservedBaselines;

const readAtRevision: BaselineReader = (statePath, duty) => {
  const boundary = observeTaskGraphProjectBoundary(statePath);
  if (boundary.kind !== "git-repository") {
    throw new Error("the Task carries a population baseline, so its added files must be read from Git, and the TaskGraph is not in a Git repository");
  }
  return Object.freeze({
    revision: duty.revision,
    entries: captureDeclaredArtifactBaselineAtRevision(resolveBaseDirectory(boundary.root), duty.revision, duty.paths),
  });
};

/** The graph a re-scope writes, or null when it changes nothing. */
const writtenGraph = (outcome: TaskRescope): TaskGraph | null => (outcome.kind === "rescoped" ? outcome.graph : null);

function outcomeMessage(outcome: TaskRescope): string {
  if (outcome.kind === "unchanged") return `${outcome.taskId}'s file_list, Declared Deletions, waivers and May-Change Files already match; nothing changed.\n`;
  const { taskId, added, removed, sealed = [], deleted = [], waived = [], mayChange = [] } = outcome.audit;
  const changes = [
    ...(added.length === 0 ? [] : [`added ${added.join(", ")}`]),
    ...(sealed.length === 0 ? [] : [`sealed by a completed Wave: ${sealed.join(", ")}`]),
    ...(removed.length === 0 ? [] : [`removed ${removed.join(", ")}`]),
    ...(deleted.length === 0 ? [] : [`declared deleted ${deleted.join(", ")}`]),
    ...(waived.length === 0 ? [] : [`waived for what it reshapes: ${waived.join(", ")}`]),
    ...(mayChange.length === 0 ? [] : [`may now stay unchanged: ${mayChange.join(", ")}`]),
    ...outcome.droppedReshapes.map((reshape) => `no longer declared to reshape '${reshapedName(reshape)}', whose file ${reshape.path} it gave up`),
  ].join("; ");
  return `${taskId} re-scoped: ${changes}. Dispatch it from helper orchestration brief --task ${taskId}.\n`;
}

/** The operation over an injected subagent probe, baseline reader and collection probe; production uses the ledger, Git and the affected runner. */
export function createRescopeTaskOperation(
  subagentActive: SubagentActivity = graphSubagentActivity,
  readBaselines: BaselineReader = readAtRevision,
  probe: ProbeCollection = probeCollection,
): (args: readonly string[]) => Promise<HookResult> {
  return async (args) => {
    const request = parseTaskRescopeArgs(args);
    if (!request.ok) return { kind: "error", message: `rescope-task: ${request.error}` };
    const statePath = taskGraphPath();
    const manager = StateManager.fromPath(statePath);
    if (manager === null) return { kind: "error", message: `rescope-task: No task graph at ${statePath}` };
    const refusal = subagentActiveRefusal(subagentActive, statePath, OPERATION);
    if (refusal !== null) return { kind: "error", message: `rescope-task: ${refusal}` };
    try {
      const loaded = manager.load();
      const duty = rescopeBaselineDuty(loaded, request.value);
      const observed = duty === null ? null : readBaselines(manager.getPath(), duty);
      const preview = rescopeTask(loaded, request.value, observed);
      const previewed = preview.ok ? writtenGraph(preview.value) : null;
      const sources = observePlanEditRemovals(manager.getPath(), loaded, previewed);
      if (!sources.ok) return { kind: "error", message: `rescope-task could not run, and nothing changed: ${sources.error}` };
      const collection = await observePlanEditCollection(manager.getPath(), loaded, previewed, probe);
      const { outcome, notices } = await manager.updateAndReturn((locked) => {
        assertQuiescentUnderLock(subagentActive, statePath, OPERATION);
        const decided = rescopeTask(locked, request.value, observed);
        if (!decided.ok) throw new Error(decided.error.message);
        const written = writtenGraph(decided.value);
        const orphaning = written === null ? null : planEditRemovalRefusal(locked, written, sources.value);
        if (orphaning !== null) throw new Error(orphaning.message);
        const { refusals, notices } = judgePlanEditCollection(locked, written ?? locked, collection);
        if (refusals.length > 0) throw new Error(refusals.join("; "));
        const said = [...notices.map(renderCollectionNotice), ...planEditRemovalNotices(written ?? locked, sources.value)];
        return { state: written ?? locked, value: { outcome: decided.value, notices: said } };
      });
      if (outcome.kind === "rescoped") process.stdout.write(`${JSON.stringify(outcome.audit, null, 2)}\n`);
      process.stdout.write(outcomeMessage(outcome) + notices.map((notice) => `${notice}\n`).join(""));
      return { kind: "allow" };
    } catch (error) {
      return { kind: "error", message: `rescope-task refused without changing state: ${describeCause(error)}` };
    }
  };
}

export const rescopeTaskOperation = createRescopeTaskOperation();
