/**
 * `helper report-problem` (ADR-0178): state, as a typed Problem Report, what
 * an implementation agent found and may not repair itself.
 * Usage: report-problem --task <id> --kind bug|scope-need|contract-wrong --file <path> --statement <text>
 *                       [--line <n>] (bug only) [--testcase <name>] (contract-wrong only)
 *
 * It reads the State File and writes nothing. It prints a receipt as the LAST
 * stdout line; the evidence recorder mints the ledger fact from it, and the
 * attempt's settlement copies that into the State File. A refused report
 * prints no receipt and names what to change.
 *
 * The recorder takes a receipt only from a call that was the whole command,
 * which this process cannot see, so its output says so and claims no more.
 */

import { taskGraphPath } from "../../config";
import { failure, success, type DomainResult } from "../../core/orchestration-contract/identity";
import { toParseResult } from "../../core/parse-result";
import { formatProblemReportReceipt, parseProblemReportFlags, problemReportPlace, type ProblemReport } from "../../core/problem-report";
import { reportFromLiveAttempt } from "../../core/problem-report-state";
import { parseTaskId, type TaskId } from "../../core/task-id";
import { StateManager } from "../../state-manager";
import type { HookHandler, HookResult } from "../../types";
import { describeCause } from "../../utils/describe-cause";
import { parseSingleValueFlags } from "./cli-args";

const REQUIRED = ["--task", "--kind", "--file", "--statement"] as const;
const OPTIONAL = ["--line", "--testcase"] as const;

type ReportRequest = Readonly<{ taskId: TaskId; report: ProblemReport }>;

function parseArguments(args: readonly string[]): DomainResult<ReportRequest, string> {
  const flags = parseSingleValueFlags(args, REQUIRED, OPTIONAL);
  if (!flags.ok) return failure(flags.message);
  const { "--task": task, "--kind": kind, "--file": file, "--statement": statement, "--line": line, "--testcase": testcase } = flags.value;
  const taskId = toParseResult(parseTaskId(task, "--task"));
  if (!taskId.ok) return taskId;
  const report = parseProblemReportFlags({ kind, file, statement, line, testcase });
  return report.ok ? success({ taskId: taskId.value, report: report.value }) : report;
}

const refused = (message: string): HookResult => ({ kind: "error", message: `report-problem: nothing was reported: ${message}` });

const handler: HookHandler = async (_stdin, args) => {
  const request = parseArguments(args);
  if (!request.ok) return refused(request.error);
  const { taskId, report } = request.value;
  try {
    const statePath = taskGraphPath();
    const manager = StateManager.fromPath(statePath);
    if (manager === null) return refused(`no task graph at ${statePath}`);
    const reported = reportFromLiveAttempt(manager.load(), taskId, report);
    if (!reported.ok) return refused(reported.error);
    process.stdout.write(`report-problem: ${taskId} reports a ${report.kind} at ${problemReportPlace(report)}. ` +
      "It is recorded when this call is the whole Bash command: with anything before, after or around it, run it again alone. " +
      "Say it in your final message too.\n");
    process.stdout.write(`${formatProblemReportReceipt(reported.value)}\n`);
    return { kind: "passthrough" };
  } catch (cause) {
    return refused(describeCause(cause));
  }
};

export default handler;
