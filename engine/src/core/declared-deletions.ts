/**
 * Declared Deletions (loom#340, ADR-0134): the `file_list` paths a Task
 * removes from the repository.
 *
 * A Task may write only its declared files, so a Task that deletes files
 * declares them. Nothing used to tell a declared file the Task deletes from
 * one it keeps: the engine test command ran the deleted test files, and the
 * I6 green owed them, so a cutover that deleted its legacy tests as told could
 * never settle (alert-bridge T38).
 *
 * This module is the one place the declaration is parsed and read:
 *
 * - `parseDeletedFiles` admits the decompose answer, `parseStoredDeletedFiles`
 *   the stored Task field. Both yield the deletions in `file_list` order, each
 *   one a declared path, none twice.
 * - `declaredDeletions` reads a Task's, `retainedFiles` the declared paths it
 *   keeps, and `deletedFilesField` the field a Task record carries.
 *
 * Whether a deletion is gone is not decided here. The brief reads every
 * declaration as gone (nothing is observed at dispatch); settlement reads only
 * the ones the shell observed absent (`classifyTaskFiles`).
 *
 * Pure module: no I/O, no clock, no randomness.
 */

import { nonEmpty, nonEmptyOf, type NonEmpty } from "./orchestration-contract/identity";
import { parseReviewPath } from "./review-path";

export type DeletedFilesParse =
  | Readonly<{ ok: true; value: readonly string[] }>
  | Readonly<{ ok: false; errors: NonEmpty<string> }>;

/** `Array.isArray` narrows to `any[]`; these narrow to what was checked. */
const isList = (raw: unknown): raw is readonly unknown[] => Array.isArray(raw);
const isStringList = (raw: unknown): raw is readonly string[] => isList(raw) && raw.every((entry) => typeof entry === "string");

/** The paths of `fileList` that `deleted` names, in `fileList` order. */
const inFileListOrder = (fileList: readonly string[], deleted: ReadonlySet<string>): readonly string[] =>
  Object.freeze(fileList.filter((path) => deleted.has(path)));

/**
 * Parse a decompose Task's `deleted_files`: required (an omission is refused,
 * never read as none), an array of repository paths, each one of the Task's
 * own declared files, none twice. Every error names the Task through `label`.
 * The value is in `file_list` order, whatever order the payload named them in.
 */
export function parseDeletedFiles(raw: unknown, label: string, fileList: readonly string[]): DeletedFilesParse {
  if (raw === undefined) {
    return { ok: false, errors: nonEmptyOf(`${label}: missing required 'deleted_files' (use [] when the Task deletes no file)`) };
  }
  if (!isList(raw)) return { ok: false, errors: nonEmptyOf(`${label}: 'deleted_files' must be an array of repository paths`) };
  const errors: string[] = [];
  const deleted = new Set<string>();
  for (const [index, entry] of raw.entries()) {
    const at = `${label}: deleted_files[${index}]`;
    const path = parseReviewPath(entry, at);
    if (!path.ok) errors.push(...(nonEmpty(path.errors) ?? [`${at} is not a repository path`]));
    else if (!fileList.includes(path.value)) {
      errors.push(`${at} '${path.value}' is not in this Task's file_list; a Task deletes only a file it declares, so add it to file_list too`);
    } else if (deleted.has(path.value)) errors.push(`${label}: deleted_files repeats '${path.value}'`);
    else deleted.add(path.value);
  }
  const defects = nonEmpty(errors);
  return defects === null ? { ok: true, value: inFileListOrder(fileList, deleted) } : { ok: false, errors: defects };
}

export type StoredDeletedFilesParse =
  | Readonly<{ ok: true; value: readonly string[] | undefined }>
  | Readonly<{ ok: false; error: string }>;

/**
 * Parse a stored Task's `deleted_files`: absent is none; present, a non-empty
 * list of distinct paths of `fileList`, in `fileList` order, exactly as
 * `deletedFilesField` writes it.
 */
export function parseStoredDeletedFiles(raw: unknown, fileList: readonly string[], label: string): StoredDeletedFilesParse {
  if (raw === undefined) return { ok: true, value: undefined };
  const refuse = (why: string): StoredDeletedFilesParse => ({ ok: false, error: `${label}: deleted_files ${why}` });
  if (!isStringList(raw) || raw.length === 0) return refuse("must be a non-empty array of file_list paths when present");
  const paths = raw;
  const stray = paths.find((path) => !fileList.includes(path));
  if (stray !== undefined) return refuse(`names '${stray}', which is not in file_list`);
  const canonical = inFileListOrder(fileList, new Set(paths));
  return canonical.length === paths.length && canonical.every((path, index) => path === paths[index])
    ? { ok: true, value: Object.freeze([...paths]) }
    : refuse("must name each path once, in file_list order");
}

/** A Task's Declared Deletions; none when it carries no `deleted_files`. */
export const declaredDeletions = (task: Readonly<{ deleted_files?: readonly string[] }>): readonly string[] =>
  task.deleted_files ?? [];

/** The declared paths a Task keeps: `fileList` without its deletions, in `fileList` order. */
export const retainedFiles = (fileList: readonly string[], deleted: readonly string[]): readonly string[] =>
  Object.freeze(fileList.filter((path) => !deleted.includes(path)));

/** The `deleted_files` field a Task record carries: the deletions when there are any, nothing otherwise. */
export const deletedFilesField = (deleted: readonly string[]): Readonly<{ deleted_files?: readonly string[] }> =>
  deleted.length === 0 ? {} : { deleted_files: Object.freeze([...deleted]) };
