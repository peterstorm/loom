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

export type RunCall = Readonly<{ operation: RunCallOperation; host: HostIdentity; startedAtMs: number }>;

/** What the shell found where the record is kept. */
export type RunCallObservation =
  | Readonly<{ kind: "none" }>
  | Readonly<{ kind: "unreadable"; reason: string }>
  | Readonly<{ kind: "recorded"; call: RunCall; process: HostProcessObservation }>;

/** Why a call may not work on the run now. Nothing of the run was changed. */
export type RunCallRefusal =
  | Readonly<{ kind: "running"; holder: RunCall }>
  | Readonly<{ kind: "unobservable"; holder: RunCall; reason: string }>
  | Readonly<{ kind: "unreadable"; reason: string }>
  /** The record could not be read or written at all. */
  | Readonly<{ kind: "unavailable"; reason: string }>;

/** `after` is the call that ended without giving the run back, when there was one. */
export type RunCallDecision =
  | Readonly<{ kind: "take"; after: RunCall | null }>
  | Readonly<{ kind: "refuse"; refusal: RunCallRefusal }>;

export const renderRunCall = ({ operation, host, startedAtMs }: RunCall): string =>
  JSON.stringify({ schemaVersion: 1, operation, host: renderHostIdentity(host), startedAtMs });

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
  if (!hasExactPlainKeys(raw, ["schemaVersion", "operation", "host", "startedAtMs"]) || raw["schemaVersion"] !== 1) {
    return failure("it is not a call record this engine knows");
  }
  const operation = RUN_CALL_OPERATIONS.find((known) => known === raw["operation"]);
  const host = typeof raw["host"] === "string" ? parseHostIdentity(raw["host"]) : null;
  const startedAtMs = raw["startedAtMs"];
  if (operation === undefined || host === null) return failure("it names no known operation or no process");
  if (typeof startedAtMs !== "number" || !Number.isInteger(startedAtMs) || startedAtMs < 0 || startedAtMs > MAXIMUM_DATE_MS) {
    return failure("it does not say when the call started");
  }
  return success(Object.freeze({ operation, host, startedAtMs }));
}

const take = (after: RunCall | null): RunCallDecision => ({ kind: "take", after });

/**
 * Whether `operation` may take the run. Only a holder known to be gone gives
 * way: where that cannot be told, waiting for a person costs minutes and a
 * second suite beside the first can cost the run. Abandoning is the exception,
 * so that a run can always be ended: only a holder known to run stops it.
 */
export function decideRunCall(operation: RunCallOperation, observed: RunCallObservation): RunCallDecision {
  const unsure = (holder: RunCall | null, refusal: RunCallRefusal): RunCallDecision =>
    operation === "abandon" ? take(holder) : { kind: "refuse", refusal };
  return match(observed)
    .returnType<RunCallDecision>()
    .with({ kind: "none" }, () => take(null))
    .with({ kind: "unreadable" }, ({ reason }) => unsure(null, { kind: "unreadable", reason }))
    .with({ kind: "recorded", process: { kind: "exited" } }, ({ call }) => take(call))
    .with({ kind: "recorded", process: { kind: "running" } }, ({ call }) => ({ kind: "refuse", refusal: { kind: "running", holder: call } }))
    .with({ kind: "recorded", process: { kind: "unobservable" } }, ({ call, process: { reason } }) =>
      unsure(call, { kind: "unobservable", holder: call, reason }))
    .exhaustive();
}

/** A call in words: its operation, its process and since when. */
export const describeRunCall = ({ operation, host, startedAtMs }: RunCall): string =>
  `\`${operation}\` (process ${host.pid}, since ${new Date(startedAtMs).toISOString()})`;

/** The refusal in words, with the way out. `record` is the path of the record. */
export function describeRunCallRefusal(runId: string, refusal: RunCallRefusal, record: string): string {
  const why = match(refusal)
    .with({ kind: "running" }, ({ holder }) =>
      `${describeRunCall(holder)} is still working on it. Wait for that call to finish. If it hangs, end it with \`kill ${holder.host.pid}\`, ` +
      `and any check it leaves running, then repeat this command. If process ${holder.host.pid} is not that call, remove ${record}`)
    .with({ kind: "unobservable" }, ({ holder, reason }) =>
      `${describeRunCall(holder)} has it, and whether that process still runs cannot be told (${reason}). ` +
      `Once you know it has ended, remove ${record}`)
    .with({ kind: "unreadable" }, ({ reason }) =>
      `the record of the call that has it cannot be read: ${reason}. Once you know that no call works on this run, remove ${record}`)
    .with({ kind: "unavailable" }, ({ reason }) => `whether another call has it cannot be recorded in ${record}: ${reason}`)
    .exhaustive();
  return `run ${runId} takes one call at a time, and nothing was changed: ${why}`;
}
