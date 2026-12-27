/**
 * Shell: take a run for one engine call, and give it back (loom#539, ADR-0201).
 *
 * The record in the Run Directory is read and replaced under the anchored
 * directory lock, which is held only for that moment; the record itself holds
 * the run for as long as the call lasts. Its process is told from a later one
 * with the same pid the way a roster entry's is (`machine/host-process.ts`).
 *
 * The record also names the command the call runs, which a call that is killed
 * outright leaves behind (loom#544).
 */

import { accessSync, constants } from "node:fs";
import { join } from "node:path";
import { match, P } from "ts-pattern";
import { failure, success, type DomainResult } from "../core/orchestration-contract/identity";
import {
  decideRunCall,
  parseRunCall,
  renderRunCall,
  RUN_CALL_FILE,
  RUN_CALL_LOCK,
  type LeftCommand,
  type RunCall,
  type RunCallObservation,
  type RunCallOperation,
  type RunCallRefusal,
  type RunCallTake,
} from "../core/run-call";
import type { HostIdentity, HostProcessObservation } from "../core/roster-liveness";
import { currentHostIdentity, observeHostProcess, startedProcessIdentity } from "../machine/host-process";
import { describeCause } from "../utils/describe-cause";
import { observeClosedProcessGroup } from "./completion-check-runner";
import {
  closeAnchoredDirectory,
  openDirectoryNoFollow,
  readDirectoryFileNoFollow,
  removeDirectoryFileNoFollow,
  withAnchoredDirectoryLock,
  writeDirectoryFileAtomicNoFollow,
  type AnchoredDirectory,
} from "../utils/no-follow-fs";

export type RunCallPorts = Readonly<{
  now: () => number;
  self: () => HostIdentity;
  observe: (host: HostIdentity) => HostProcessObservation;
}>;

const PROCESS_PORTS: RunCallPorts = Object.freeze({
  now: Date.now,
  self: () => currentHostIdentity(),
  observe: (host: HostIdentity) => observeHostProcess(host),
});

/**
 * Whether `command`, whose call is gone, left something running; null when its
 * whole process group is gone. Only a first process with the recorded start
 * time proves that the group is the command's. A group that lost it may be the
 * command's or a later one with the same number.
 */
function observeLeftCommand(command: HostIdentity, ports: RunCallPorts): LeftCommand | null {
  const group = command.pid;
  const mayRun = (reason: string): LeftCommand => ({ kind: "may-run", group, reason });
  return match(ports.observe(command))
    .returnType<LeftCommand | null>()
    .with({ kind: "running" }, () => command.start.kind === "recorded"
      ? { kind: "runs", group }
      : mayRun(`when process ${group} started is not on record`))
    .with({ kind: "unobservable" }, ({ reason }) => mayRun(reason))
    .with({ kind: "exited" }, () => match(observeClosedProcessGroup(group))
      .returnType<LeftCommand | null>()
      .with({ kind: "gone" }, () => null)
      .with({ kind: "error" }, ({ message }) => mayRun(message))
      .with({ kind: P.union("surviving-descendants", "unconfirmed") }, () => mayRun("its first process has ended, and others are in the group"))
      .exhaustive())
    .exhaustive();
}

/**
 * A run this call may work on, and why it could take it. `unrecorded` is a run
 * that could not take this call's record (`reason`), so no other call sees it.
 * `ranCommand` puts on record the command whose process group this call just
 * started, in place of the one before it.
 */
export type HeldRun =
  | Readonly<{ kind: "recorded"; why: RunCallTake; ranCommand: (groupId: number) => void; release: () => Promise<void> }>
  | Readonly<{ kind: "unrecorded"; why: RunCallTake; reason: string }>;

/** The most a call record can need. */
const RECORD_LIMIT = 4_096;

export const runCallRecordPath = (runDirectory: string): string => join(runDirectory, RUN_CALL_FILE);

/** Whether the filesystem refused with one of `codes`. */
const refusedWith = (cause: unknown, ...codes: readonly string[]): boolean =>
  cause instanceof Error && codes.some((code) => code === Reflect.get(cause, "code"));

function recordText(directory: AnchoredDirectory): string | null {
  try {
    return readDirectoryFileNoFollow(directory, RUN_CALL_FILE, RECORD_LIMIT).toString("utf8");
  } catch (cause) {
    if (refusedWith(cause, "ENOENT")) return null;
    throw cause;
  }
}

/** What `observe` found. Only a missing directory means that there is no record: any other failure may hide a live call. */
function orUnreadable(observe: () => RunCallObservation): RunCallObservation {
  try {
    return observe();
  } catch (cause) {
    return refusedWith(cause, "ENOENT") ? { kind: "none" } : { kind: "unreadable", reason: describeCause(cause) };
  }
}

