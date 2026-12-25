/**
 * `helper orchestration answer-report` (ADR-0178): record the operator's one
 * answer to an open Problem Report.
 * Usage: answer-report --report <id> --as fixed|dismissed|filed --reason <text> [--reference <issue id or https URL>]
 *
 * It needs no quiescent Wave: it appends one record to a list no attempt
 * writes, in one StateManager update, so it cannot disturb a live attempt.
 */

import { taskGraphPath } from "../../config";
import { failure, success, type DomainResult } from "../../core/orchestration-contract/identity";
import { parseProblemReportDecision, type ProblemReportDecision } from "../../core/problem-report-record";
import { answerProblemReport } from "../../core/problem-report-state";
import { StateManager } from "../../state-manager";
import type { HookResult } from "../../types";
import { describeCause } from "../../utils/describe-cause";
import { parseSingleValueFlags } from "./cli-args";

const REQUIRED = ["--report", "--as", "--reason"] as const;
const OPTIONAL = ["--reference"] as const;

type AnswerRequest = Readonly<{ reportId: string; decision: ProblemReportDecision }>;

function parseArguments(args: readonly string[]): DomainResult<AnswerRequest, string> {
  const flags = parseSingleValueFlags(args, REQUIRED, OPTIONAL);
  if (!flags.ok) return failure(flags.message);
  const { "--report": reportId, "--as": answer, "--reason": reason, "--reference": reference } = flags.value;
  const decision = parseProblemReportDecision({ answer, reason, reference: reference ?? null });
  return decision.ok ? success({ reportId, decision: decision.value }) : decision;
}

const refused = (message: string): HookResult => ({ kind: "error", message: `answer-report: ${message}` });

export async function answerReportOperation(args: readonly string[]): Promise<HookResult> {
  const request = parseArguments(args);
  if (!request.ok) return refused(request.error);
  const { reportId, decision } = request.value;
  const statePath = taskGraphPath();
  const manager = StateManager.fromPath(statePath);
  if (manager === null) return refused(`No task graph at ${statePath}`);
  try {
    const outcome = await manager.updateAndReturn((locked) => {
      const decided = answerProblemReport(locked, reportId, decision);
      return { state: decided.ok && decided.value.kind === "answered" ? decided.value.graph : locked, value: decided };
    });
    if (!outcome.ok) return refused(outcome.error);
    const { kind, answer } = outcome.value;
    process.stdout.write(`${JSON.stringify(answer, null, 2)}\n`);
    process.stdout.write(kind === "answered" ? `${answer.reportId} is answered.\n` : `${answer.reportId} already holds this answer; nothing changed.\n`);
    return { kind: "allow" };
  } catch (error) {
    return refused(`the State File was not changed: ${describeCause(error)}`);
  }
}
