/**
 * Judging a Claude implementation-attempt sidecar's recorded TaskGraph path,
 * and placing the sidecar against one TaskGraph (ADR-0122).
 *
 * One rule judges a recorded path against where it resolves now:
 * `judgeRecordedTaskGraph`. The per-Agent snapshot uses it directly: the
 * Agent's own TaskGraph must still resolve canonically. The scan of the
 * machine-global subagent directory layers the scope comparison on top
 * (`sidecarTaskGraphScope`): every project's sidecars sit in that directory
 * side by side, so a reader scoped to one TaskGraph sets aside every sidecar
 * that provably names another before it requires anything of that other
 * graph. One project's orphaned sidecar (its TaskGraph since deleted) never
 * degrades another project's answer. A sidecar it cannot prove foreign may be
 * its own, and the reader fails closed on it.
 *
 * Failures are values here; the shell renders their wording once.
 */

import { isAbsolute, resolve } from "node:path";
import { match } from "ts-pattern";

/**
 * The TaskGraph path a sidecar's record names: absolute, normalised syntax, as
 * the publisher wrote it. Not yet resolved, so it may name nothing now.
 */
export type RecordedTaskGraphPath = string & { readonly __brand: "RecordedTaskGraphPath" };

/** A TaskGraph path the filesystem resolved: the real path, every link followed. */
export type CanonicalTaskGraphPath = string & { readonly __brand: "CanonicalTaskGraphPath" };

/** Parse a stored TaskGraph path: absolute and already normalised, or null. */
export function parseRecordedTaskGraphPath(raw: unknown): RecordedTaskGraphPath | null {
  return typeof raw === "string" && isAbsolute(raw) && resolve(raw) === raw
    ? raw as RecordedTaskGraphPath
    : null;
}

/**
 * Brand a path the filesystem just resolved. Swap protection only: the cast
 * checks nothing, so only a resolver (or a test naming a fixed path) mints one.
 */
export const CanonicalTaskGraphPath = (resolvedPath: string): CanonicalTaskGraphPath =>
  resolvedPath as CanonicalTaskGraphPath;

/** Where a recorded TaskGraph path resolves on the filesystem now. */
export type RecordedTaskGraphResolution =
  | Readonly<{ kind: "resolved"; canonicalPath: CanonicalTaskGraphPath }>
  /** No file can be at the path (ENOENT, or ENOTDIR through a component that is a file). */
  | Readonly<{ kind: "absent" }>
  | Readonly<{ kind: "unresolvable"; reason: string }>;

/** What a recorded TaskGraph path is, judged against where it resolves now. */
export type RecordedTaskGraphJudgement =
  /** It resolves to itself: the canonical path the publisher wrote. */
  | Readonly<{ kind: "canonical"; path: CanonicalTaskGraphPath }>
  /** It resolves to a different path: a link, or a TaskGraph moved since. */
  | Readonly<{ kind: "non-canonical"; recorded: RecordedTaskGraphPath; resolvesTo: CanonicalTaskGraphPath }>
  /** It names nothing now, or cannot be resolved. */
  | Readonly<{
      kind: "unavailable";
      recorded: RecordedTaskGraphPath;
      resolution: Exclude<RecordedTaskGraphResolution, { kind: "resolved" }>;
    }>;

/** Why a recorded TaskGraph path cannot be read as the TaskGraph it names. */
export type RecordedTaskGraphFailure = Exclude<RecordedTaskGraphJudgement, { kind: "canonical" }>;

/** Two paths spelled the same; the brands say where each came from, not what it names. */
const samePath = (left: string, right: string): boolean => left === right;

/** Judge `recorded` by where it resolves now: canonical only when it resolves to itself. */
export function judgeRecordedTaskGraph(
  recorded: RecordedTaskGraphPath,
  resolution: RecordedTaskGraphResolution,
): RecordedTaskGraphJudgement {
  return match(resolution)
    .with({ kind: "resolved" }, ({ canonicalPath }): RecordedTaskGraphJudgement => samePath(canonicalPath, recorded)
      ? Object.freeze({ kind: "canonical", path: canonicalPath })
      : Object.freeze({ kind: "non-canonical", recorded, resolvesTo: canonicalPath }))
    .with({ kind: "absent" }, { kind: "unresolvable" }, (unresolved): RecordedTaskGraphJudgement =>
      Object.freeze({ kind: "unavailable", recorded, resolution: unresolved }))
    .exhaustive();
}

/** Whether a sidecar belongs to the TaskGraph a reader is scoped to. */
export type SidecarTaskGraphScope =
  | Readonly<{ kind: "this-task-graph" }>
  /** Provably another TaskGraph's, whether or not that graph still exists. */
  | Readonly<{ kind: "other-task-graph" }>
  /** It may be this TaskGraph's, but its recorded path cannot be read as such. */
  | Readonly<{ kind: "unplaceable"; failure: RecordedTaskGraphFailure }>;

const THIS_TASK_GRAPH: SidecarTaskGraphScope = Object.freeze({ kind: "this-task-graph" });
const OTHER_TASK_GRAPH: SidecarTaskGraphScope = Object.freeze({ kind: "other-task-graph" });
const unplaceable = (failure: RecordedTaskGraphFailure): SidecarTaskGraphScope =>
  Object.freeze({ kind: "unplaceable", failure });

/**
 * Place a sidecar whose recorded path was judged `judgement` against `scope`,
 * the canonical path of the TaskGraph in scope.
 *
 * Another TaskGraph's only when proven: neither the recorded path nor where it
 * resolves is the scope, or the recorded path differs from the scope and names
 * nothing (that graph was deleted, and its absence is not this graph's
 * concern). This TaskGraph's only when the record names the scope canonically.
 * Everything else may be this graph's and cannot be read as such.
 */
export function sidecarTaskGraphScope(
  judgement: RecordedTaskGraphJudgement,
  scope: CanonicalTaskGraphPath,
): SidecarTaskGraphScope {
  return match(judgement)
    .with({ kind: "canonical" }, ({ path }) => samePath(path, scope) ? THIS_TASK_GRAPH : OTHER_TASK_GRAPH)
    .with({ kind: "non-canonical" }, (failure) =>
      samePath(failure.recorded, scope) || samePath(failure.resolvesTo, scope) ? unplaceable(failure) : OTHER_TASK_GRAPH)
    .with({ kind: "unavailable" }, (failure) =>
      failure.resolution.kind === "absent" && !samePath(failure.recorded, scope) ? OTHER_TASK_GRAPH : unplaceable(failure))
    .exhaustive();
}
