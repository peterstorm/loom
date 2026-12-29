/**
 * Where an attempt's Open Stop Checks are kept between its stop and status
 * (ADR-0171): one file per attempt, named by its authority digest, in a
 * persistent store of the runtime directory. The store outlives the idle
 * sweep, because an answer still owed the next morning is what it is for.
 *
 * Nothing here decides: `core/open-stop-checks.ts` owns the record and its
 * parser. Total: every function returns its fault as data and none throws.
 */

import { rmSync } from "node:fs";
import { join } from "node:path";
import { PERSISTENT_SUBAGENT_STORES } from "../config";
import type { ImplementationAuthorityDigest } from "../core/implementation-completion";
import { latestAttemptOf } from "../core/attempt-worktree";
import {
  findingStanding,
  NO_HOLDS,
  NOTHING_KEPT,
  oneMoreHold,
  openStopChecksJson,
  parseOpenStopChecks,
  restated,
  type KeptStopChecks,
  type OpenStanding,
  type OpenStopCheck,
  type RecordBlockCause,
  type StopEnd,
} from "../core/open-stop-checks";
import { success, type DomainResult } from "../core/orchestration-contract/identity";
import type { TaskRecordFinding } from "../core/task-record";
import type { TaskGraph } from "../types";
import { describeCause } from "../utils/describe-cause";
import { readJsonRecord, writeTaskRecordFile } from "./task-record-file";

const STORE = PERSISTENT_SUBAGENT_STORES.openStopChecks;

/** Where the open checks of `attempt` are kept. */
export const openStopChecksPath = (attempt: ImplementationAuthorityDigest): string => join(STORE.dir(), `${attempt}.json`);

/** What is kept of the stops of `attempt`, or why its record cannot be read. No record is nothing kept. */
export function readKeptStopChecks(attempt: ImplementationAuthorityDigest): DomainResult<KeptStopChecks, string> {
  return readJsonRecord(openStopChecksPath(attempt), NOTHING_KEPT, (raw) => parseOpenStopChecks(raw, attempt));
}

/** What the last stop of `attempt` left open, or why its record cannot be read. */
export function readOpenStopChecks(attempt: ImplementationAuthorityDigest): DomainResult<readonly OpenStopCheck[], string> {
  const kept = readKeptStopChecks(attempt);
  return kept.ok ? success(kept.value.open) : kept;
}

/**
 * Keep exactly `open` for `attempt`, replacing what an earlier stop left, and
 * count the stop when it held the agent. Why it could not be kept, or null. A
 * record that cannot be read is replaced, its count begun again: the count is
 * for a reader and caps nothing.
 */
export function keepOpenStopChecks(attempt: ImplementationAuthorityDigest, open: readonly OpenStopCheck[], end: StopEnd): string | null {
  const path = openStopChecksPath(attempt);
  const before = readKeptStopChecks(attempt);
  const earlier = before.ok ? before.value.holds : NO_HOLDS;
  const holds = end === "held" ? oneMoreHold(earlier) : earlier;
  if (open.length > 0 || holds > 0) {
    const written = writeTaskRecordFile(path, openStopChecksJson(attempt, { open, holds }), STORE.dir());
    return written.ok ? null : written.error;
  }
  try {
    rmSync(path, { force: true });
    return null;
  } catch (cause) {
    return `${path}: ${describeCause(cause)}`;
  }
}

/**
 * The Task ran `check` again and it came to `finding`: the open entry of its
 * latest attempt stands as that says, or is closed. Nothing changes when that
 * attempt's last stop did not leave it open, or when the run read a tree that
 * attempt's code never reached. The line to print when the record
 * could not be brought up to date, or null.
 */
export function restateOpenStopCheck(
  graph: TaskGraph,
  taskId: string,
  check: "mutation" | "owner",
  finding: TaskRecordFinding<RecordBlockCause>,
): string | null {
  const fault = restate(graph, taskId, check, findingStanding(finding));
  return fault === null ? null : `Status may still show the earlier result: ${fault}\n`;
}

function restate(graph: TaskGraph, taskId: string, check: "mutation" | "owner", standing: OpenStanding | null): string | null {
  const task = graph.tasks.find(({ id }) => id === taskId);
  const latest = task === undefined ? null : latestAttemptOf(graph, task);
  if (latest === null) return null;
  const { attempt, reachable } = latest;
  const open = readOpenStopChecks(attempt);
  if (!open.ok) return open.error;
  if (!open.value.some((entry) => entry.check === check)) return null;
  return reachable
    ? keepOpenStopChecks(attempt, restated(open.value, check, standing), "went-ahead")
    : `this run read the main tree, and the files of ${taskId}'s last attempt were never installed there`;
}
