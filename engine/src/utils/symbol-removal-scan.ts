/**
 * The repository read behind the Symbol Removal rule (loom#346): the text of
 * every repository file in the Reference Families a roster's removals name.
 *
 * Shell: it lists the repository's files (`listRepositoryFiles`), keeps those
 * of the named families (`referenceFamilyOf`), and reads each once
 * (`readRepositoryText`). The decision over the texts is
 * `symbolRemovalProblems`, in the core.
 *
 * Fail closed: a listing or a file it cannot read is an error the caller
 * reports as unavailable, never a reference silently missed. A file deleted
 * since the listing is absent.
 */

import { referenceFamilyOf, type ReferenceFamily, type RepositorySources } from "../core/symbol-removals";
import { listRepositoryFiles, readRepositoryText, type ScanSubject } from "./repository-files";

export type SymbolRemovalRead =
  | Readonly<{ ok: true; value: RepositorySources }>
  | Readonly<{ ok: false; error: string }>;

const SOURCE_FILE: ScanSubject = Object.freeze({ noun: "file", unknown: "whether it references a removed symbol is unknown" });

/** Read every repository file of `families` below `root`, path → text. */
export function readRemovalSources(root: string, families: ReadonlySet<ReferenceFamily>): SymbolRemovalRead {
  if (families.size === 0) return { ok: true, value: new Map() };
  const listing = listRepositoryFiles(root);
  if (!listing.ok) return listing;
  const sources = new Map<string, string>();
  for (const path of listing.files.filter((file) => families.has(referenceFamilyOf(file)))) {
    const read = readRepositoryText(SOURCE_FILE, root, path);
    if (!read.ok) return read;
    if (read.text !== null) sources.set(path, read.text);
  }
  return { ok: true, value: sources };
}
