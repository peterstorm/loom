/**
 * Placing a Claude implementation-attempt sidecar against one TaskGraph.
 *
 * The subagent directory is machine-global: every project's sidecars sit in
 * it side by side. A reader scoped to one TaskGraph must set aside every
 * sidecar that provably names another before it requires anything of that
 * other graph, so one project's orphaned sidecar (its TaskGraph since
 * deleted) never degrades another project's answer. A sidecar it cannot
 * prove foreign may be its own, and the reader fails closed on it.
 */

import { match } from "ts-pattern";

/** Where a sidecar's recorded TaskGraph path resolves on the filesystem now. */
export type RecordedTaskGraphResolution =
  | Readonly<{ kind: "resolved"; canonicalPath: string }>
  /** No file can be at the path (ENOENT, or ENOTDIR through a component that is a file). */
  | Readonly<{ kind: "absent" }>
  | Readonly<{ kind: "unresolvable"; reason: string }>;

/** Whether a sidecar belongs to the TaskGraph a reader is scoped to. */
export type SidecarTaskGraphScope =
  | Readonly<{ kind: "this-task-graph" }>
  /** Provably another TaskGraph's, whether or not that graph still exists. */
  | Readonly<{ kind: "other-task-graph" }>
  /** It may be this TaskGraph's, but cannot be read as such. */
  | Readonly<{ kind: "unplaceable"; reason: string }>;

const THIS_TASK_GRAPH: SidecarTaskGraphScope = Object.freeze({ kind: "this-task-graph" });
const OTHER_TASK_GRAPH: SidecarTaskGraphScope = Object.freeze({ kind: "other-task-graph" });
const NOT_CANONICAL: SidecarTaskGraphScope = Object.freeze({
  kind: "unplaceable",
  reason: "implementation sidecar TaskGraph path is not canonical",
});
const unavailablePath = (reason: string): SidecarTaskGraphScope =>
  Object.freeze({ kind: "unplaceable", reason: `implementation sidecar TaskGraph path is unavailable: ${reason}` });

/**
 * Place a sidecar recording `recordedPath` against `scopePath`, the canonical
 * path of the TaskGraph in scope, given where the recorded path resolves now.
 *
 * Another TaskGraph's only when proven: the recorded path differs from the
 * scope and either names nothing (that graph was deleted, and its absence is
 * not this graph's concern) or resolves elsewhere. This TaskGraph's only when
 * the record names the scope exactly and that path still resolves to itself.
 * Everything else may be this graph's and cannot be read as such.
 */
export function sidecarTaskGraphScope(
  recordedPath: string,
  scopePath: string,
  resolution: RecordedTaskGraphResolution,
): SidecarTaskGraphScope {
  const recordsScope = recordedPath === scopePath;
  return match(resolution)
    .with({ kind: "unresolvable" }, ({ reason }) => unavailablePath(reason))
    .with({ kind: "absent" }, () => recordsScope ? unavailablePath(`${recordedPath} is absent`) : OTHER_TASK_GRAPH)
    .with({ kind: "resolved" }, ({ canonicalPath }) => {
      if (recordsScope) return canonicalPath === scopePath ? THIS_TASK_GRAPH : NOT_CANONICAL;
      return canonicalPath === scopePath ? NOT_CANONICAL : OTHER_TASK_GRAPH;
    })
    .exhaustive();
}
