/**
 * Whether a worker can see the files it is asked to judge (functional core: the
 * caller says which paths exist where).
 *
 * A verifier that does not find a file votes that nothing proves the finding,
 * and that vote counts. So a request about files its worker cannot see must go
 * to another one.
 */

import { isRecord } from "./plain-record";

/** Every path a packet section names as a `file`: where its findings, and the evidence for them, stand. */
export function citedFiles(section: string): readonly string[] {
  let raw: unknown;
  try {
    raw = JSON.parse(section);
  } catch {
    return Object.freeze([]);
  }
  const found = new Set<string>();
  const waiting: unknown[] = [raw];
  for (let value = waiting.pop(); value !== undefined; value = waiting.pop()) {
    if (Array.isArray(value)) waiting.push(...(value as readonly unknown[]).filter((item) => item !== undefined));
    else if (isRecord(value)) {
      if (typeof value.file === "string" && value.file !== "") found.add(value.file);
      waiting.push(...Object.values(value).filter((item) => item !== undefined));
    }
  }
  return Object.freeze([...found].sort());
}

/** Where a cited path can be found: in the repository, and in what the worker is shown of it. */
export type SourceSight = Readonly<{ inRepository: (path: string) => boolean; shown: (path: string) => boolean }>;

/**
 * Why the worker cannot judge what `cited` names, or null when it can: a file is
 * kept from it, or none of them is there at all, so this is another repository.
 * One missing file among others is the finding's own matter, such as a deleted one.
 */
export function unseenCitation(cited: readonly string[], { inRepository, shown }: SourceSight): string | null {
  const kept = cited.find((path) => inRepository(path) && !shown(path));
  if (kept !== undefined) return `it is about ${kept}, which this worker is not shown`;
  return cited.length > 0 && !cited.some(inRepository) ? `it is about ${cited[0]}, which is not in this repository` : null;
}
