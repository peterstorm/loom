/**
 * `helper orchestration raise-time-limit --check <id> --timeout-ms <n>
 * --reason <text>` (ADR-0200, loom#257): raise the time limit of one Wave check
 * for the rest of the run, so a gate it blocks can be resumed.
 *
 * A thin shell over the pure `raiseTimeLimit`: parse the flags, then decide and
 * commit in one StateManager update. It does not wait for active subagents, as
 * no subagent's work is judged by these limits. A suite that runs during the
 * raise records no receipt and no passes in the State File, and a resume runs it
 * again. A result it publishes to the Run Directory lies under the old suite
 * digest, so it is not replayed.
 */

import { taskGraphPath } from "../../config";
import { positiveIntegerToken } from "../../core/cli-flag-token";
import { parseTimeLimitRequest } from "../../core/completion-time-limits";
import { raiseTimeLimit, type TimeLimitRaising } from "../../core/raise-time-limit";
import { StateManager } from "../../state-manager";
import type { HookResult } from "../../types";
import { describeCause } from "../../utils/describe-cause";
import { parseSingleValueFlags } from "./cli-args";

const refused = (reason: string): HookResult => ({ kind: "error", message: `raise-time-limit: ${reason}` });

const outcomeMessage = (outcome: TimeLimitRaising): string => outcome.kind === "raised"
  ? `${outcome.raise.checkId} may run for ${outcome.raise.to} ms instead of ${outcome.raise.from} ms for the rest of the run. ` +
    "Resume the Wave Gate run it blocked.\n"
  : `${outcome.check.checkId} has a time limit of ${outcome.check.timeoutMs} ms already; nothing changed.\n`;

export async function raiseTimeLimitOperation(args: readonly string[]): Promise<HookResult> {
  const flags = parseSingleValueFlags(args, ["--check", "--timeout-ms", "--reason"], []);
  if (!flags.ok) return refused(flags.message);
  const request = parseTimeLimitRequest({
    checkId: flags.value["--check"],
    to: positiveIntegerToken(flags.value["--timeout-ms"]),
    reason: flags.value["--reason"],
  });
  if (!request.ok) return refused(request.error);
  const statePath = taskGraphPath();
  const manager = StateManager.fromPath(statePath);
  if (manager === null) return refused(`No task graph at ${statePath}`);
  try {
    const outcome = await manager.updateAndReturn((locked) => {
      const decided = raiseTimeLimit(locked, request.value);
      if (!decided.ok) throw new Error(decided.error);
      return { state: decided.value.kind === "raised" ? decided.value.graph : locked, value: decided.value };
    });
    process.stdout.write(outcomeMessage(outcome));
    return { kind: "allow" };
  } catch (error) {
    return refused(`refused without changing state: ${describeCause(error)}`);
  }
}
