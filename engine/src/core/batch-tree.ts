/**
 * What happened to a repository's files while a batch of agents was out
 * (loom#481, ADR-0181). An engine-issued batch only reads the repository, but
 * its agents have a shell, so any of them can leave or change a file there. The
 * engine keeps the files as they were when it printed a batch, and the next
 * action it prints for that run names every file that differs since.
 *
 * It says which batch was out and not who wrote: the batch runs at once, and
 * an operator or another session may work in the same tree.
 *
 * Pure: the shell observes the tree and keeps the record.
 */
import { engineOwnedPathClass, isInAgentWorktree } from "./engine-owned-paths";
import { nonEmpty, type NonEmpty } from "./orchestration-contract/identity";
import { compareStrings } from "./ordering";

/** One file as it was observed: its path, and a digest of its type, mode and bytes. */
export type TreeFile = Readonly<{ path: string; digest: string }>;
export type BatchRequest = Readonly<{ requestId: string; role: string }>;
/** The repository as it was when a batch was printed. */
export type BatchTree = Readonly<{
  root: string;
  /** How many requests the run had issued by then: a later batch has issued more. */
  issued: number;
  requests: readonly BatchRequest[];
  files: readonly TreeFile[];
}>;

/** Whether `path` is the project's: what the engine writes, and an agent's own worktree, change while a batch is out. */
export const isProjectPath = (path: string): boolean => engineOwnedPathClass(path) === null && !isInAgentWorktree(path);

/** The latest of a run's recorded batches, or null when it has none. */
export const latestBatch = (batches: readonly BatchTree[]): BatchTree | null =>
  batches.reduce<BatchTree | null>((latest, batch) => latest === null || batch.issued > latest.issued ? batch : latest, null);

/** Whether `requests` are requests of `batch` printed again: the tree is still compared with how it was the first time. */
export const isPrintedAgain = (batch: BatchTree, requests: readonly BatchRequest[]): boolean =>
  requests.every(({ requestId }) => batch.requests.some((known) => known.requestId === requestId));

export type TreeChange = Readonly<{ path: string; change: "added" | "changed" | "removed" }>;

/** Every project path that differs between two observations, in path order. */
export function treeChanges(before: readonly TreeFile[], after: readonly TreeFile[]): readonly TreeChange[] {
  const was = new Map(before.map(({ path, digest }) => [path, digest]));
  const is = new Map(after.map(({ path, digest }) => [path, digest]));
  return [...new Set([...was.keys(), ...is.keys()])].filter(isProjectPath).sort(compareStrings).flatMap((path): readonly TreeChange[] => {
    if (!was.has(path)) return [{ path, change: "added" }];
    if (!is.has(path)) return [{ path, change: "removed" }];
    return was.get(path) === is.get(path) ? [] : [{ path, change: "changed" }];
  });
}

/** The most paths one report names; the rest are counted. */
export const MAX_REPORTED_CHANGES = 50;

/** What the printed action says of the tree, when there is anything to say. */
export type TreeChangeReport =
  | Readonly<{ kind: "changed"; whileOut: readonly BatchRequest[]; changes: NonEmpty<TreeChange>; notListed: number; advice: string }>
  | Readonly<{ kind: "not-compared"; reason: string }>;

const ADVICE = "These files changed after the agents in `whileOut` were sent out. Those agents only read the repository, so none of them " +
  "should have written there. Look at each file, and undo what nobody meant to change before you resume: a check that fails now may fail because of it.";

/** What changed since `batch` was printed, or null when nothing did. */
export function reportChanges(batch: BatchTree, now: readonly TreeFile[]): TreeChangeReport | null {
  const all = treeChanges(batch.files, now);
  const changes = nonEmpty(all.slice(0, MAX_REPORTED_CHANGES));
  return changes === null ? null
    : { kind: "changed", whileOut: batch.requests, changes, notListed: all.length - changes.length, advice: ADVICE };
}
