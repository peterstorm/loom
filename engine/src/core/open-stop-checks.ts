/**
 * The Open Stop Checks of an attempt (ADR-0171): the stop checks its last stop
 * found without an answer. A check is open when it did not decide or when it
 * failed, whether that stop went ahead or was held: an agent that is held
 * replaces them at its next stop, and one that had already ended has none.
 *
 * The stop leaves them in a runtime record named by the attempt's authority
 * digest, and `helper orchestration status` reads them back. A new attempt, or
 * a new TaskGraph, has another digest, so it can never show an older one's.
 * The record also counts the attempt's stops that held the agent (ADR-0216),
 * and stays while that count is above zero, even when no check is open.
 * Nothing here is completion evidence (INV-3): no settlement, Proof, receipt
 * or Wave Gate reads it.
 *
 * The lint check is never listed: the settlement that follows the stop lints
 * the same files and refuses what it cannot judge (ADR-0164).
 *
 * Pure and total: no I/O, no clock, no throw.
 */

import { match, P } from "ts-pattern";
import type { TaskGraph } from "../types";
import { STOP_CHECK_NAMES, type AffectedStopCheckNoteKind, type StopCheckName } from "./affected-stop-check-types";
import { latestAttemptOf, type LatestAttempt } from "./attempt-worktree";
import type { ImplementationAuthorityDigest } from "./implementation-completion";
import type { LoomCommands } from "./loom-cli-command";
import { failure, isNonEmpty, success, type DomainResult, type NonEmpty } from "./orchestration-contract/identity";
import { isRecord } from "./plain-record";
import type { TaskMutationBlockCause } from "./task-mutation-check";
import type { TaskOwnerCheckBlockCause } from "./task-owner-check";
import { exactKeys, type TaskRecordFinding } from "./task-record";

/** The stop checks a stop can leave open: every one but lint. */
export type OpenableCheck = Exclude<StopCheckName, "lint">;
export const OPENABLE_CHECKS: readonly OpenableCheck[] = Object.freeze(STOP_CHECK_NAMES.filter((name): name is OpenableCheck => name !== "lint"));

/** What an Open Stop Check is about. `all` is a stop whose checks crashed as a whole, and then the only entry. */
export type OpenStopCheckName = OpenableCheck | "all";
const NAMES: readonly OpenStopCheckName[] = Object.freeze([...OPENABLE_CHECKS, "all"]);

/** How an open check stands. */
export type OpenStanding =
  | Readonly<{ kind: "undecided"; reason: string }>
  | Readonly<{ kind: "failed" }>;

export type OpenStopCheck = Readonly<{ check: OpenStopCheckName; standing: OpenStanding }>;

export const STILL_FAILED: OpenStanding = Object.freeze({ kind: "failed" });
export const undecided = (reason: string): OpenStanding => Object.freeze({ kind: "undecided", reason });

