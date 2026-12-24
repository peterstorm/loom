/**
 * The runtime file a Task-level check leaves for its stop arm to read: the
 * Task mutation record (ADR-0071) and the Task owner record (ADR-0092). Both
 * are one file per repository and Task in the runtime directory
 * (`subagentDir()`), beside the stop checks' block counters, and differ only
 * in their file-name prefix and their wire form, which each pure core owns.
 *
 * - Keyed by Task, never by agent: each helper is a child process of the
 *   implementer's shell and cannot learn which agent ran it, while the digest
 *   inside a record binds it to the exact bytes it judged. The file name
 *   encodes the Task id injectively (`taskIdFileSegment`), so no two Tasks
 *   ever share a record file.
 * - Read under the one absence rule (`utils/file-absence.ts`): only absence
 *   reads as "not there"; any other refusal, and bytes that are not JSON, are
 *   failures. Written atomically, so a stop never reads half a record.
 * - `observeDeclaredFiles` reads the bytes (or absence) of the files a digest
 *   covers, under the same rule, so an unreadable file can never pass for a
 *   deleted one. A path that is itself a symlink is read as its target text
 *   and never followed (ADR-0141).
 * - Like every unsessioned runtime file a record is swept once it is older
 *   than `SILENCE_HORIZON_MS`; a swept record reads as not run.
 *
 * Total: every function returns its fault as data and none throws.
 */

import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readlinkSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { subagentDir } from "../config";
import { sha256Hex } from "../core/digest";
import { failure, success, type DomainResult } from "../core/orchestration-contract/identity";
import { TASK_RECORD_NOT_RUN, type RecordedTask, type ObservedTaskFile, type TaskRecord } from "../core/task-record";
import { describeCause } from "../utils/describe-cause";
import { isAbsence, readFileOrAbsence } from "../utils/file-absence";
import type { CanonicalRepositoryRoot } from "../utils/workspace-digest";

const UTF8 = new TextEncoder();
const KEPT = /^[A-Za-z0-9-]$/;

/** The record kinds a Task keeps, by the file-name prefix each is stored under. */
export type TaskRecordKind = "task-mutation" | "task-owner-check";

/**
 * A Task id as one file-name segment, injectively: letters, digits and `-`
 * stay as they are, and every other UTF-8 byte (`_` included) becomes `_`
 * and its two lowercase hex digits. Each escape has a fixed width and `_`
 * never stands for itself, so two distinct ids never share a segment, and the
 * segment holds no path separator. A kept character is one ASCII byte, and
 * every byte of a multi-byte character is above ASCII, so the rule reads
 * byte by byte.
 */
export function taskIdFileSegment(taskId: string): string {
  return Array.from(UTF8.encode(taskId), (byte) => {
    const character = String.fromCharCode(byte);
    return KEPT.test(character) ? character : `_${byte.toString(16).padStart(2, "0")}`;
  }).join("");
}

/** Where the `kind` record of `taskId` in the repository at `root` is kept. */
export function taskRecordPath(kind: TaskRecordKind, root: CanonicalRepositoryRoot, taskId: string, directory: string = subagentDir()): string {
  return join(directory, `${kind}.${sha256Hex(root).slice(0, 16)}.${taskIdFileSegment(taskId)}.json`);
}

/** The record at `path`, `not-run` when there is no file, or why it cannot be read as one; `parse` is the check's own record parser. */
export const readTaskRecord = <Result>(
  path: string,
  parse: (raw: unknown) => DomainResult<RecordedTask<Result>, string>,
): DomainResult<TaskRecord<Result>, string> => readJsonRecord<TaskRecord<Result>>(path, TASK_RECORD_NOT_RUN, parse);

/** The JSON record at `path` as `parse` reads it, `absent` when there is no file, or why it cannot be read, naming the file. */
export function readJsonRecord<Kept>(path: string, absent: Kept, parse: (raw: unknown) => DomainResult<Kept, string>): DomainResult<Kept, string> {
  const read = readFileOrAbsence(path);
  if (read.kind === "absent") return success(absent);
  if (read.kind === "refused") return failure(`${path}: ${describeCause(read.cause)}`);
  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder().decode(read.bytes));
  } catch (cause) {
    return failure(`${path} is not JSON: ${describeCause(cause)}`);
  }
  const parsed = parse(raw);
  return parsed.ok ? parsed : failure(`${path}: ${parsed.error}`);
}

/** Write `text` at `path` in `directory`, replacing any earlier record, atomically. The path written, or why not. */
export function writeTaskRecordFile(path: string, text: string, directory: string): DomainResult<string, string> {
  const staged = `${path}.${process.pid}.${randomUUID()}.staged`;
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    writeFileSync(staged, text, { flag: "wx", mode: 0o600 });
    renameSync(staged, path);
    return success(path);
  } catch (cause) {
    // Best effort: the write's own fault is the one reported, and a staged file that stays is swept with the directory.
    try {
      rmSync(staged, { force: true });
    } catch {
      // Removing the staged file can fail for the reason the write did.
    }
    return failure(`${path}: ${describeCause(cause)}`);
  }
}

/** One path beneath `root`: a symlink's target text, never followed
 *  (ADR-0141); else its bytes, or null when it is not there; or why the
 *  filesystem refused it. */
function observeDeclaredFile(root: CanonicalRepositoryRoot, path: string): DomainResult<ObservedTaskFile, string> {
  const absolute = join(root, path);
  try {
    if (lstatSync(absolute).isSymbolicLink()) {
      return success({ path, symlinkTarget: Uint8Array.from(readlinkSync(absolute, { encoding: "buffer" })) });
    }
  } catch (cause) {
    // An absent path is the byte read's to report, under the same rule.
    if (!isAbsence(cause)) return failure(`${path} cannot be observed: ${describeCause(cause)}`);
  }
  const read = readFileOrAbsence(absolute);
  if (read.kind === "refused") return failure(`${path} cannot be read: ${describeCause(read.cause)}`);
  return success({ path, bytes: read.kind === "bytes" ? read.bytes : null });
}

/**
 * The bytes of each path beneath `root`, null for one that is not there, in
 * the order given, or why the filesystem refused one. A path that is itself a
 * symlink is its target text and is never followed (ADR-0141), so a link to
 * a file outside the repository is never read.
 */
export function observeDeclaredFiles(root: CanonicalRepositoryRoot, paths: readonly string[]): DomainResult<readonly ObservedTaskFile[], string> {
  const files: ObservedTaskFile[] = [];
  for (const path of paths) {
    const file = observeDeclaredFile(root, path);
    if (!file.ok) return file;
    files.push(file.value);
  }
  return success(files);
}
