/**
 * The repository as one judgement sees it (loom#349): what its rules ask of
 * the repository, and the one observation that answers them all.
 *
 * Several rules can judge one decomposition by the repository's files. Each
 * asks a `RepositoryQuestion`: what it needs, with how it answers from a view
 * of that. Questions are asked together, and the shell answers them with one
 * listing and at most one read of each file (`observeRepository`), handing
 * back the answer and never the view. So no two rules can see different trees,
 * no rule can be handed a view observed for another need, and a rule added
 * later adds a question, not a pass over the disk.
 *
 * Pure module: no I/O, no clock, no randomness.
 */

/**
 * What a judgement needs of the repository: nothing, so the shell does not
 * even list it, or the text of each listed file `reads` names and whether each
 * path of `presence` exists (listed or not: Git lists no ignored file).
 */
export type RepositoryNeed =
  | Readonly<{ kind: "nothing" }>
  | Readonly<{ kind: "files"; reads: (path: string) => boolean; presence: readonly string[] }>;

export const NOTHING_NEEDED: RepositoryNeed = Object.freeze({ kind: "nothing" });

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

/**
 * A question to the repository: what it needs, and its answer from a view that
 * holds at least that. The view can hold more, since other questions share it,
 * so `answer` selects what it judges.
 */
export type RepositoryQuestion<T> = Readonly<{ need: RepositoryNeed; answer: (view: RepositoryView) => T }>;

function unitedNeed(one: RepositoryNeed, other: RepositoryNeed): RepositoryNeed {
  if (one.kind === "nothing") return other;
  if (other.kind === "nothing") return one;
  return { kind: "files", reads: (path) => one.reads(path) || other.reads(path), presence: [...one.presence, ...other.presence] };
}

/** Two questions answered from one view. */
export const askedTogether = <A, B>(one: RepositoryQuestion<A>, other: RepositoryQuestion<B>): RepositoryQuestion<readonly [A, B]> => ({
  need: unitedNeed(one.need, other.need),
  answer: (view) => [one.answer(view), other.answer(view)],
});
