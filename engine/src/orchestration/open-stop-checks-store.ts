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
import {
  latestAttemptOf,
  openStopChecksJson,
  parseOpenStopChecks,
  recordStanding,
  restated,
  type OpenStopCheck,
} from "../core/open-stop-checks";
import { failure, success, type DomainResult } from "../core/orchestration-contract/identity";
import type { TaskRecordStopVerdict } from "../core/task-record";
import type { TaskGraph } from "../types";
import { describeCause } from "../utils/describe-cause";
import { readFileOrAbsence } from "../utils/file-absence";
import { writeTaskRecordFile } from "./task-record-file";

const STORE = PERSISTENT_SUBAGENT_STORES.openStopChecks;

/** Where the open checks of `attempt` are kept. */
export const openStopChecksPath = (attempt: ImplementationAuthorityDigest): string => join(STORE.dir(), `${attempt}.json`);

/** What the last stop of `attempt` left open, or why its record cannot be read. No record is nothing open. */
export function readOpenStopChecks(attempt: ImplementationAuthorityDigest): DomainResult<readonly OpenStopCheck[], string> {
  const path = openStopChecksPath(attempt);
  const read = readFileOrAbsence(path);
  if (read.kind === "absent") return success([]);
  if (read.kind === "refused") return failure(`${path}: ${describeCause(read.cause)}`);
  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder().decode(read.bytes));
  } catch (cause) {
    return failure(`${path} is not JSON: ${describeCause(cause)}`);
  }
  const parsed = parseOpenStopChecks(raw, attempt);
  return parsed.ok ? parsed : failure(`${path}: ${parsed.error}`);
}

/** Keep exactly `open` for `attempt`, replacing what an earlier stop left. Why it could not be kept, or null. */
export function keepOpenStopChecks(attempt: ImplementationAuthorityDigest, open: readonly OpenStopCheck[]): string | null {
  const path = openStopChecksPath(attempt);
  if (open.length > 0) {
    const written = writeTaskRecordFile(path, openStopChecksJson(attempt, open), STORE.dir());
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
 * The Task ran `check` again after its stop, and a stop would now read
 * `verdict`: its open entry stands as that says, or is closed. Nothing changes
 * when the last stop did not leave it open. The line to print when the record
 * could not be brought up to date, or null.
 */
export function restateOpenStopCheck<Cause extends Readonly<{ kind: string }>>(
  graph: TaskGraph,
  taskId: string,
  check: "mutation" | "owner",
  verdict: TaskRecordStopVerdict<Cause>,
): string | null {
  const fault = restate(graph, taskId, check, recordStanding(verdict));
  return fault === null ? null : `Status may still show the earlier result: ${fault}\n`;
}

function restate(graph: TaskGraph, taskId: string, check: "mutation" | "owner", standing: ReturnType<typeof recordStanding>): string | null {
  const task = graph.tasks.find(({ id }) => id === taskId);
  const attempt = task === undefined ? null : latestAttemptOf(task);
  if (attempt === null) return null;
  const open = readOpenStopChecks(attempt);
  if (!open.ok) return open.error;
  return open.value.some((entry) => entry.check === check) ? keepOpenStopChecks(attempt, restated(open.value, check, standing)) : null;
}
