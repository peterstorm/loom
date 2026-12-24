/**
 * May-Change Files (loom#366, ADR-0174): the `file_list` paths a Task may
 * write but owes no change to.
 *
 * A Task may list a file in case it needs an edit: a sibling test, a
 * lockfile, a file that may be right already. Every other declared file owes a
 * change; a May-Change File does not. The Proof still judges it against the
 * Acceptance Contracts; only "unchanged" is no failure.
 *
 * At least one declared file must owe a change: a Task none of whose files
 * must change could settle having done nothing.
 *
 * Pure module: no I/O, no clock, no randomness.
 */

import {
  parseFileListSubset,
  parseStoredFileListSubset,
  type FileListSubsetParse,
  type StoredFileListSubsetParse,
} from "./file-list-subset";
import { nonEmpty, nonEmptyOf, type NonEmpty } from "./orchestration-contract/identity";
import type { ProofObligation } from "./proof-obligations";

const FIELD = "may_change_files";

/** The declared files `mayChange` is judged beside: the whole `file_list`, and its Declared Deletions. */
export type DeclaredFiles = Readonly<{ fileList: readonly string[]; deleted: readonly string[] }>;

/** Why `mayChange` cannot stand beside the Task's declared files, or null when it can. */
export function mayChangeProblem({ fileList, deleted }: DeclaredFiles, mayChange: readonly string[]): string | null {
  const gone = mayChange.find((path) => deleted.includes(path));
  if (gone !== undefined) return `names '${gone}', which deleted_files names too; a deletion is a change the Task owes`;
  return mayChange.length > 0 && fileList.every((path) => mayChange.includes(path))
    ? "names every file of file_list; at least one must owe a change, or the Task could settle having done nothing"
    : null;
}

/** Parse a decompose Task's `may_change_files`: required, a subset of its `file_list` that `mayChangeProblem` admits. */
export function parseMayChangeFiles(raw: unknown, label: string, declared: DeclaredFiles): FileListSubsetParse {
  const paths = parseFileListSubset(raw, label, declared.fileList, {
    field: FIELD,
    none: "every declared file must change",
    onlyDeclared: "a Task may change only a file it declares",
  });
  if (!paths.ok) return paths;
  const problem = mayChangeProblem(declared, paths.value);
  return problem === null ? paths : { ok: false, errors: nonEmptyOf(`${label}: ${FIELD} ${problem}`) };
}

/** Parse a stored Task's `may_change_files`: absent is none; present, exactly as `mayChangeFilesField` writes it. */
export function parseStoredMayChangeFiles(raw: unknown, label: string, declared: DeclaredFiles): StoredFileListSubsetParse {
  const paths = parseStoredFileListSubset(raw, label, declared.fileList, FIELD);
  if (!paths.ok || paths.value === undefined) return paths;
  const problem = mayChangeProblem(declared, paths.value);
  return problem === null ? paths : { ok: false, error: `${label}: ${FIELD} ${problem}` };
}

/** A Task's May-Change Files; none when it carries no `may_change_files`. */
export const mayChangeFiles = (task: Readonly<{ may_change_files?: readonly string[] }>): readonly string[] =>
  task.may_change_files ?? [];

/**
 * The files a Proof excuses for staying as they were: the Task's May-Change
 * Files where a full implementation is judged, none where another scope is (a
 * reopening, a Test-File Task, an attestation). What an attempt is told comes
 * from here, so it never says more than its Proof allows.
 */
export const mayStayUnchanged = (obligations: readonly ProofObligation[]): readonly string[] =>
  obligations.flatMap((obligation) =>
    obligation.kind === "declared-artifact-changed" && obligation.mayStayUnchanged === true ? [obligation.artifact] : []);

/** The `may_change_files` field a Task record carries: the paths when there are any, nothing otherwise. */
export const mayChangeFilesField = (mayChange: readonly string[]): Readonly<{ may_change_files?: NonEmpty<string> }> => {
  const present = nonEmpty([...mayChange]);
  return present === null ? {} : { may_change_files: Object.freeze(present) };
};