/** Whether an affected-check note leaves the check undecided, or says it had nothing to answer. */
export const AFFECTED_NOTE_LEAVES_OPEN: Readonly<Record<AffectedStopCheckNoteKind, boolean>> = Object.freeze({
  "no-changed-files": false,
  "other-toolchain": true,
  "zero-tests": false,
  "acceptance-red-excused": false,
  "only-unreached-test-support": false,
  "test-support-tests-outside-cwd": true,
  "timed-out": true,
  "killed": true,
  "no-readable-report": true,
  "failed-exit": true,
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

/** Every reason a record check blocks a stop for. */
export type RecordBlockCause = TaskMutationBlockCause | TaskOwnerCheckBlockCause;

/** How a record check that blocks stands: a check that never ran, or ran over other bytes, decided nothing. */
export const recordCauseStanding = (cause: RecordBlockCause): OpenStanding =>
  match(cause)
    .with({ kind: "not-run" }, () => undecided("it never ran"))
    .with({ kind: "stale" }, () => undecided("files it covers changed after it ran"))
    .with({ kind: "survivors" }, { kind: "findings" }, () => STILL_FAILED)
    .exhaustive();

/** How a record check stands once a run found `finding`, or null when it is answered. */
export const findingStanding = (finding: TaskRecordFinding<RecordBlockCause>): OpenStanding | null =>
  match(finding)
    .returnType<OpenStanding | null>()
    .with({ kind: "passed" }, { kind: "reported" }, () => null)
    .with({ kind: "undecided" }, ({ reason }) => undecided(reason))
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

/** How a stop ended for its agent: held open to work on, or let through. */
export type StopEnd = "held" | "went-ahead";

/** How many stops held an agent: a non-negative safe integer. Made only by `parseHoldCount` and `oneMoreHold`. */
export type HoldCount = number & { readonly __brand: "HoldCount" };

/** `raw` as a hold count, or null when it is none. */
export const parseHoldCount = (raw: unknown): HoldCount | null =>
  typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0 ? raw as HoldCount : null;

export const NO_HOLDS = 0 as HoldCount;

/** The count with one more hold. It stops at the largest safe integer, so every count can be read back. */
export const oneMoreHold = (holds: HoldCount): HoldCount => Math.min(holds + 1, Number.MAX_SAFE_INTEGER) as HoldCount;

/** What is kept of an attempt's stops: what the last one left open, and how many of them held the agent (ADR-0216). */
export type KeptStopChecks = Readonly<{ open: readonly OpenStopCheck[]; holds: HoldCount }>;

export const NOTHING_KEPT: KeptStopChecks = Object.freeze({ open: Object.freeze([]), holds: NO_HOLDS });

/** The record's bytes. Equal records serialize to equal bytes; a count of no holds is left out. */
export const openStopChecksJson = (attempt: ImplementationAuthorityDigest, { open, holds }: KeptStopChecks): string =>
  JSON.stringify({ schemaVersion: RECORD_VERSION, kind: RECORD_KIND, attempt, open, ...(holds === 0 ? {} : { holds }) });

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
  const check = NAMES.find((name) => name === raw.check);
  if (check === undefined) return failure(`${path}.check must be one of ${NAMES.join(", ")}`);
  const standing = parseStanding(raw.standing, `${path}.standing`);
  return standing.ok ? success(Object.freeze({ check, standing: standing.value })) : standing;
}

/** The record of `attempt`, or the first reason `raw` is not it. */
export function parseOpenStopChecks(raw: unknown, attempt: ImplementationAuthorityDigest): DomainResult<KeptStopChecks, string> {
  if (!isRecord(raw)) return failure("the record must be an object");
  const counted = Object.hasOwn(raw, "holds");
  const shape = exactKeys(raw, ["schemaVersion", "kind", "attempt", "open", ...(counted ? ["holds"] : [])], "the record");
  if (shape !== null) return failure(shape);
  if (raw.schemaVersion !== RECORD_VERSION || raw.kind !== RECORD_KIND) return failure(`the record must be a version ${RECORD_VERSION} ${RECORD_KIND}`);
  if (raw.attempt !== attempt) return failure("the record is another attempt's");
  const holds = counted ? parseHoldCount(raw.holds) : NO_HOLDS;
  if (holds === null || (counted && holds === NO_HOLDS)) return failure("the record's holds must be a positive integer");
  const open = parseOpenEntries(raw.open);
  return open.ok ? success(Object.freeze({ open: open.value, holds })) : open;
}

function parseOpenEntries(raw: unknown): DomainResult<readonly OpenStopCheck[], string> {
  if (!Array.isArray(raw)) return failure("the record's open must be an array");
  const open: OpenStopCheck[] = [];
  for (const [index, entry] of (raw as readonly unknown[]).entries()) {
    const parsed = parseEntry(entry, `open[${index}]`);
    if (!parsed.ok) return parsed;
    const { check } = parsed.value;
    if (open.some((earlier) => earlier.check === check)) return failure(`the record names ${check} twice`);
    open.push(parsed.value);
  }
  if (open.length > 1 && open.some(({ check }) => check === "all")) return failure("the record names all beside single checks");
  return success(Object.freeze(open));
}

// --- What status shows ---

/** One Task of the current Wave and its latest attempt. */
export type AttemptedTask = LatestAttempt & Readonly<{ taskId: string }>;

/** The Tasks whose open checks still matter: attempted, in the current execute Wave, and not completed by its Wave Gate. */
export function tasksWithOpenChecks(graph: TaskGraph): readonly AttemptedTask[] {
  if (graph.current_phase !== "execute") return [];
  return graph.tasks.flatMap((task) => {
    const latest = task.wave === graph.current_wave && task.status !== "completed" ? latestAttemptOf(graph, task) : null;
    return latest === null ? [] : [Object.freeze({ taskId: task.id, ...latest })];
  });
}

/** What was read for one Task, and whether a check run now would read its latest attempt's code. */
export type ObservedOpenChecks = Readonly<{ taskId: string; reachable: boolean; kept: DomainResult<KeptStopChecks, string> }>;

/** One open check as status reports it, with who answers it or what does. */
export type ReportedOpenCheck = OpenStopCheck & Readonly<{ answer: string }>;

export type OpenStopChecksReport =
  | Readonly<{ kind: "not-observed"; reason: string }>
  | Readonly<{
      kind: "observed";
      tasks: readonly Readonly<{ taskId: string; open: NonEmpty<ReportedOpenCheck> }>[];
      /** Every Task whose agent a stop held, how often, and whether its last stop left a check open. */
      held: readonly Readonly<{ taskId: string; holds: number; leftOpen: boolean }>[];
      /** Every Task whose record could not be read, and why. */
      unreadable: readonly Readonly<{ taskId: string; reason: string }>[];
    }>;

export const openStopChecksNotObserved = (reason: string): OpenStopChecksReport => Object.freeze({ kind: "not-observed", reason });

const answerOf = ({ taskId, reachable }: ObservedOpenChecks, check: OpenStopCheckName, commands: Pick<LoomCommands, "mutationCheck" | "ownerCheck">): string =>
  match({ check, reachable })
    .with({ check: "acceptance" }, () => "the Wave Gate runs these tests")
    .with({ check: "affected" }, () => "only the Wave's own checks can still run these tests")
    .with({ check: P.union("mutation", "owner"), reachable: false }, () => "that attempt's files were never installed; the Task's next attempt is checked anew")
    .with({ check: "mutation" }, () => `nothing later decides it; run ${commands.mutationCheck(taskId)}`)
    .with({ check: "owner" }, () => `the Wave Gate verifies it; to know now, run ${commands.ownerCheck(taskId)}`)
    .with({ check: "all" }, () => "the Wave Gate still judges the Task")
    .exhaustive();

export function openStopChecksReport(
  observed: readonly ObservedOpenChecks[],
  commands: Pick<LoomCommands, "mutationCheck" | "ownerCheck">,
): OpenStopChecksReport {
  return Object.freeze({
    kind: "observed",
    tasks: Object.freeze(observed.flatMap((task) => {
      const { taskId, kept } = task;
      const reported = kept.ok ? kept.value.open.map((entry) => Object.freeze({ ...entry, answer: answerOf(task, entry.check, commands) })) : [];
      return isNonEmpty(reported) ? [Object.freeze({ taskId, open: reported })] : [];
    })),
    held: Object.freeze(observed.flatMap(({ taskId, kept }) => kept.ok && kept.value.holds > 0
      ? [Object.freeze({ taskId, holds: kept.value.holds, leftOpen: kept.value.open.length > 0 })]
      : [])),
    unreadable: Object.freeze(observed.flatMap(({ taskId, kept }) => kept.ok ? [] : [Object.freeze({ taskId, reason: kept.error })])),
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
    ...report.held.map(({ taskId, holds, leftOpen }) =>
      `  - ${taskId}: its stops were held ${holds} time(s), and ${leftOpen ? "what is listed above is still open" : "none of these checks is open now"}`),
    ...report.unreadable.map(({ taskId, reason }) => `  - ${taskId}: its record cannot be read (${reason})`),
  ];
  return lines.length === 0 ? ["- openStopChecks: none"] : ["- openStopChecks (never blocking):", ...lines];
}
