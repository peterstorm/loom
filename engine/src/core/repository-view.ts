/**
 * The repository as one judgement sees it (loom#349): what its rules need of
 * the repository, and the one observation they all select from.
 *
 * Several rules can judge one decomposition by the repository's files. Each
 * says what it needs (`RepositoryNeed`), the needs are united, and the shell
 * answers them with one listing and at most one read of each file
 * (`observeRepository`). So no two rules can see different trees, and a rule
 * added later adds a need, not a pass over the disk.
 *
 * Pure module: no I/O, no clock, no randomness.
 */

import { nonEmpty } from "./orchestration-contract/identity";

/**
 * What a judgement needs of the repository: nothing, so the shell does not
 * even list it, or the text of each listed file `reads` names and whether each
 * path of `presence` exists (listed or not: Git lists no ignored file).
 */
export type RepositoryNeed =
  | Readonly<{ kind: "nothing" }>
  | Readonly<{ kind: "files"; reads: (path: string) => boolean; presence: readonly string[] }>;

export const NOTHING_NEEDED: RepositoryNeed = Object.freeze({ kind: "nothing" });

/** The need that answers every one of `needs`. */
export function unitedNeed(needs: readonly RepositoryNeed[]): RepositoryNeed {
  const owed = nonEmpty(needs.flatMap((need) => (need.kind === "files" ? [need] : [])));
  return owed === null ? NOTHING_NEEDED : Object.freeze({
    kind: "files",
    reads: (path: string) => owed.some((need) => need.reads(path)),
    presence: owed.flatMap(({ presence }) => presence),
  });
}

/** One observation of the repository, answering one need. */
export type RepositoryView = Readonly<{
  /** Every file the repository lists, read or not. */
  files: readonly string[];
  /** Path → text of each file the need reads. A binary file and one gone since the listing have none. */
  texts: ReadonlyMap<string, string>;
  /** The paths of the need's `presence` that exist. */
  present: ReadonlySet<string>;
}>;

/** The view that answers `NOTHING_NEEDED`. */
export const NOTHING_SEEN: RepositoryView = Object.freeze({ files: [], texts: new Map<string, string>(), present: new Set<string>() });
