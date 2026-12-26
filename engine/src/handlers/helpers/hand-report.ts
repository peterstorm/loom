/**
 * `helper orchestration hand-report` (ADR-0193): hand an open Problem Report
 * to the pending Task that will repair it.
 * Usage: hand-report --report <id> --task <id> --reason <text>
 *
 * Like `answer-report` it needs no quiescent Wave: it appends one record to a
 * list no attempt writes, and refuses a Task whose brief is already out.
 */

import { taskGraphPath } from "../../config";
import { parseHandoverDecision } from "../../core/problem-report-record";
import { handProblemReport } from "../../core/problem-report-handover";
import { StateManager } from "../../state-manager";
import type { HookResult } from "../../types";
import { describeCause } from "../../utils/describe-cause";
import { parseSingleValueFlags } from "./cli-args";

const FLAGS = ["--report", "--task", "--reason"] as const;

const refused = (message: string): HookResult => ({ kind: "error", message: `hand-report: ${message}` });

export async function handReportOperation(args: readonly string[]): Promise<HookResult> {
  const flags = parseSingleValueFlags(args, FLAGS, []);
  if (!flags.ok) return refused(flags.message);
  const { "--report": reportId, "--task": taskId, "--reason": reason } = flags.value;
  const decision = parseHandoverDecision({ taskId, reason });
  if (!decision.ok) return refused(decision.error);
  const statePath = taskGraphPath();
  const manager = StateManager.fromPath(statePath);
  if (manager === null) return refused(`No task graph at ${statePath}`);
  try {
    const outcome = await manager.updateAndReturn((locked) => {
      const handed = handProblemReport(locked, reportId, decision.value);
      return { state: handed.ok ? handed.value.graph : locked, value: handed };
    });
    if (!outcome.ok) return refused(outcome.error);
    const { kind, handover } = outcome.value;
    process.stdout.write(`${JSON.stringify(handover, null, 2)}\n`);
    process.stdout.write(kind === "handed"
      ? `${handover.reportId} is handed to ${handover.taskId}: its brief and its reviewers carry it, and its Wave's gate waits for the answer.\n`
      : `${handover.reportId} is already handed to ${handover.taskId}; nothing changed.\n`);
    return { kind: "allow" };
  } catch (error) {
    return refused(`the State File was not changed: ${describeCause(error)}`);
  }
}
