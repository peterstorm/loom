/**
 * The one engine call that drives an orchestration run at a time (loom#539,
 * ADR-0201): what its record in the Run Directory holds, and whether another
 * call may take the run. The shell (`orchestration/run-call.ts`) reads the
 * record and observes its process; this module reads nothing.
 */

import { match } from "ts-pattern";
import { failure, success, type DomainResult } from "./orchestration-contract/identity";
import { hasExactPlainKeys } from "./plain-record";
import { parseHostIdentity, renderHostIdentity, type HostIdentity, type HostProcessObservation } from "./roster-liveness";

/** The record of the call that drives the run, in the Run Directory. */
export const RUN_CALL_FILE = "call.json";
/** The short lock under which the record is read and replaced. */
export const RUN_CALL_LOCK = "call.lock";

/** Whether a Run Directory entry is the call record, its lock, or a leaf either is written through. */
export const isRunCallEntry = (name: string): boolean =>
  [RUN_CALL_FILE, RUN_CALL_LOCK].some((own) => name === own || name.startsWith(`${own}.`));

/** The operations that hold a run while they work on it. */
export const RUN_CALL_OPERATIONS = Object.freeze(["start", "resume", "decide", "submit", "restart", "recover-orphan", "abandon"] as const);
export type RunCallOperation = (typeof RUN_CALL_OPERATIONS)[number];

export type RunCall = Readonly<{
  operation: RunCallOperation;
  host: HostIdentity;
  startedAtMs: number;
  /** The first process of the last command the call started, which may have ended. Its pid is also the number of the command's process group. */
  command: HostIdentity | null;
}>;

/** The process group of a command whose call is gone: it `runs` still, or it `may-run` and why that cannot be told. */
export type LeftCommand =
  | Readonly<{ kind: "runs"; group: number }>
  | Readonly<{ kind: "may-run"; group: number; reason: string }>;

/** What the shell found where the record is kept. */
export type RunCallObservation =
  | Readonly<{ kind: "none" }>
  | Readonly<{ kind: "unreadable"; reason: string }>
  | Readonly<{ kind: "recorded"; call: RunCall; process: Exclude<HostProcessObservation, { readonly kind: "exited" }> }>
  | Readonly<{ kind: "holder-exited"; call: RunCall; left: LeftCommand | null }>;

/** Why a call may not work on the run now. Nothing of the run was changed. */
export type RunCallRefusal =
  | Readonly<{ kind: "running"; holder: RunCall }>
  | Readonly<{ kind: "command-left"; holder: RunCall; left: LeftCommand }>
  | Readonly<{ kind: "unobservable"; holder: RunCall; reason: string }>
  | Readonly<{ kind: "unreadable"; reason: string }>
  /** The run could not be locked, or the record not written. */
  | Readonly<{ kind: "unavailable"; reason: string }>;

/**
 * Why a call may take the run: nobody has it, the call that had it is gone, or
 * it is `abandon`, which goes ahead (`forced-…`) where that cannot be told, and
 * also when a command of the lost call is `left`.
 */
export type RunCallTake =
  | Readonly<{ kind: "free" }>
  | Readonly<{ kind: "holder-exited"; holder: RunCall; left: LeftCommand | null }>
  | Readonly<{ kind: "forced-past-unobservable"; holder: RunCall; reason: string }>
  | Readonly<{ kind: "forced-past-unreadable"; reason: string }>;

export type RunCallDecision =
  | Readonly<{ kind: "take"; why: RunCallTake }>
  | Readonly<{ kind: "refuse"; refusal: RunCallRefusal }>;

export const renderRunCall = ({ operation, host, startedAtMs, command }: RunCall): string =>
  JSON.stringify({
    schemaVersion: 1, operation, host: renderHostIdentity(host), startedAtMs,
    ...(command === null ? {} : { command: renderHostIdentity(command) }),
  });

const RECORD_KEYS = ["schemaVersion", "operation", "host", "startedAtMs"] as const;

const MAXIMUM_DATE_MS = 8_640_000_000_000_000;

/** The call a record names; null for a record without content, which a power loss leaves of one that was being written. */
export function parseRunCall(text: string): DomainResult<RunCall | null, string> {
  if (text.replaceAll("\0", "").trim() === "") return success(null);
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return failure("it is not JSON");
  }
  if (!(hasExactPlainKeys(raw, RECORD_KEYS) || hasExactPlainKeys(raw, [...RECORD_KEYS, "command"])) || raw["schemaVersion"] !== 1) {
    return failure("it is not a call record this engine knows");
  }
  const command = typeof raw["command"] === "string" ? parseHostIdentity(raw["command"]) : null;
  if ("command" in raw && command === null) return failure("it does not say which command the call ran");
  const operation = RUN_CALL_OPERATIONS.find((known) => known === raw["operation"]);
  const host = typeof raw["host"] === "string" ? parseHostIdentity(raw["host"]) : null;
  const startedAtMs = raw["startedAtMs"];
  if (operation === undefined || host === null) return failure("it names no known operation or no process");
  if (typeof startedAtMs !== "number" || !Number.isInteger(startedAtMs) || startedAtMs < 0 || startedAtMs > MAXIMUM_DATE_MS) {
    return failure("it does not say when the call started");
  }
  return success(Object.freeze({ operation, host, startedAtMs, command }));
}

