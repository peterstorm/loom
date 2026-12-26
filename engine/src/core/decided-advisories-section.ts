/**
 * The decided-advisories section of a Task reviewer's packet (ADR-0131,
 * loom#319): the operator's standing decisions a reviewer of the Task must
 * know, so a decided point is not re-raised under a new id without naming
 * what changed, and a deferral routed to the Task reaches its reviewers.
 *
 * The section is rendered over the disposition records the Task's Review Run
 * was installed with (`dispositions_seen`), so a decision recorded while the
 * run collects cannot change a packet already issued; with no run installed,
 * over every record. It is not part of the Subject Digest (ADR-0091), so a
 * disposition never stops a review from carrying. Pure.
 */

import { match } from "ts-pattern";
import {
  governingDisposition,
  inboundDeferrals,
  standingDispositions,
  taskAdvisories,
  type DecisionRecords,
  type OwnAdvisory,
} from "./advisory-disposition";
import { AFTER_RUN_TARGET } from "./advisory-disposition-wire";
import type { AdvisoryDisposition } from "./advisory-disposition-shape";
import { advisoryPlace, routedDeferralLine } from "./advisory-lines";
import { handedReportLine, reportsEverHandedTo, type ProblemReportLog } from "./problem-report-holds";
import type { Task, TaskGraph } from "../types";

/** The packet section label. */
export const DECIDED_ADVISORIES_SECTION = "decided-advisories";

/**
 * The disposition records `task`'s reviewer packets are rendered over: those
 * its installed Review Run saw (none on a run installed before the count
 * existed, as its packets carried no section), else every record.
 */
export function packetDispositions(
  graph: Pick<TaskGraph, "advisory_dispositions">,
  task: Pick<Task, "review_run">,
): readonly AdvisoryDisposition[] {
  const records = graph.advisory_dispositions ?? [];
  const run = task.review_run;
  return run === undefined ? records : records.slice(0, "dispositions_seen" in run ? run.dispositions_seen ?? 0 : 0);
}

function decisionLabel(record: AdvisoryDisposition): string {
  if (record.decision !== "deferred") return record.decision;
  if (record.schemaVersion === 1) return record.target === null ? "deferred" : `deferred to "${record.target}"`;
  return record.target.kind === AFTER_RUN_TARGET ? "deferred past this run" : `deferred to ${record.target.taskId}`;
}

const ownClaim = (advisory: OwnAdvisory): string =>
  match(advisory.subject)
    .with({ kind: "finding" }, ({ finding }) => `${advisoryPlace(finding.file, finding.line)}: ${finding.claim}`)
    .with({ kind: "legacy-claim" }, ({ claim }) => claim)
    .exhaustive();

/**
 * The section text for `task`, or null when no decision concerns it: its own
 * advisories with a standing deferral or dismissal, then the advisories an
 * earlier Wave deferred to it. An advisory a reopening was for is issued as a
 * prior Finding instead (ADR-0176), so it is not listed as decided. Then the
 * Problem Reports handed to it (ADR-0193).
 */
export function renderDecidedAdvisories(
  graph: Pick<TaskGraph, "tasks"> & DecisionRecords & ProblemReportLog,
  task: Task,
): string | null {
  const view = { tasks: graph.tasks, advisory_dispositions: packetDispositions(graph, task), task_reopening_history: graph.task_reopening_history };
  const standing = standingDispositions(view);
  const decided = taskAdvisories([task]).flatMap((advisory) => {
    const record = governingDisposition(view, advisory, standing);
    return record === undefined || record.decision === "fixed"
      ? []
      : [`- ${advisory.identity} [${decisionLabel(record)}] ${ownClaim(advisory)}\n  Reason: ${record.reason}`];
  });
  const routed = inboundDeferrals(view, task.wave)
    .filter(({ targetTaskId }) => targetTaskId === task.id)
    .map(routedDeferralLine);
  const handed = reportsEverHandedTo(graph, task.id).map(handedReportLine);
  if (decided.length === 0 && routed.length === 0 && handed.length === 0) return null;
  return [
    `Decided advisories for Task ${task.id} (ADR-0131). The operator recorded these decisions on the TaskGraph.`,
    ...(decided.length === 0 ? [] : [
      "",
      "Decided on this Task. Do not raise one of these again unless you name what changed that defeats its reason;",
      "a Finding with the same file and claim takes the same decision.",
      ...decided,
    ]),
    ...(routed.length === 0 ? [] : [
      "",
      "Deferred to this Task by an earlier Wave. Judge whether this Task resolved each; if it did not, raise it as a Finding.",
      ...routed,
    ]),
    ...(handed.length === 0 ? [] : [
      "",
      "Problem Reports the operator handed to this Task (ADR-0193). Judge whether this Task repaired each; if it did not, raise it as a Finding.",
      ...handed,
    ]),
  ].join("\n");
}
