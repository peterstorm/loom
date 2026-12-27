/**
 * What an operator who follows a running completion suite is told of each
 * check (loom#257): one JSON line when it starts, when it ends, and when an
 * earlier pass answers it. The lines tell what the process did, not what the
 * gate decides: that is the action on stdout. Pure.
 */

import { match } from "ts-pattern";
import type { AuthorizedWaveCompletionSuite, CompletionCheckId, CompletionProcessOutcome } from "./completion-suite";
import type { OrchestrationRunId } from "./orchestration-contract";

/** How a check ended: the outcome its process left, or why the runner has none to tell. */
export type SuiteCheckEnd = CompletionProcessOutcome | Readonly<{ kind: "no-outcome"; reason: string }>;

export type SuiteProgress =
  | Readonly<{ kind: "wave-suite-check-started" }>
  | Readonly<{ kind: "wave-suite-check-ended"; end: SuiteCheckEnd; durationMs: number }>
  | Readonly<{ kind: "wave-suite-check-reused"; reusedFrom: OrchestrationRunId }>;

/** The parts of a suite its lines are written from. */
export type FollowedSuite = Pick<AuthorizedWaveCompletionSuite, "runId" | "checks">;

/** The suite's checks in the order they run: owner verification comes last. */
const runOrder = ({ checks }: FollowedSuite) => [
  ...checks.filter(({ kind }) => kind !== "engine-owner-verification"),
  ...checks.filter(({ kind }) => kind === "engine-owner-verification"),
];

function endText(end: SuiteCheckEnd): string {
  if (end.kind === "no-outcome") return `undecided: ${end.reason}`;
  if (end.kind === "spawn-failed") return "undecided: spawn-failed";
  if (end.timedOut) return "stopped at its time limit";
  if (end.signal !== null) return `ended by ${end.signal}`;
  if (end.exitCode === null) return "undecided: no exit code";
  const { kind } = end.report;
  return `exit ${end.exitCode}${kind === "missing" || kind === "unreadable" ? `, report ${kind}` : ""}`;
}

/** The line that says what became of `checkId` at `atMs` (epoch milliseconds), without its newline. */
export function suiteProgressLine(suite: FollowedSuite, checkId: CompletionCheckId, progress: SuiteProgress, atMs: number): string {
  const order = runOrder(suite);
  const index = order.findIndex((candidate) => candidate.checkId === checkId);
  const check = order[index];
  const details = match(progress)
    // JSON leaves an undefined limit out: the engine's own checks have none.
    .with({ kind: "wave-suite-check-started" }, () => ({ timeLimitMs: check?.kind === "project-command" ? check.timeoutMs : undefined }))
    .with({ kind: "wave-suite-check-ended" }, ({ end, durationMs }) => ({ outcome: endText(end), durationMs }))
    .with({ kind: "wave-suite-check-reused" }, ({ reusedFrom }) => ({ reusedFrom }))
    .exhaustive();
  return JSON.stringify({
    kind: progress.kind,
    at: new Date(atMs).toISOString(),
    runId: suite.runId,
    check: checkId,
    position: `${index + 1} of ${order.length}`,
    ...details,
  });
}
