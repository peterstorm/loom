/**
 * The repository read behind the Removal rule (loom#346, loom#365): the text
 * of every repository file a roster's removals can be referenced from.
 *
 * Shell: it lists the repository's files (`listRepositoryFiles`), keeps those
 * the read scope names (`isRemovalSource`: the named Reference Families, or
 * every file once a file is removed, never an engine-owned path or an
 * Orchestration Record), and reads
 * each once (`readRepositoryText`). A binary file has no text and is left
 * out. The decision over the texts is `removalProblems`, in the core.
 *
 * Fail closed: a listing or a file it cannot read is an error the caller
 * reports as unavailable, never a reference silently missed. A file deleted
 * since the listing is absent.
 */

import { isRemovalSource, readsNothing, type RemovalReadScope, type RemovalSources } from "../core/removals";
import { listRepositoryFiles, readRepositoryText, type ScanSubject } from "./repository-files";

export type RemovalRead =
  | Readonly<{ ok: true; value: RemovalSources }>
  | Readonly<{ ok: false; error: string }>;

const SOURCE_FILE: ScanSubject = Object.freeze({ noun: "file", unknown: "whether a declared removal or reshape breaks it is unknown" });

/** The read of a scope that names nothing: no file. */
export const nothingRead = (scope: RemovalReadScope): RemovalRead => ({ ok: true, value: Object.freeze({ scope, texts: new Map() }) });

/** Read every repository file below `root` that `scope` names, path → text. */
export function readRemovalSources(root: string, scope: RemovalReadScope): RemovalRead {
  if (readsNothing(scope)) return nothingRead(scope);
  const listing = listRepositoryFiles(root);
  if (!listing.ok) return listing;
  const texts = new Map<string, string>();
  for (const path of listing.files.filter((file) => isRemovalSource(scope, file))) {
    const read = readRepositoryText(SOURCE_FILE, root, path);
    if (!read.ok) return read;
    if (read.text !== null) texts.set(path, read.text);
  }
  return { ok: true, value: Object.freeze({ scope, texts }) };
}
