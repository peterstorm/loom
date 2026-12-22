/**
 * Installs an implemented attempt's declared files into the main tree
 * (ADR-0167, "Installation"), over `scope-tree-store.ts`.
 *
 * Installing compares the attempt's base (`attempt-base.ts`) with what the
 * attempt left and what the main tree holds (`core/attempt-installation.ts`),
 * and writes only when no path conflicts. A path that any of the three holds
 * is read in all of them, whatever each tree's ignore rules say: a file one
 * tree does not list is still there. Calling it again after a crash finishes
 * the installation.
 *
 * The caller holds the State File lock. That keeps two installations apart; it
 * does not stop a person editing the main tree between the comparison and the
 * write.
 */
import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { IsolatedCodeRoot } from "../attempt-workspace";
import { decideAttemptInstallation, type DeclaredTree, type InstallDecision } from "../core/attempt-installation";
import type { AttemptName } from "../core/attempt-worktree";
import { nonEmpty, type DomainResult } from "../core/orchestration-contract";
import type { ScopeTreeEntry } from "../core/scope-tree";
import { describeCause } from "../utils/describe-cause";
import type { ResolvedBaseDirectory } from "../utils/no-follow-fs";
import { declaredLeafPaths, readAttemptBase, type AttemptBaseFailure } from "./attempt-base";
import { captureLeaves, writeLeaves, type ScopeTreeOutcome } from "./scope-tree-store";

/** The two trees one attempt has, what it may change, and the attempt itself. */
export type AttemptInstallation = Readonly<{
  mainTree: ResolvedBaseDirectory;
  codeRoot: IsolatedCodeRoot;
  /** The Task's declared paths, repository-relative. */
  declared: readonly string[];
  attempt: AttemptName;
}>;

/** What the attempt left at its declared paths, and at every path its base holds, listed or not. */
export function leavesOfAttempt(codeRoot: IsolatedCodeRoot, declared: readonly string[], known: readonly string[]): DomainResult<DeclaredTree, AttemptBaseFailure> {
  const listed = declaredLeafPaths(codeRoot, declared);
  return listed.ok ? captureLeaves(codeRoot, [...new Set([...known, ...listed.value])]) : listed;
}

/** The first file at or below `path` that is not in `leaving`, or null. A link counts as a file. */
function fileBelow(mainTree: string, path: string, leaving: ReadonlySet<string>): string | null {
  const stat = lstatSync(join(mainTree, path), { throwIfNoEntry: false });
  if (stat === undefined) return null;
  if (!stat.isDirectory()) return leaving.has(path) ? null : path;
  for (const name of readdirSync(join(mainTree, path))) {
    const found = fileBelow(mainTree, `${path}/${name}`, leaving);
    if (found !== null) return found;
  }
  return null;
}

/** What stands where `path` must be written: a file in the place of one of its directories, or one below a directory in its own place. */
function inTheWayOf(mainTree: string, { path }: ScopeTreeEntry, leaving: ReadonlySet<string>): string | null {
  const segments = path.split("/");
  for (const [depth] of segments.slice(0, -1).entries()) {
    const parent = segments.slice(0, depth + 1).join("/");
    const stat = lstatSync(join(mainTree, parent), { throwIfNoEntry: false });
    if (stat === undefined) return null;
    if (!stat.isDirectory()) return leaving.has(parent) ? null : parent;
  }
  return lstatSync(join(mainTree, path), { throwIfNoEntry: false })?.isDirectory() === true ? fileBelow(mainTree, path, leaving) : null;
}

/** The main tree's files that no tree above lists and that writing `paths` would have to delete. */
function filesInTheWay(mainTree: ResolvedBaseDirectory, paths: readonly string[], left: DeclaredTree): ScopeTreeOutcome<readonly string[]> {
  const written = left.filter(({ path }) => paths.includes(path));
  const leaving = new Set(paths.filter((path) => !written.some((entry) => entry.path === path)));
  const found = new Set<string>();
  for (const entry of written) {
    try {
      const obstacle = inTheWayOf(mainTree, entry, leaving);
      if (obstacle !== null) found.add(obstacle);
    } catch (cause) {
      return { ok: false, error: { kind: "scope-path-failed", path: entry.path, detail: describeCause(cause) } };
    }
  }
  return { ok: true, value: [...found].sort() };
}

/** Install the attempt, or name what conflicts and write nothing. The decision it acted on. */
export function installAttempt({ mainTree, codeRoot, declared, attempt }: AttemptInstallation): DomainResult<InstallDecision, AttemptBaseFailure> {
  const base = readAttemptBase(mainTree, attempt);
  if (!base.ok) return base;
  const present = declaredLeafPaths(mainTree, declared);
  if (!present.ok) return present;
  const left = leavesOfAttempt(codeRoot, declared, [...base.value.map(({ path }) => path), ...present.value]);
  if (!left.ok) return left;
  const everyPath = new Set([...base.value, ...left.value].map(({ path }) => path).concat(present.value));
  const main = captureLeaves(mainTree, [...everyPath]);
  if (!main.ok) return main;
  const decision = decideAttemptInstallation({ base: base.value, attempt: left.value, main: main.value });
  if (decision.kind === "conflict" || decision.paths.length === 0) return { ok: true, value: decision };
  const inTheWay = filesInTheWay(mainTree, decision.paths, left.value);
  if (!inTheWay.ok) return inTheWay;
  const conflicts = nonEmpty(inTheWay.value);
  if (conflicts !== null) return { ok: true, value: { kind: "conflict", paths: conflicts } };
  const written = writeLeaves(mainTree, declared, decision.paths, left.value);
  return written.ok ? { ok: true, value: decision } : written;
}