const observeCall = (directory: AnchoredDirectory, ports: RunCallPorts): RunCallObservation => orUnreadable(() => {
  const text = recordText(directory);
  const parsed = text === null ? success(null) : parseRunCall(text);
  if (!parsed.ok) return { kind: "unreadable", reason: parsed.error };
  const call = parsed.value;
  if (call === null) return { kind: "none" };
  const process = ports.observe(call.host);
  return process.kind === "exited"
    ? { kind: "holder-exited", call, left: call.command === null ? null : observeLeftCommand(call.command, ports) }
    : { kind: "recorded", call, process };
});

function inDirectory<T>(path: string, use: (directory: AnchoredDirectory) => T): T {
  const directory = openDirectoryNoFollow(path);
  try {
    return use(directory);
  } finally {
    closeAnchoredDirectory(directory);
  }
}

const observeCallWithoutLock = (runDirectory: string, ports: RunCallPorts): RunCallObservation =>
  orUnreadable(() => inDirectory(runDirectory, (directory) => observeCall(directory, ports)));

/**
 * Why no new file can be made in the Run Directory: this process may not write
 * there, the filesystem is read-only, or the directory is gone. Null for
 * everything else, a full disk included.
 */
function whyItTakesNoFile(runDirectory: string): string | null {
  try {
    accessSync(runDirectory, constants.W_OK | constants.X_OK);
    return null;
  } catch (cause) {
    return refusedWith(cause, "EACCES", "EPERM", "EROFS", "ENOENT") ? describeCause(cause) : null;
  }
}

/** Take the run for `operation`, or say which call has it. A refusal leaves the run as it was. */
export async function claimRunCall(
  runDirectory: string,
  operation: RunCallOperation,
  ports: RunCallPorts = PROCESS_PORTS,
): Promise<DomainResult<HeldRun, RunCallRefusal>> {
  const call: RunCall = { operation, host: ports.self(), startedAtMs: ports.now(), command: null };
  try {
    return await withAnchoredDirectoryLock(runDirectory, RUN_CALL_LOCK, (directory): DomainResult<HeldRun, RunCallRefusal> => {
      const decision = decideRunCall(operation, observeCall(directory, ports));
      return decision.kind === "refuse"
        ? failure(decision.refusal)
        : success(recordCall(runDirectory, directory, decision.why, call));
    });
  } catch (cause) {
    const reason = whyItTakesNoFile(runDirectory);
    return reason === null
      ? failure({ kind: "unavailable", reason: describeCause(cause) })
      : claimWithoutRecord(operation, observeCallWithoutLock(runDirectory, ports), reason);
  }
}

/** Put this call on record. Past a record nobody can read, which may be impossible to replace, it goes on without. */
function recordCall(runDirectory: string, directory: AnchoredDirectory, why: RunCallTake, call: RunCall): HeldRun {
  let record = renderRunCall(call);
  try {
    writeDirectoryFileAtomicNoFollow(directory, RUN_CALL_FILE, record);
    return Object.freeze({
      kind: "recorded",
      why,
      ranCommand: (groupId: number) => {
        const next = renderRunCall({ ...call, command: startedProcessIdentity(groupId) });
        replaceRunCall(runDirectory, record, next);
        record = next;
      },
      release: () => releaseRunCall(runDirectory, record),
    });
  } catch (cause) {
    if (why.kind !== "forced-past-unreadable") throw cause;
    return Object.freeze({ kind: "unrecorded", why, reason: describeCause(cause) });
  }
}

/**
 * A Run Directory that takes no file takes no lock either, so its record is
 * read without one. No result can be stored there: the operation only reads,
 * or fails by itself.
 */
function claimWithoutRecord(operation: RunCallOperation, observed: RunCallObservation, reason: string): DomainResult<HeldRun, RunCallRefusal> {
  const decision = decideRunCall(operation, observed);
  return decision.kind === "refuse"
    ? failure(decision.refusal)
    : success(Object.freeze({ kind: "unrecorded", why: decision.why, reason }));
}

/**
 * Put `next` in place of this call's record, unless that is no longer there.
 * Without the lock, so that the command is on record before anything else
 * happens: only a call that took the run from this one replaces it too.
 */
const replaceRunCall = (runDirectory: string, record: string, next: string): void => inDirectory(runDirectory, (directory) => {
  if (recordText(directory) === record) writeDirectoryFileAtomicNoFollow(directory, RUN_CALL_FILE, next);
});

/** Remove the record, unless it is no longer this call's. */
async function releaseRunCall(runDirectory: string, record: string): Promise<void> {
  await withAnchoredDirectoryLock(runDirectory, RUN_CALL_LOCK, (directory) => {
    if (recordText(directory) === record) removeDirectoryFileNoFollow(directory, RUN_CALL_FILE);
  });
}
