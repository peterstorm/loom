/**
 * `helper orchestration adopt-red-window-waivers` (ADR-0146): bring every Task
 * an engine before the red-window rule reached `add-task` appended, and that
 * still owes it, under the rule. Each such Task gets the engine-only
 * regression waiver `acceptance-red-window` and the pending Proof it derives,
 * keeping its attempt history, so its next brief and attempt carry the waiver
 * its populated siblings carry.
 *
 * A thin shell over the pure `adoptRedWindowWaivers`: refuse while a subagent
 * is active, then decide and commit in one StateManager update that re-checks
 * quiescence under the lock. It takes no argument: which Tasks owe the waiver
 * is decided from the TaskGraph alone. Idempotent: a graph that owes nothing
 * is left as it is.
 */

import { taskGraphPath } from "../../config";
import {
  ADOPT_RED_WINDOW_WAIVERS_USAGE,
  adoptRedWindowWaivers,
  type RedWindowAdoption,
  type RedWindowAdoptionRefusal,
} from "../../core/task-addition";
import { StateManager } from "../../state-manager";
import type { HookResult } from "../../types";
import { assertQuiescentUnderLock, subagentActiveRefusal, graphSubagentActivity, type SubagentActivity } from "./subagent-quiescence";

const COMMAND = "adopt-red-window-waivers";
const OPERATION = "red-window waiver adoption";

/** A refusal decided under the lock: the update aborts and nothing is written. */
class AdoptionRefused extends Error {
  constructor(readonly refusal: RedWindowAdoptionRefusal) {
    super(refusal.message);
  }
}

function outcomeMessage(outcome: RedWindowAdoption): string {
  if (outcome.kind === "nothing-owed") {
    return "No added Task inside an Acceptance Contract's red window owes a regression pass; nothing changed.\n";
  }
  const named = outcome.taskIds.join(", ");
  const verb = outcome.taskIds.length === 1 ? "now carries" : "now carry";
  return `${named} ${verb} the engine-only regression waiver acceptance-red-window, and the Proof it derives; ` +
    "each keeps its attempt history and the retry it is owed. Re-render each owed brief before dispatching.\n";
}

/** The operation over an injected subagent probe; production uses the evidence ledger. */
export function createAdoptRedWindowWaiversOperation(
  subagentActive: SubagentActivity = graphSubagentActivity,
): (args: readonly string[]) => Promise<HookResult> {
  return async (args) => {
    if (args.length > 0) return { kind: "error", message: `${COMMAND} takes no arguments. ${ADOPT_RED_WINDOW_WAIVERS_USAGE}` };
    const statePath = taskGraphPath();
    const manager = StateManager.fromPath(statePath);
    if (manager === null) return { kind: "error", message: `${COMMAND}: No task graph at ${statePath}` };
    const refusal = subagentActiveRefusal(subagentActive, statePath, OPERATION);
    if (refusal !== null) return { kind: "error", message: `${COMMAND}: ${refusal}` };
    try {
      const outcome = await manager.updateAndReturn((locked) => {
        assertQuiescentUnderLock(subagentActive, statePath, OPERATION);
        const decided = adoptRedWindowWaivers(locked);
        if (!decided.ok) throw new AdoptionRefused(decided.error);
        return { state: decided.value.kind === "adopted" ? decided.value.graph : locked, value: decided.value };
      });
      process.stdout.write(outcomeMessage(outcome));
      return { kind: "allow" };
    } catch (error) {
      if (error instanceof AdoptionRefused) {
        return { kind: "error", message: `${COMMAND} refused without changing state (${error.refusal.kind}): ${error.refusal.message}` };
      }
      return {
        kind: "error",
        message: `${COMMAND} refused without changing state: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  };
}

export const adoptRedWindowWaiversOperation = createAdoptRedWindowWaiversOperation();
