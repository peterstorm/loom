/**
 * What a Pi child leaves for its parent about its own stops (ADR-0216): that
 * it checked itself before it ended, and how often it was held open. One file
 * per child beside its block counters, keyed as they are, and removed with
 * them once the parent has settled the child.
 *
 * It is news for a reader and never evidence: the parent judges everything
 * again. No record is news too, because a Pi too old to ask a child before it
 * ends leaves none.
 *
 * Total: every function returns its fault as data and none throws.
 */

import { rmSync } from "node:fs";
import { join } from "node:path";
import { match } from "ts-pattern";
import { subagentDir } from "../engine/src/config";
import { failure, success, type DomainResult } from "../engine/src/core/orchestration-contract/identity";
import { isRecord } from "../engine/src/core/plain-record";
import { exactKeys } from "../engine/src/core/task-record";
import { clearAgentBlocks } from "../engine/src/handlers/subagent-stop/stop-block-counters";
import type { SessionId } from "../engine/src/machine";
import type { AgentId } from "../engine/src/machine/evidence";
import { readJsonRecord, writeTaskRecordFile } from "../engine/src/orchestration/task-record-file";
import { describeCause } from "../engine/src/utils/describe-cause";

/** The type of the message that holds a child open. A launcher sees it as an entry Pi appended to the session. */
export const CHILD_HOLD_MESSAGE = "loom-stop-check";

/** What a child left about its stops. */
export type ChildStop =
  | Readonly<{ kind: "unchecked" }>
  | Readonly<{ kind: "checked"; holds: number }>
  | Readonly<{ kind: "unreadable"; reason: string }>;

const UNCHECKED: ChildStop = Object.freeze({ kind: "unchecked" });

/** The key of one child's counters and record: the parent session that spawned it, and its grant's agent id. */
export const childStopKey = (parentSession: SessionId, agentId: AgentId): string => `${parentSession}.${agentId}`;

export const childStopPath = (key: string): string => join(subagentDir(), `${key}.pi-child-stop.json`);

function parseChildStop(raw: unknown): DomainResult<ChildStop, string> {
  if (!isRecord(raw)) return failure("the record must be an object");
  const shape = exactKeys(raw, ["holds"], "the record");
  if (shape !== null) return failure(shape);
  const { holds } = raw;
  return typeof holds === "number" && Number.isSafeInteger(holds) && holds >= 0
    ? success(Object.freeze({ kind: "checked", holds }))
    : failure("the record's holds must be a non-negative integer");
}

/** Keep that the child checked itself, held `holds` times so far. Why it could not be kept, or null. */
export function keepChildStop(key: string, holds: number): string | null {
  const written = writeTaskRecordFile(childStopPath(key), JSON.stringify({ holds }), subagentDir());
  return written.ok ? null : written.error;
}

export function readChildStop(key: string): ChildStop {
  const read = readJsonRecord(childStopPath(key), UNCHECKED, parseChildStop);
  return read.ok ? read.value : Object.freeze({ kind: "unreadable", reason: read.error });
}

/** Forget a settled child's record and its block counts. Why each file that stays could not be removed. */
export function forgetChildStop(key: string): readonly string[] {
  const counts = clearAgentBlocks(key);
  try {
    rmSync(childStopPath(key), { force: true });
    return counts;
  } catch (cause) {
    return [...counts, describeCause(cause)];
  }
}

/** What the parent's note adds about the child, or null for one that checked itself and was never held. */
export const describeChildStop = (stop: ChildStop): string | null =>
  match(stop)
    .with({ kind: "unchecked" }, () =>
      "this child did not check itself before it ended: its Pi is older than 0.87.0, it ran in another program, or it was ended first")
    .with({ kind: "unreadable" }, ({ reason }) => `whether this child checked itself cannot be read: ${reason}`)
    .with({ kind: "checked", holds: 0 }, () => null)
    .with({ kind: "checked" }, ({ holds }) => `this child checked itself and was held open ${holds} time(s) before it ended`)
    .exhaustive();
