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
 * Pure: the shell observes the tree and keeps the log.
 */
import { match } from "ts-pattern";
import { engineOwnedPathClass, isInAgentWorktree } from "./engine-owned-paths";
import { nonEmpty, type ArtifactDigest, type DomainResult, type NonEmpty } from "./orchestration-contract/identity";
import { compareStrings } from "./ordering";
import type { ReviewPath } from "./review-path";

/** One file as it was observed: its path, and a digest of its type, mode and bytes. */
export type TreeFile = Readonly<{ path: ReviewPath; digest: ArtifactDigest }>;
export type BatchRequest = Readonly<{ requestId: string; role: string }>;
/** The repository as it was when a batch was printed. */
export type BatchTree = Readonly<{ kind: "batch-tree"; root: string; requests: NonEmpty<BatchRequest>; files: readonly TreeFile[] }>;
/** One entry of a run's log: a batch that went out, or that the run is done and compares nothing more. */
export type TreeLogEntry = BatchTree | Readonly<{ kind: "closed" }>;

/** What a printed action means for the batches: it sends one out, it finishes the run, or neither. */
export type PrintedStep = Readonly<{ kind: "sends"; requests: NonEmpty<BatchRequest> }> | Readonly<{ kind: "finishes" }> | Readonly<{ kind: "waits" }>;

/** Whether `path` is the project's: what the engine writes, and an agent's own worktree, change while a batch is out. */
export const isProjectPath = (path: string): boolean => engineOwnedPathClass(path) === null && !isInAgentWorktree(path);

export type TreeChange = Readonly<{ path: ReviewPath; change: "added" | "changed" | "removed" }>;

/** Every path that differs between two observations, in path order. */
export function treeChanges(before: readonly TreeFile[], after: readonly TreeFile[]): readonly TreeChange[] {
  const was = new Map(before.map(({ path, digest }) => [path, digest]));
  const is = new Map(after.map(({ path, digest }) => [path, digest]));
  return [...new Set([...was.keys(), ...is.keys()])].sort(compareStrings).flatMap((path): readonly TreeChange[] => {
    if (!was.has(path)) return [{ path, change: "added" }];
    if (!is.has(path)) return [{ path, change: "removed" }];
    return was.get(path) === is.get(path) ? [] : [{ path, change: "changed" }];
  });
}

/** The most paths one report names; the rest are counted. */
export const MAX_REPORTED_CHANGES = 50;

/** What the printed action says of the tree, when there is anything to say. */
export type TreeChangeReport =
  | Readonly<{ kind: "changed"; whileOut: NonEmpty<BatchRequest>; changes: NonEmpty<TreeChange>; notListed: number; advice: string }>
  | Readonly<{ kind: "not-compared"; reason: string }>;

const ADVICE = "These files changed after the agents in `whileOut` were sent out. Those agents only read the repository, so none of them " +
  "should have written there. Look at each file, and undo what nobody meant to change before you resume: a check that fails now may fail because of it.";

function reportChanges(batch: BatchTree, now: readonly TreeFile[]): TreeChangeReport | null {
  const all = treeChanges(batch.files, now);
  const changes = nonEmpty(all.slice(0, MAX_REPORTED_CHANGES));
  return changes === null ? null
    : { kind: "changed", whileOut: batch.requests, changes, notListed: all.length - changes.length, advice: ADVICE };
}

/** Whether `requests` are requests of `batch` printed again: the tree is still compared with how it was the first time. */
const isPrintedAgain = (batch: BatchTree, requests: readonly BatchRequest[]): boolean =>
  requests.every(({ requestId }) => batch.requests.some((known) => known.requestId === requestId));

/** The tree at `root` now, or why it could not be read. */
export type TreeNow = DomainResult<Readonly<{ root: string; files: readonly TreeFile[] }>, string>;

/** What the action says of the tree as it is `now`, against the batch that was out, and the entry its own step adds to the log. */
export function settleTree(out: BatchTree | null, step: PrintedStep, now: TreeNow): Readonly<{ report: TreeChangeReport | null; entry: TreeLogEntry | null }> {
  const entry = match(step)
    .returnType<TreeLogEntry | null>()
    .with({ kind: "sends" }, ({ requests }) =>
      !now.ok || (out !== null && isPrintedAgain(out, requests)) ? null : { kind: "batch-tree", root: now.value.root, requests, files: now.value.files })
    .with({ kind: "finishes" }, () => ({ kind: "closed" }))
    .with({ kind: "waits" }, () => null)
    .exhaustive();
  if (!now.ok) return { report: { kind: "not-compared", reason: now.error }, entry };
  return { report: out === null ? null : reportChanges(out, now.value.files), entry };
}
