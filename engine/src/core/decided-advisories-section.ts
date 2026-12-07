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
  AFTER_RUN_TARGET,
  governingDisposition,
  inboundDeferrals,
  standingDispositions,
  taskAdvisories,
  type AdvisoryDisposition,
  type InboundDeferral,
  type OwnAdvisory,
} from "./advisory-disposition";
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

/** Where an advisory Finding points: `file:line`, its file, or that it names none. */
export function advisoryPlace(file: string | null, line: number | null): string {
  if (file === null) return "no file named";
  return line === null ? file : `${file}:${line}`;
}

const ownClaim = (advisory: OwnAdvisory): string =>
  match(advisory.subject)
    .with({ kind: "finding" }, ({ finding }) => `${advisoryPlace(finding.file, finding.line)}: ${finding.claim}`)
    .with({ kind: "legacy-claim" }, ({ claim }) => claim)
    .exhaustive();

/**
 * The section text for `task`, or null when no decision concerns it: its own
 * advisories with a standing deferral or dismissal, then the advisories an
 * earlier Wave deferred to it.
 */
export function renderDecidedAdvisories(
  graph: Pick<TaskGraph, "tasks" | "advisory_dispositions">,
  task: Task,
): string | null {
  const view = { tasks: graph.tasks, advisory_dispositions: packetDispositions(graph, task) };
  const standing = standingDispositions(view.advisory_dispositions);
  const decided = taskAdvisories([task]).flatMap((advisory) => {
    const record = governingDisposition(view, advisory, standing);
    return record === undefined || record.decision === "fixed"
      ? []
      : [`- ${advisory.identity} [${decisionLabel(record)}] ${ownClaim(advisory)}\n  Reason: ${record.reason}`];
  });
  const routed = inboundDeferrals(view, task.wave)
    .filter(({ targetTaskId }) => targetTaskId === task.id)
    .map(routedDeferralLine);
  if (decided.length === 0 && routed.length === 0) return null;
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
  ].join("\n");
}

/** One deferral routed to a Task, as its brief and its reviewers read it: where it came from, and why. */
export function routedDeferralLine({ identity, subject, deferral }: InboundDeferral): string {
  const source = subject.kind === "finding"
    ? `${subject.taskId}, ${advisoryPlace(subject.finding.file, subject.finding.line)}: ${subject.finding.claim}`
    : `Wave ${deferral.wave}'s spec-check: ${subject.claim}`;
  return `- ${identity} (deferred in Wave ${deferral.wave}) from ${source}\n  Deferred because: ${deferral.reason}`;
}
