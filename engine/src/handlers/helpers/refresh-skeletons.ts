/**
 * `helper orchestration refresh-skeletons` (ADR-0138): bring every untouched
 * engine-written skeleton to the canonical bytes of the engine running now.
 * A change of the canonical layout leaves skeletons an older engine wrote in
 * its bytes; this is the engine-owned migration, run after
 * `adopt-engine-revision`. Edited skeletons are never touched.
 *
 * A thin shell: refuse while a subagent is active or a Wave Gate run is live,
 * write through `refreshEngineSkeletons` (the no-clobber writer's guarded
 * refresh), then record what landed in one StateManager update that
 * re-checks quiescence and the live gate under the lock
 * (`installEngineRefresh`). Idempotent: a second run finds every skeleton
 * current and writes nothing.
 */

import { observeTaskGraphProjectBoundary, taskGraphPath } from "../../config";
import { engineRefreshRefusal, installEngineRefresh, renderEngineRefresh, type EngineRefreshInstall } from "../../core/skeleton/engine-refresh";
import { renderSkeletonProblem } from "../../core/skeleton/problems";
import { refreshEngineSkeletons } from "../../orchestration/skeleton-engine-refresh";
import { StateManager } from "../../state-manager";
import type { HookResult } from "../../types";
import { describeCause } from "../../utils/describe-cause";
import { unconsumedValueArguments } from "./cli-args";
import { assertQuiescentUnderLock, graphSubagentActivity, subagentActiveRefusal, type SubagentActivity } from "./subagent-quiescence";

const OPERATION = "skeleton refresh";
const NO_FLAGS: ReadonlySet<string> = new Set();

/** The operation over an injected subagent probe; production uses the ledger. */
export function createRefreshSkeletonsOperation(
  subagentActive: SubagentActivity = graphSubagentActivity,
): (args: readonly string[]) => Promise<HookResult> {
  return async (args) => {
    const unconsumed = unconsumedValueArguments(args, NO_FLAGS);
    if (unconsumed.length > 0) return { kind: "error", message: `refresh-skeletons: takes no arguments, got: ${unconsumed.join(" ")}` };
    const statePath = taskGraphPath();
    const manager = StateManager.fromPath(statePath);
    if (manager === null) return { kind: "error", message: `refresh-skeletons: No task graph at ${statePath}` };
    const refusal = subagentActiveRefusal(subagentActive, statePath, OPERATION);
    if (refusal !== null) return { kind: "error", message: `refresh-skeletons: ${refusal}` };
    try {
      const graph = manager.load();
      const live = engineRefreshRefusal(graph);
      if (live !== null) return { kind: "error", message: `refresh-skeletons refused without writing: ${live}` };
      if ((graph.skeletons ?? []).length === 0) {
        process.stdout.write("The TaskGraph records no engine-written skeleton; nothing to refresh.\n");
        return { kind: "allow" };
      }
      const refresh = refreshEngineSkeletons(observeTaskGraphProjectBoundary(statePath).root, graph);
      if (!refresh.ok) return { kind: "error", message: `refresh-skeletons cannot read the skeletons: ${refresh.error}` };
      let install: EngineRefreshInstall;
      try {
        install = await manager.updateAndReturn((locked) => {
          assertQuiescentUnderLock(subagentActive, statePath, OPERATION);
          const stillLive = engineRefreshRefusal(locked);
          if (stillLive !== null) throw new Error(stillLive);
          const decided = installEngineRefresh(locked.skeletons ?? [], refresh.value.outcomes);
          return { state: decided.installed.length === 0 ? locked : { ...locked, skeletons: decided.records }, value: decided };
        });
      } catch (error) {
        return {
          kind: "error",
          message: `refresh-skeletons wrote canonical bytes, but recorded none of them (${describeCause(error)}); ` +
            "they are recognized by content, and running it again records them",
        };
      }
      process.stdout.write(renderEngineRefresh(refresh.value, install));
      const { problems } = refresh.value;
      return problems.length === 0
        ? { kind: "allow" }
        : { kind: "error", message: `refresh-skeletons recorded what it wrote, but could not refresh: ${problems.map(renderSkeletonProblem).join("; ")}` };
    } catch (error) {
      return { kind: "error", message: `refresh-skeletons: ${describeCause(error)}` };
    }
  };
}

export const refreshSkeletonsOperation = createRefreshSkeletonsOperation();
