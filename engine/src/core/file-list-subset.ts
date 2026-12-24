/**
 * A Task field that names some of its `file_list`: the Declared Deletions
 * (`deleted_files`, ADR-0134) and the May-Change Files (`may_change_files`,
 * ADR-0174). One rule for both, at the two boundaries each crosses:
 *
 * - `parseFileListSubset` admits the decompose answer: required, an array of
 *   repository paths, each one of the Task's declared files, none twice. It
 *   names every defect.
 * - `parseStoredFileListSubset` admits the stored field: absent is none;
 *   present, exactly what population writes, non-empty and in `file_list` order.
 *
 * Pure module: no I/O, no clock, no randomness.
 */

import { nonEmpty, nonEmptyOf, type NonEmpty } from "./orchestration-contract/identity";
import { parseReviewPath } from "./review-path";

/** The field as its refusals name it, and the two sentences that say what the field means. */
export type FileListSubsetWording = Readonly<{
  field: string;
  /** When `[]` is the answer: "the Task deletes no file". */
  none: string;
  /** Why a path outside `file_list` is refused: "a Task deletes only a file it declares". */
  onlyDeclared: string;
}>;

export type FileListSubsetParse =
  | Readonly<{ ok: true; value: readonly string[] }>
  | Readonly<{ ok: false; errors: NonEmpty<string> }>;

export type StoredFileListSubsetParse =
  | Readonly<{ ok: true; value: NonEmpty<string> | undefined }>
  | Readonly<{ ok: false; error: string }>;

/** `Array.isArray` narrows to `any[]`; these narrow to what was checked. */
const isList = (raw: unknown): raw is readonly unknown[] => Array.isArray(raw);
const isStringList = (raw: unknown): raw is readonly string[] => isList(raw) && raw.every((entry) => typeof entry === "string");

/** The paths of `fileList` that `named` holds, in `fileList` order. */
const inFileListOrder = (fileList: readonly string[], named: ReadonlySet<string>): readonly string[] =>
  Object.freeze(fileList.filter((path) => named.has(path)));

/**
 * Parse a decompose Task's answer. An omission is refused, never read as none.
 * Every error names the Task through `label`; the value is in `file_list`
 * order, whatever order the payload named the paths in.
 */
export function parseFileListSubset(
  raw: unknown,
  label: string,
  fileList: readonly string[],
  { field, none, onlyDeclared }: FileListSubsetWording,
): FileListSubsetParse {
  if (raw === undefined) return { ok: false, errors: nonEmptyOf(`${label}: missing required '${field}' (use [] when ${none})`) };
  if (!isList(raw)) return { ok: false, errors: nonEmptyOf(`${label}: '${field}' must be an array of repository paths`) };
  const errors: string[] = [];
  const named = new Set<string>();
  for (const [index, entry] of raw.entries()) {
    const at = `${label}: ${field}[${index}]`;
    const path = parseReviewPath(entry, at);
    if (!path.ok) errors.push(...(nonEmpty(path.errors) ?? [`${at} is not a repository path`]));
    else if (!fileList.includes(path.value)) {
      errors.push(`${at} '${path.value}' is not in this Task's file_list; ${onlyDeclared}, so add it to file_list too`);
    } else if (named.has(path.value)) errors.push(`${label}: ${field} repeats '${path.value}'`);
    else named.add(path.value);
  }
  const defects = nonEmpty(errors);
  return defects === null ? { ok: true, value: inFileListOrder(fileList, named) } : { ok: false, errors: defects };
}

/** Parse the stored field: absent is none; present, a non-empty list of distinct paths of `fileList`, in its order. */
export function parseStoredFileListSubset(
  raw: unknown,
  label: string,
  fileList: readonly string[],
  field: string,
): StoredFileListSubsetParse {
  if (raw === undefined) return { ok: true, value: undefined };
  const refuse = (why: string): StoredFileListSubsetParse => ({ ok: false, error: `${label}: ${field} ${why}` });
  const paths = isStringList(raw) ? nonEmpty([...raw]) : null;
  if (paths === null) return refuse("must be a non-empty array of file_list paths when present");
  const stray = paths.find((path) => !fileList.includes(path));
  if (stray !== undefined) return refuse(`names '${stray}', which is not in file_list`);
  const canonical = inFileListOrder(fileList, new Set(paths));
  return canonical.length === paths.length && canonical.every((path, index) => path === paths[index])
    ? { ok: true, value: Object.freeze(paths) }
    : refuse("must name each path once, in file_list order");
}