const take = (why: RunCallTake): RunCallDecision => ({ kind: "take", why });

/**
 * Whether `operation` may take the run. Only a holder known to be gone gives
 * way: where that cannot be told, waiting for a person costs minutes and a
 * second suite beside the first can cost the run. The same holds for a command
 * the lost call left. It is never ended from here, on the word of a file.
 * Abandoning is the exception, so that a run can always be ended: only a holder
 * known to run stops it.
 */
export function decideRunCall(operation: RunCallOperation, observed: RunCallObservation): RunCallDecision {
  const unsure = (forced: RunCallTake, refusal: RunCallRefusal): RunCallDecision =>
    operation === "abandon" ? take(forced) : { kind: "refuse", refusal };
  return match(observed)
    .returnType<RunCallDecision>()
    .with({ kind: "none" }, () => take({ kind: "free" }))
    .with({ kind: "unreadable" }, ({ reason }) => unsure({ kind: "forced-past-unreadable", reason }, { kind: "unreadable", reason }))
    .with({ kind: "holder-exited" }, ({ call, left }) => {
      const taken: RunCallTake = { kind: "holder-exited", holder: call, left };
      return left === null ? take(taken) : unsure(taken, { kind: "command-left", holder: call, left });
    })
    .with({ kind: "recorded", process: { kind: "running" } }, ({ call }) => ({ kind: "refuse", refusal: { kind: "running", holder: call } }))
    .with({ kind: "recorded", process: { kind: "unobservable" } }, ({ call, process: { reason } }) =>
      unsure({ kind: "forced-past-unobservable", holder: call, reason }, { kind: "unobservable", holder: call, reason }))
    .exhaustive();
}

const sinceIso = ({ startedAtMs }: RunCall): string => new Date(startedAtMs).toISOString();

/** What is known of a command a lost call left, and how to end it. */
const describeLeft = (left: LeftCommand): string => match(left)
  .with({ kind: "runs" }, ({ group }) => `a command it started still runs in process group ${group}; \`kill -- -${group}\` ends it`)
  .with({ kind: "may-run" }, ({ group, reason }) =>
    `a command it started may still run in process group ${group} (${reason}); \`pgrep -l -g ${group}\` lists the group, and \`kill -- -${group}\` ends it`)
  .exhaustive();

/** What the operator is told of a run taken from another call; null when nobody had it. */
export function runCallTakeNotice(runId: string, why: RunCallTake): object | null {
  const named = (holder: RunCall) => ({ operation: holder.operation, pid: holder.host.pid, since: sinceIso(holder) });
  return match(why)
    .returnType<object | null>()
    .with({ kind: "free" }, () => null)
    .with({ kind: "holder-exited" }, ({ holder, left }) => ({ kind: "run-call-taken-over", runId, ...named(holder),
      note: `that call ended without finishing${left === null ? "" : `; ${describeLeft(left)}`}` }))
    .with({ kind: "forced-past-unobservable" }, ({ holder, reason }) => ({ kind: "run-call-forced", runId, ...named(holder), reason,
      note: "whether that call has ended cannot be told; it may still be working on the run" }))
    .with({ kind: "forced-past-unreadable" }, ({ reason }) => ({ kind: "run-call-forced", runId, reason,
      note: "the record of the call that has the run cannot be read; a call may still be working on the run" }))
    .exhaustive();
}

/** A call in words: its operation, its process and since when. */
const describeRunCall = (call: RunCall): string =>
  `\`${call.operation}\` (process ${call.host.pid}, since ${sinceIso(call)})`;

/** The refusal in words, with the way out. `record` is the path of the record. */
export function describeRunCallRefusal(runId: string, refusal: RunCallRefusal, record: string): string {
  const why = match(refusal)
    .with({ kind: "running" }, ({ holder }) =>
      `${describeRunCall(holder)} is still working on it. Wait for that call to finish. If it hangs, end it with \`kill ${holder.host.pid}\`, ` +
      `which ends the check it runs too, then repeat this command. If process ${holder.host.pid} is not that call, remove ${record}`)
    .with({ kind: "command-left" }, ({ holder, left }) =>
      `${describeRunCall(holder)} ended without finishing, and ${describeLeft(left)}. Wait for it to end, or end it, then repeat this command. ` +
      `If the processes in that group are not the command's, remove ${record}`)
    .with({ kind: "unobservable" }, ({ holder, reason }) =>
      `${describeRunCall(holder)} has it, and whether that process still runs cannot be told (${reason}). ` +
      `Once you know it has ended, remove ${record}`)
    .with({ kind: "unreadable" }, ({ reason }) =>
      `the record of the call that has it cannot be read: ${reason}. Once you know that no call works on this run, remove ${record}`)
    .with({ kind: "unavailable" }, ({ reason }) => `whether another call has it cannot be recorded in ${record}: ${reason}`)
    .exhaustive();
  return `run ${runId} takes one call at a time, and nothing was changed: ${why}`;
}
