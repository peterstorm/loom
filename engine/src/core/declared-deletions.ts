/**
 * Declared Deletions (loom#340, ADR-0134): the `file_list` paths a Task
 * removes from the repository.
 *
 * A Task may write only its declared files, so a Task that deletes files
 * declares them. Without the declaration a deleted test file would still be
 * named by the engine test command and owed by the I6 green, so a Task that
 * deletes its legacy tests could never settle (ADR-0134).
 *
 * This module is the one place the declaration is parsed and read:
 *
 * - `parseDeletedFiles` admits the decompose answer, `parseStoredDeletedFiles`
 *   the stored Task field. Both yield the deletions in `file_list` order, each
 *   one a declared path, none twice.
 * - `declaredDeletions` reads a Task's, `retainedFiles` the declared paths it
 *   keeps, and `deletedFilesField` the field a Task record carries.
 * - `DeletionsReadAsGone` is which deletions a classification reads as gone,
 *   in one of two readings the types keep apart: `DeclaredAsGone`, every
 *   declaration with nothing observed (the instruction surfaces, minted by
 *   `declaredAsGone`), and `ObservedAbsent`, only those the shell observed
 *   absent (a judged run, minted only by the observation in
 *   `utils/declared-deletion-observation.ts`). A run is never judged with a
 *   declaration nobody observed.
 *
 * Pure module: no I/O, no clock, no randomness.
 */

import {
  parseFileListSubset,
  parseStoredFileListSubset,
  type FileListSubsetParse,
  type StoredFileListSubsetParse,
} from "./file-list-subset";
import { nonEmpty, type NonEmpty } from "./orchestration-contract/identity";
import { normalizePlanPath } from "./plan-path-match";

declare const DECLARED_AS_GONE: unique symbol;
declare const OBSERVED_ABSENT: unique symbol;

/**
 * Every Declared Deletion of a Task, read as gone with nothing observed: what
 * the brief, status, the graph view and the tests-only scope read (ADR-0134).
 * Only `declaredAsGone` mints it.
 */
export type DeclaredAsGone = Readonly<{
  readonly [DECLARED_AS_GONE]: true;
  kind: "declared-as-gone";
  paths: readonly string[];
}>;

/**
 * The Declared Deletions the shell observed absent from the repository: what a
 * judged run (settlement, the in-flight I6 feedback) reads as gone. A
 * declaration still on disk is not in it. Only the `lstat` observation in
 * `utils/declared-deletion-observation.ts` mints it.
 */
export type ObservedAbsent = Readonly<{
  readonly [OBSERVED_ABSENT]: true;
  kind: "observed-absent";
  paths: readonly string[];
}>;

/** Which Declared Deletions a classification reads as gone, and on what authority. */
export type DeletionsReadAsGone = DeclaredAsGone | ObservedAbsent;

const FIELD = "deleted_files";

/**
 * Parse a decompose Task's `deleted_files`: required (an omission is refused,
 * never read as none), an array of repository paths, each one of the Task's
 * own declared files, none twice. Every error names the Task through `label`.
 * The value is in `file_list` order, whatever order the payload named them in.
 */
export const parseDeletedFiles = (raw: unknown, label: string, fileList: readonly string[]): FileListSubsetParse =>
  parseFileListSubset(raw, label, fileList, {
    field: FIELD,
    none: "the Task deletes no file",
    onlyDeclared: "a Task deletes only a file it declares",
  });

/**
 * Parse a stored Task's `deleted_files`: absent is none; present, a non-empty
 * list of distinct paths of `fileList`, in `fileList` order, exactly as
 * `deletedFilesField` writes it.
 */
export const parseStoredDeletedFiles = (raw: unknown, fileList: readonly string[], label: string): StoredFileListSubsetParse =>
  parseStoredFileListSubset(raw, label, fileList, FIELD);

/** A Task's Declared Deletions; none when it carries no `deleted_files`. */
export const declaredDeletions = (task: Readonly<{ deleted_files?: readonly string[] }>): readonly string[] =>
  task.deleted_files ?? [];

/** Every Declared Deletion of `task`, read as gone without observing anything. */
export const declaredAsGone = (task: Readonly<{ deleted_files?: readonly string[] }>): DeclaredAsGone =>
  Object.freeze({ kind: "declared-as-gone", paths: Object.freeze([...declaredDeletions(task)]) }) as DeclaredAsGone;

/**
 * The declared paths a Task keeps: `fileList` without its deletions, in
 * `fileList` order. Paths compare normalized (`normalizePlanPath`), so every
 * caller (the scope rule, the mutation check) decides one path identity.
 */
export const retainedFiles = (fileList: readonly string[], deleted: readonly string[]): readonly string[] => {
  const gone = new Set(deleted.map(normalizePlanPath));
  return Object.freeze(fileList.filter((path) => !gone.has(normalizePlanPath(path))));
};

/** The `deleted_files` field a Task record carries: the deletions when there are any, nothing otherwise. */
export const deletedFilesField = (deleted: readonly string[]): Readonly<{ deleted_files?: NonEmpty<string> }> => {
  const present = nonEmpty([...deleted]);
  return present === null ? {} : { deleted_files: Object.freeze(present) };
};
