/**
 * Which of an implemented attempt's declared files reach the main tree
 * (ADR-0167, "Installation").
 *
 * Three trees over the Task's declared paths decide it: what the attempt
 * started from (`base`), what it left (`attempt`) and what the main tree holds
 * now (`main`). `orchestration/attempt-installer.ts` reads them and writes
 * the paths; nothing here does I/O. Pure.
 */
import type { ScopeTreeEntry } from "./scope-tree";
import { nonEmpty, type NonEmpty } from "./orchestration-contract";

/** The leaves the declared paths hold, as Git would store them: one entry per file or symlink. */
export type DeclaredTree = readonly ScopeTreeEntry[];

export type AttemptTrees = Readonly<{ base: DeclaredTree; attempt: DeclaredTree; main: DeclaredTree }>;

/**
 * What to do with the main tree. A conflict names nothing to install, so an
 * attempt is installed whole or not at all.
 */
export type InstallDecision =
  /** The paths still to be made what the attempt left, a deletion included. Empty when nothing is left to do. */
  | Readonly<{ kind: "install"; paths: readonly string[] }>
  /** The main tree holds neither the base nor the attempt's version of these paths: someone else changed them. */
  | Readonly<{ kind: "conflict"; paths: NonEmpty<string> }>;

type Leaf = ScopeTreeEntry | undefined;

const byPath = (tree: DeclaredTree): ReadonlyMap<string, ScopeTreeEntry> =>
  new Map(tree.map((entry) => [entry.path, entry] as const));

/** The same content under the same mode, or both absent. */
const sameLeaf = (left: Leaf, right: Leaf): boolean => left?.mode === right?.mode && left?.sha === right?.sha;

/** Whether the attempt left every declared path as it started: nothing of it is worth carrying over. */
export function leftAsStarted({ base, attempt }: Pick<AttemptTrees, "base" | "attempt">): boolean {
  const started = byPath(base);
  return base.length === attempt.length && attempt.every((entry) => sameLeaf(entry, started.get(entry.path)));
}

/**
 * Decide every path before any is written. A path that already holds the
 * attempt's version needs nothing, so deciding again after a crash yields
 * exactly the paths that were not yet done, in whatever order they were taken.
 */
export function decideAttemptInstallation({ base, attempt, main }: AttemptTrees): InstallDecision {
  const [started, left, now] = [byPath(base), byPath(attempt), byPath(main)];
  const paths = [...new Set([...started.keys(), ...left.keys(), ...now.keys()])].sort();
  const pending = paths.filter((path) => !sameLeaf(now.get(path), left.get(path)));
  const conflicts = nonEmpty(pending.filter((path) => !sameLeaf(now.get(path), started.get(path))));
  return conflicts === null ? { kind: "install", paths: pending } : { kind: "conflict", paths: conflicts };
}
