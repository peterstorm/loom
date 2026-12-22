/**
 * Which of an implemented attempt's declared files reach the main tree
 * (ADR-0167, "Installation").
 *
 * Three trees over the Task's declared paths decide it: what the attempt
 * started from (`base`), what it left (`attempt`) and what the main tree holds
 * now (`main`). The shell reads them and performs the steps; nothing here does
 * I/O. Pure.
 */
import type { DistillSnapshotEntry } from "./distill-snapshot";
import { nonEmpty, type NonEmpty } from "./orchestration-contract";

/** The leaves the declared paths hold, as Git would store them: one entry per file or symlink. */
export type DeclaredTree = readonly DistillSnapshotEntry[];

export type AttemptTrees = Readonly<{ base: DeclaredTree; attempt: DeclaredTree; main: DeclaredTree }>;

/** One change to the main tree. */
export type InstallStep =
  | Readonly<{ kind: "remove"; path: string }>
  | Readonly<{ kind: "write"; entry: DistillSnapshotEntry }>;

/**
 * What to do with the main tree. A conflict carries no step, so an attempt is
 * installed whole or not at all.
 */
export type InstallDecision =
  /** Removals come before writes, so a file can take a directory's place and the reverse. Empty when nothing is left to do. */
  | Readonly<{ kind: "install"; steps: readonly InstallStep[] }>
  /** The main tree holds neither the base nor the attempt's version of these paths: someone else changed them. */
  | Readonly<{ kind: "conflict"; paths: NonEmpty<string> }>;

type Leaf = DistillSnapshotEntry | undefined;

const byPath = (tree: DeclaredTree): ReadonlyMap<string, DistillSnapshotEntry> =>
  new Map(tree.map((entry) => [entry.path, entry] as const));

/** The same content under the same mode, or both absent. */
const sameLeaf = (left: Leaf, right: Leaf): boolean => left?.mode === right?.mode && left?.sha === right?.sha;

/**
 * Decide every path before any is written. A path that already holds the
 * attempt's version needs nothing, so deciding again after a crash yields
 * exactly the steps that were not yet done.
 */
export function decideAttemptInstallation({ base, attempt, main }: AttemptTrees): InstallDecision {
  const [started, left, now] = [byPath(base), byPath(attempt), byPath(main)];
  const paths = [...new Set([...started.keys(), ...left.keys(), ...now.keys()])].sort();
  const pending = paths.filter((path) => !sameLeaf(now.get(path), left.get(path)));
  const conflicts = nonEmpty(pending.filter((path) => !sameLeaf(now.get(path), started.get(path))));
  if (conflicts !== null) return { kind: "conflict", paths: conflicts };
  const removals = pending.filter((path) => !left.has(path)).map((path): InstallStep => ({ kind: "remove", path }));
  const writes = pending.flatMap((path): readonly InstallStep[] => {
    const entry = left.get(path);
    return entry === undefined ? [] : [{ kind: "write", entry }];
  });
  return { kind: "install", steps: [...removals, ...writes] };
}
