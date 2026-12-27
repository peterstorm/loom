/**
 * Shell: take a run for one engine call, and give it back (loom#539, ADR-0201).
 *
 * The record in the Run Directory is read and replaced under the anchored
 * directory lock, which is held only for that moment; the record itself holds
 * the run for as long as the call lasts. Its process is told from a later one
 * with the same pid the way a roster entry's is (`machine/host-process.ts`).
 */

import { join } from "node:path";
import { failure, success, type DomainResult } from "../core/orchestration-contract/identity";
import {
  decideRunCall,
  parseRunCall,
  renderRunCall,
  RUN_CALL_FILE,
  RUN_CALL_LOCK,
  type RunCall,
  type RunCallObservation,
  type RunCallOperation,
  type RunCallRefusal,
} from "../core/run-call";
import type { HostIdentity, HostProcessObservation } from "../core/roster-liveness";
import { currentHostIdentity, observeHostProcess } from "../machine/host-process";
import { describeCause } from "../utils/describe-cause";
import {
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

/** A run this call has. `after` is the call that ended without giving it back, when there was one. */
export type HeldRun = Readonly<{ after: RunCall | null; release: () => Promise<void> }>;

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

function observeCall(directory: AnchoredDirectory, ports: RunCallPorts): RunCallObservation {
  const text = recordText(directory);
  const parsed = text === null ? success(null) : parseRunCall(text);
  if (!parsed.ok) return { kind: "unreadable", reason: parsed.error };
  return parsed.value === null
    ? { kind: "none" }
    : { kind: "recorded", call: parsed.value, process: ports.observe(parsed.value.host) };
}

/**
 * A Run Directory that takes no new file, or is gone. No call can record a
 * result there either, so the operation goes on without the record and fails,
 * or only reads, as it would have without it.
 */
const takesNoRecord = (cause: unknown): boolean => refusedWith(cause, "EACCES", "EPERM", "EROFS", "ENOENT");

const WITHOUT_RECORD: HeldRun = Object.freeze({ after: null, release: async () => {} });

/** Take the run for `operation`, or say which call has it. A refusal leaves the run as it was. */
export async function claimRunCall(
  runDirectory: string,
  operation: RunCallOperation,
  ports: RunCallPorts = PROCESS_PORTS,
): Promise<DomainResult<HeldRun, RunCallRefusal>> {
  const record = renderRunCall({ operation, host: ports.self(), startedAtMs: ports.now() });
  try {
    return await withAnchoredDirectoryLock(runDirectory, RUN_CALL_LOCK, (directory): DomainResult<HeldRun, RunCallRefusal> => {
      const decision = decideRunCall(operation, observeCall(directory, ports));
      if (decision.kind === "refuse") return failure(decision.refusal);
      writeDirectoryFileAtomicNoFollow(directory, RUN_CALL_FILE, record);
      return success(Object.freeze({ after: decision.after, release: () => releaseRunCall(runDirectory, record) }));
    });
  } catch (cause) {
    return takesNoRecord(cause) ? success(WITHOUT_RECORD) : failure({ kind: "unavailable", reason: describeCause(cause) });
  }
}

/** Remove the record, unless it is no longer this call's. */
async function releaseRunCall(runDirectory: string, record: string): Promise<void> {
  await withAnchoredDirectoryLock(runDirectory, RUN_CALL_LOCK, (directory) => {
    if (recordText(directory) === record) removeDirectoryFileNoFollow(directory, RUN_CALL_FILE);
  });
}
