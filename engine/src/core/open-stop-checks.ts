/**
 * The Open Stop Checks of an attempt (ADR-0171): the stop checks its last stop
 * let through without an answer. A check is open when it did not decide, or
 * when it failed and the stop went ahead all the same (its block cap, an agent
 * that had already ended, Pi).
 *
 * The stop leaves them in a runtime record named by the attempt's authority
 * digest, and `helper orchestration status` reads them back. A new attempt, or
 * a new TaskGraph, has another digest, so it can never show an older one's.
 * Nothing here is completion evidence (INV-3): no settlement, Proof, receipt
 * or Wave Gate reads it.
 *
 * The lint check is never listed: the settlement that follows the stop lints
 * the same files and refuses what it cannot judge (ADR-0164).
 *
 * Pure and total: no I/O, no clock, no throw.
 */

import { match } from "ts-pattern";
import type { Task, TaskGraph } from "../types";
import type { AffectedStopCheckNoteKind, StopCheckName } from "./affected-stop-check-types";
import type { ImplementationAuthorityDigest } from "./implementation-completion";
import type { LoomCommands } from "./loom-cli-command";
import { failure, isNonEmpty, success, type DomainResult, type NonEmpty } from "./orchestration-contract/identity";
import { isRecord } from "./plain-record";
import { exactKeys, type TaskRecordStopVerdict } from "./task-record";

/** What an Open Stop Check is about. `all` is a stop whose checks crashed as a whole. */
export const OPEN_STOP_CHECK_NAMES = Object.freeze(["acceptance", "affected", "mutation", "owner", "all"] as const satisfies readonly (StopCheckName | "all")[]);
export type OpenStopCheckName = (typeof OPEN_STOP_CHECK_NAMES)[number];

/** How a check stands that a stop let through. */
export type OpenStanding =
  | Readonly<{ kind: "undecided"; reason: string }>
  | Readonly<{ kind: "failed" }>;

export type OpenStopCheck = Readonly<{ check: OpenStopCheckName; standing: OpenStanding }>;

export const STILL_FAILED: OpenStanding = Object.freeze({ kind: "failed" });
export const undecided = (reason: string): OpenStanding => Object.freeze({ kind: "undecided", reason });

/** Whether an affected-check note leaves the check undecided, or says it had nothing to answer. */
export const AFFECTED_NOTE_LEAVES_OPEN: Readonly<Record<AffectedStopCheckNoteKind, boolean>> = Object.freeze({
  "no-changed-files": false,
  "zero-tests": false,
  "acceptance-red-excused": false,
  "only-unreached-test-support": false,
  "test-support-tests-outside-cwd": true,
  "timed-out": true,
  "killed": true,
  "no-readable-report": true,
  "start-failed": true,
  "did-not-complete": true,
  "budget-exhausted": true,
  "cap-reached": true,
  "counter-unreadable": true,
  "command-refused": true,
  "lock-held": true,
  "repository-unavailable": true,
  "crashed": true,
});

/** How a record check that failed stands: a check that never ran, or ran over other bytes, decided nothing. */
export const recordCauseStanding = ({ kind }: Readonly<{ kind: string }>): OpenStanding =>
  match(kind)
    .with("not-run", () => undecided("it never ran"))
    .with("stale", () => undecided("files it covers changed after it ran"))
    .otherwise(() => STILL_FAILED);

/** How a record check's verdict leaves it, or null when it is answered. */
export const recordStanding = <Cause extends Readonly<{ kind: string }>>(verdict: TaskRecordStopVerdict<Cause>): OpenStanding | null =>
  match<TaskRecordStopVerdict<Cause>, OpenStanding | null>(verdict)
    .with({ kind: "idle" }, { kind: "passed" }, () => null)
    .with({ kind: "note" }, ({ reason }) => undecided(reason))
    .with({ kind: "failing" }, ({ cause }) => recordCauseStanding(cause))
    .exhaustive();

/** `open` once `check` was run again and stands as `standing`; a check that was not open is not opened. */
export const restated = (open: readonly OpenStopCheck[], check: OpenStopCheckName, standing: OpenStanding | null): readonly OpenStopCheck[] =>
  open.flatMap((entry) => {
    if (entry.check !== check) return [entry];
    return standing === null ? [] : [Object.freeze({ check, standing })];
  });

// --- The record ---

const RECORD_KIND = "loom-open-stop-checks";
const RECORD_VERSION = 1;

/** The record's bytes. Equal records serialize to equal bytes. */
export const openStopChecksJson = (attempt: ImplementationAuthorityDigest, open: readonly OpenStopCheck[]): string =>
  JSON.stringify({ schemaVersion: RECORD_VERSION, kind: RECORD_KIND, attempt, open });

function parseStanding(raw: unknown, path: string): DomainResult<OpenStanding, string> {
  if (!isRecord(raw)) return failure(`${path} must be an object`);
  if (raw.kind === "failed") {
    const shape = exactKeys(raw, ["kind"], path);
    return shape === null ? success(STILL_FAILED) : failure(shape);
  }
  if (raw.kind !== "undecided") return failure(`${path}.kind must be "undecided" or "failed"`);
  const shape = exactKeys(raw, ["kind", "reason"], path);
  if (shape !== null) return failure(shape);
  return typeof raw.reason === "string" ? success(undecided(raw.reason)) : failure(`${path}.reason must be a string`);
}

function parseEntry(raw: unknown, path: string): DomainResult<OpenStopCheck, string> {
  if (!isRecord(raw)) return failure(`${path} must be an object`);
  const shape = exactKeys(raw, ["check", "standing"], path);
  if (shape !== null) return failure(shape);
  const check = OPEN_STOP_CHECK_NAMES.find((name) => name === raw.check);
  if (check === undefined) return failure(`${path}.check must be one of ${OPEN_STOP_CHECK_NAMES.join(", ")}`);
  const standing = parseStanding(raw.standing, `${path}.standing`);
  return standing.ok ? success(Object.freeze({ check, standing: standing.value })) : standing;
}

