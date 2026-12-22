/**
 * What `tsc` says one tsconfig.json compiles: its program's files, and the
 * configs it references. The nearest tsconfig.json above a file need not
 * compile it. A solution-style config (`files: []` with `references`) compiles
 * nothing itself, and a config may exclude the file. `tsc -p` then exits 0
 * having checked nothing, so a caller asks for membership first.
 *
 * Pure and total; the shell (handlers/type-check-placement.ts) runs `tsc`.
 */

import { failure, success, type DomainResult } from "./orchestration-contract/identity";
import { isRecord } from "./plain-record";

export type TypeCheckProgram = Readonly<{
  /** Absolute path of every file the config's program holds. */
  files: ReadonlySet<string>;
  /** Each reference as the config writes it: a config file, or the directory of a tsconfig.json. */
  references: readonly string[];
}>;

/** The files `tsc --listFilesOnly` printed, one absolute path a line. */
const listedFiles = (listing: string): ReadonlySet<string> =>
  new Set(listing.split(/\r?\n/).filter((line) => line !== ""));

/** Read `tsc --listFilesOnly` and the document `tsc --showConfig` printed for one config. */
export function typeCheckProgramOf(listing: string, shownConfig: unknown): DomainResult<TypeCheckProgram, string> {
  if (!isRecord(shownConfig)) return failure("tsc --showConfig printed no configuration object");
  const declared: unknown = shownConfig["references"] ?? [];
  if (!Array.isArray(declared)) return failure("tsc --showConfig printed references that are not a list");
  const references: string[] = [];
  for (const reference of declared as readonly unknown[]) {
    if (!isRecord(reference) || typeof reference["path"] !== "string") return failure("tsc --showConfig printed a reference with no path");
    references.push(reference["path"]);
  }
  return success(Object.freeze({ files: listedFiles(listing), references: Object.freeze(references) }));
}
