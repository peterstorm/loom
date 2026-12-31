/**
 * What a Pi child leaves for its parent about its own stops (ADR-0216): how
 * its last check ended, and how often it was held open. One file per child
 * beside its block counters, keyed as they are, and removed with them once the
 * parent has settled the child.
 *
 * It is news for a reader and never evidence: the parent judges everything
 * again. No record is news too: `MISSING_CAUSES` lists what leaves none.
 *
 * Total: every function returns its fault as data and none throws.
 */

import { rmSync } from "node:fs";
import { join } from "node:path";
import { match } from "ts-pattern";
import { subagentDir } from "../engine/src/config";
import { parseHoldCount, type HoldCount } from "../engine/src/core/open-stop-checks";
import { failure, success, type DomainResult } from "../engine/src/core/orchestration-contract/identity";
import { isRecord } from "../engine/src/core/plain-record";
import { exactKeys } from "../engine/src/core/task-record";
import { clearAgentBlocks } from "../engine/src/handlers/subagent-stop/stop-block-counters";
import type { SessionId } from "../engine/src/machine";
import type { AgentId } from "../engine/src/machine/evidence";
import { readJsonRecord, writeTaskRecordFile } from "../engine/src/orchestration/task-record-file";
import { describeCause } from "../engine/src/utils/describe-cause";

/**
 * The type of the message that holds a child open. A launcher of a Pi child sees it as an entry Pi
 * appended to the session. The stream of a child on `claude` has no such entry: there the hold is
 * a user's text that begins with `Stop hook feedback`.
 */
export const CHILD_HOLD_MESSAGE = "loom-stop-check";

/** How a child's last check ended. `holds` counts every hold up to it. */
export type KeptChildStop = Readonly<{ holds: HoldCount }> & (
  /** It held the child. The next check replaces this, so a child that leaves it ended before it was checked again. */
  | Readonly<{ kind: "held" }>
  /** It decided, and let the child end. */
  | Readonly<{ kind: "judged" }>
  /** It let the child end without deciding. */
  | Readonly<{ kind: "undecided"; reason: string }>
  /** It failed itself. */
  | Readonly<{ kind: "faulted"; reason: string }>
);

/** What a parent finds of a child's stops. */
export type ChildStop =
  | KeptChildStop
  | Readonly<{ kind: "unchecked" }>
  | Readonly<{ kind: "unreadable"; reason: string }>;

const UNCHECKED: ChildStop = Object.freeze({ kind: "unchecked" });

/** The key of one child's counters and record. Made only by `childStopKey`. */
export type ChildStopKey = string & { readonly __brand: "ChildStopKey" };

/** The key of the child `parentSession` spawned under the grant of `agentId`. */
export const childStopKey = (parentSession: SessionId, agentId: AgentId): ChildStopKey => `${parentSession}.${agentId}` as ChildStopKey;

export const childStopPath = (key: ChildStopKey): string => join(subagentDir(), `${key}.pi-child-stop.json`);

function parseChildStop(raw: unknown): DomainResult<ChildStop, string> {
  if (!isRecord(raw)) return failure("the record must be an object");
  const { kind, reason } = raw;
  const reasoned = kind === "undecided" || kind === "faulted";
  if (!reasoned && kind !== "held" && kind !== "judged") return failure("the record's kind must be held, judged, undecided or faulted");
  const shape = exactKeys(raw, reasoned ? ["kind", "holds", "reason"] : ["kind", "holds"], "the record");
  if (shape !== null) return failure(shape);
  const holds = parseHoldCount(raw.holds);
  if (holds === null) return failure("the record's holds must be a non-negative integer");
  if (!reasoned) return success(Object.freeze({ kind, holds }));
  return typeof reason === "string" ? success(Object.freeze({ kind, holds, reason })) : failure("the record's reason must be a string");
}

/** Keep how the child's last check ended, in place of the one before. Why it could not be kept, or null: then the one before is gone too, where it can be. */
export function keepChildStop(key: ChildStopKey, stop: KeptChildStop): string | null {
  const written = writeTaskRecordFile(childStopPath(key), JSON.stringify(stop), subagentDir());
  if (written.ok) return null;
  const stale = removedRecord(key);
  return stale === null ? written.error : `${written.error}; an earlier one may still stand: ${stale}`;
}

export function readChildStop(key: ChildStopKey): ChildStop {
  const read = readJsonRecord(childStopPath(key), UNCHECKED, parseChildStop);
  return read.ok ? read.value : Object.freeze({ kind: "unreadable", reason: read.error });
}

/** Remove the child's record. Why it stays, or null. */
function removedRecord(key: ChildStopKey): string | null {
  try {
    rmSync(childStopPath(key), { force: true });
    return null;
  } catch (cause) {
    return describeCause(cause);
  }
}

/** Forget a settled child's record and its block counts. Why each file that stays could not be removed. */
export function forgetChildStop(key: ChildStopKey): readonly string[] {
  const stays = removedRecord(key);
  return [...clearAgentBlocks(key), ...(stays === null ? [] : [stays])];
}

const MISSING_CAUSES =
  "its Pi is older than 0.87.0, it ran on `agy`, its run was aborted, failed or ended first, "
  + "the hook before its end got no answer from the process that judges it, or its record could not be written";

/** What the last check came to, after the holds before it. */
const lastCheck = (holds: HoldCount, came: string): string =>
  holds === 0 ? `this child's last check of itself ${came}` : `this child was held open ${holds} time(s), and its last check of itself ${came}`;

/** What the parent's note adds about the child, or null for one that was judged and never held. */
export const describeChildStop = (stop: ChildStop): string | null =>
  match(stop)
    .with({ kind: "unchecked" }, () => `this child left no word that it checked itself: ${MISSING_CAUSES}`)
    .with({ kind: "unreadable" }, ({ reason }) => `whether this child checked itself cannot be read: ${reason}`)
    .with({ kind: "held" }, ({ holds }) => `this child was held open ${holds} time(s), and ended before it was checked again`)
    .with({ kind: "judged" }, ({ holds }) => holds === 0 ? null : `this child checked itself and was held open ${holds} time(s) before it ended`)
    .with({ kind: "undecided" }, ({ holds, reason }) => lastCheck(holds, `did not decide: ${reason}`))
    .with({ kind: "faulted" }, ({ holds, reason }) => lastCheck(holds, `failed: ${reason}`))
    .exhaustive();
