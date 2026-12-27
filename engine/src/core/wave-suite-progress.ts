/**
 * The order a completion suite runs its checks in, and what an operator who
 * follows it is told of each (loom#257): one JSON line when it starts, when it
 * ends, and when an earlier pass answers it. The lines tell what the process
 * did, not what the gate decides: that is the action on stdout. Pure.
 */

import { match } from "ts-pattern";
import {
  FULL_TIER_LINT_CHECK_ID,
  ownerCheckOf,
  type AuthorizedWaveCompletionCheck,
  type AuthorizedWaveCompletionSuite,
  type CompletionCheckId,
  type CompletionProcessOutcome,
  type OwnerVerificationCheck,
} from "./completion-suite";
import type { OrchestrationRunId } from "./orchestration-contract";

type ProjectCommandCheck = Extract<AuthorizedWaveCompletionCheck, { readonly kind: "project-command" }>;

/** One check of a running suite: its place among those that run, and its time limit when it has one. */
export type SuiteStep = Readonly<{ runId: OrchestrationRunId; checkId: CompletionCheckId; position: string; timeLimitMs?: number }>;
export type ProjectStep = SuiteStep & Readonly<{ check: ProjectCommandCheck }>;
export type OwnerStep = SuiteStep & Readonly<{ check: OwnerVerificationCheck }>;

/** The steps of a suite, in the order they run: the lint, the manifest's checks, then owner verification when it is authorized. */
export type SuiteSteps = Readonly<{ lint: SuiteStep; projects: readonly ProjectStep[]; owner: OwnerStep | null }>;

export function suiteSteps(suite: AuthorizedWaveCompletionSuite): SuiteSteps {
  const projects = suite.checks.filter((check): check is ProjectCommandCheck => check.kind === "project-command");
  const owner = ownerCheckOf(suite);
  const total = 1 + projects.length + (owner === undefined ? 0 : 1);
  const step = (checkId: CompletionCheckId, place: number): SuiteStep => ({ runId: suite.runId, checkId, position: `${place} of ${total}` });
  return {
    lint: step(FULL_TIER_LINT_CHECK_ID, 1),
    projects: projects.map((check, index) => ({ ...step(check.checkId, index + 2), timeLimitMs: check.timeoutMs, check })),
    owner: owner === undefined ? null : { ...step(owner.checkId, total), check: owner },
  };
}

/** Why the runner has no outcome to tell of a check: the kinds of its failure. */
export type NoOutcomeReason =
  | "invalid-runner-authority"
  | "path-rejected"
  | "report-reset-failed"
  | "containment-unsupported"
  | "cancelled"
  | "memory-exhausted"
  | "process-tree-survived"
  | "termination-unconfirmed";

/** How a check ended: the outcome its process left, or why there is none. */
export type SuiteCheckEnd = CompletionProcessOutcome | Readonly<{ kind: "no-outcome"; reason: NoOutcomeReason }>;

export type SuiteProgress =
  | Readonly<{ kind: "wave-suite-check-started" }>
  | Readonly<{ kind: "wave-suite-check-ended"; end: SuiteCheckEnd; durationMs: number }>
  | Readonly<{ kind: "wave-suite-check-reused"; reusedFrom: OrchestrationRunId }>;

function endText(end: SuiteCheckEnd): string {
  if (end.kind === "no-outcome") return `undecided: ${end.reason}`;
  if (end.kind === "spawn-failed") return "undecided: spawn-failed";
  if (end.timedOut) return "stopped at its time limit";
  if (end.signal !== null) return `ended by ${end.signal}`;
  if (end.exitCode === null) return "undecided: no exit code";
  const { kind } = end.report;
  return `exit ${end.exitCode}${kind === "missing" || kind === "unreadable" ? `, report ${kind}` : ""}`;
}

/** From this share of its limit on, a check that ended by itself is close enough to be stopped the next time the machine is busier. */
const LITTLE_ROOM = 0.9;

/** That a check's time limit leaves it little room, while there is still time to raise it; undefined when it has room, or did not end by itself. */
function roomNote(end: SuiteCheckEnd, durationMs: number, timeLimitMs: number | undefined): string | undefined {
  if (timeLimitMs === undefined || end.kind !== "observed" || end.timedOut || end.signal !== null) return undefined;
  if (durationMs < timeLimitMs * LITTLE_ROOM) return undefined;
  return `took ${durationMs} ms of its limit of ${timeLimitMs} ms, so a busier machine may stop it: the user can raise the limit ` +
    "for the Waves after this one (raise-time-limit, docs/reference/recovery.md)";
}

/** The line that says what became of a step at `atMs` (epoch milliseconds), without its newline. Total for any time a clock reads. */
export function suiteProgressLine({ runId, checkId, position, timeLimitMs }: SuiteStep, progress: SuiteProgress, atMs: number): string {
  const details = match(progress)
    // JSON leaves an undefined field out: the engine's own checks have no limit, and most checks no note.
    .with({ kind: "wave-suite-check-started" }, () => ({ timeLimitMs }))
    .with({ kind: "wave-suite-check-ended" }, ({ end, durationMs }) =>
      ({ outcome: endText(end), durationMs, note: roomNote(end, durationMs, timeLimitMs) }))
    .with({ kind: "wave-suite-check-reused" }, ({ reusedFrom }) => ({ reusedFrom }))
    .exhaustive();
  return JSON.stringify({ kind: progress.kind, at: new Date(atMs).toISOString(), runId, check: checkId, position, ...details });
}