/** The record of `attempt`, or the first reason `raw` is not it. */
export function parseOpenStopChecks(raw: unknown, attempt: ImplementationAuthorityDigest): DomainResult<readonly OpenStopCheck[], string> {
  if (!isRecord(raw)) return failure("the record must be an object");
  const shape = exactKeys(raw, ["schemaVersion", "kind", "attempt", "open"], "the record");
  if (shape !== null) return failure(shape);
  if (raw.schemaVersion !== RECORD_VERSION || raw.kind !== RECORD_KIND) return failure(`the record must be a version ${RECORD_VERSION} ${RECORD_KIND}`);
  if (raw.attempt !== attempt) return failure("the record is another attempt's");
  if (!Array.isArray(raw.open)) return failure("the record's open must be an array");
  const open: OpenStopCheck[] = [];
  for (const [index, entry] of (raw.open as readonly unknown[]).entries()) {
    const parsed = parseEntry(entry, `open[${index}]`);
    if (!parsed.ok) return parsed;
    open.push(parsed.value);
  }
  return success(Object.freeze(open));
}

// --- What status shows ---

/** The Task's attempt whose stop spoke last: the one in flight, else the last one settled. */
export const latestAttemptOf = (task: Task): ImplementationAuthorityDigest | null =>
  task.active_implementation_attempt?.authorityDigest ?? task.implementation_attempt_history?.at(-1)?.authorityDigest ?? null;

/** One Task of the current Wave and its latest attempt. */
export type AttemptedTask = Readonly<{ taskId: string; attempt: ImplementationAuthorityDigest }>;

/** The Tasks whose open checks still matter: attempted, in the current execute Wave, and not completed by its Wave Gate. */
export function tasksWithOpenChecks(graph: TaskGraph): readonly AttemptedTask[] {
  if (graph.current_phase !== "execute") return [];
  return graph.tasks.flatMap((task) => {
    const attempt = task.wave === graph.current_wave && task.status !== "completed" ? latestAttemptOf(task) : null;
    return attempt === null ? [] : [Object.freeze({ taskId: task.id, attempt })];
  });
}

/** What was read for one Task. */
export type ObservedOpenChecks = Readonly<{ taskId: string; open: DomainResult<readonly OpenStopCheck[], string> }>;

/** One open check as status reports it, with who answers it or what does. */
export type ReportedOpenCheck = OpenStopCheck & Readonly<{ answer: string }>;

export type OpenStopChecksReport =
  | Readonly<{ kind: "not-observed"; reason: string }>
  | Readonly<{
      kind: "observed";
      tasks: readonly Readonly<{ taskId: string; open: NonEmpty<ReportedOpenCheck> }>[];
      /** Every Task whose record could not be read, and why. */
      unreadable: readonly Readonly<{ taskId: string; reason: string }>[];
    }>;

export const openStopChecksNotObserved = (reason: string): OpenStopChecksReport => Object.freeze({ kind: "not-observed", reason });

const answerOf = (taskId: string, check: OpenStopCheckName, commands: Pick<LoomCommands, "mutationCheck" | "ownerCheck">): string =>
  match(check)
    .with("acceptance", () => "the Wave Gate runs these tests")
    .with("affected", () => "only the Wave's own checks can still run these tests")
    .with("mutation", () => `nothing later decides it; run ${commands.mutationCheck(taskId)}`)
    .with("owner", () => `the Wave Gate verifies it; to know now, run ${commands.ownerCheck(taskId)}`)
    .with("all", () => "the Wave Gate still judges the Task")
    .exhaustive();

export function openStopChecksReport(
  observed: readonly ObservedOpenChecks[],
  commands: Pick<LoomCommands, "mutationCheck" | "ownerCheck">,
): OpenStopChecksReport {
  return Object.freeze({
    kind: "observed",
    tasks: Object.freeze(observed.flatMap(({ taskId, open }) => {
      const reported = open.ok ? open.value.map((entry) => Object.freeze({ ...entry, answer: answerOf(taskId, entry.check, commands) })) : [];
      return isNonEmpty(reported) ? [Object.freeze({ taskId, open: reported })] : [];
    })),
    unreadable: Object.freeze(observed.flatMap(({ taskId, open }) => open.ok ? [] : [Object.freeze({ taskId, reason: open.error })])),
  });
}

const CHECK_TEXT: Readonly<Record<OpenStopCheckName, string>> = Object.freeze({
  acceptance: "acceptance tests",
  affected: "affected tests",
  mutation: "Task mutation check",
  owner: "Task owner check",
  all: "stop checks",
});

const renderStanding = (standing: OpenStanding): string => standing.kind === "failed" ? "failed" : `undecided, ${standing.reason}`;

/** The human status lines for the report. */
export function renderOpenStopChecks(report: OpenStopChecksReport): readonly string[] {
  if (report.kind === "not-observed") return [`- openStopChecks: not observed (${report.reason})`];
  const lines = [
    ...report.tasks.flatMap(({ taskId, open }) =>
      open.map(({ check, standing, answer }) => `  - ${taskId} ${CHECK_TEXT[check]}: ${renderStanding(standing)} — ${answer}`)),
    ...report.unreadable.map(({ taskId, reason }) => `  - ${taskId}: its record cannot be read (${reason})`),
  ];
  return lines.length === 0 ? ["- openStopChecks: none"] : ["- openStopChecks (never blocking):", ...lines];
}
