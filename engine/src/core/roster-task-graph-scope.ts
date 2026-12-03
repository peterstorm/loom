/**
 * Placing one session's `.active` roster against one TaskGraph (ADR-0122).
 *
 * The subagent directory is machine-global: every project's rosters sit in it
 * side by side, each beside the `<session>.task_graph` pointer naming the
 * TaskGraph it serves. A reader asking "is any subagent active for THIS
 * TaskGraph" sets a roster aside only when its pointer proves it serves
 * another graph, or when the roster is readable and no pointer binds it to
 * any graph. A roster it cannot read and cannot prove foreign may be serving
 * this graph, so the answer is `unavailable` (fail closed), never "idle".
 *
 * An empty or vanished roster is idle whatever graph it serves; the shell
 * skips it before reading the pointer, so it never reaches this rule.
 */

import { match } from "ts-pattern";

/** What a non-empty roster's stat said. */
export type RosterObservation =
  | Readonly<{ kind: "occupied" }>
  /** The stat failed with something other than ENOENT (EACCES, ELOOP, ...). */
  | Readonly<{ kind: "unstatable"; reason: string }>;

/** What the session's `<session>.task_graph` pointer said. */
export type TaskGraphPointerObservation =
  /** No pointer file (ENOENT): the roster is bound to no TaskGraph. */
  | Readonly<{ kind: "absent" }>
  | Readonly<{ kind: "names"; path: string }>
  | Readonly<{ kind: "malformed"; error: string }>
  | Readonly<{ kind: "unreadable"; reason: string }>;

/** Whether a roster serves the TaskGraph in scope, as far as its pointer and stat can say. */
export type RosterTaskGraphScope =
  /** Bound to this TaskGraph and readable: its entries decide whether it is activity. */
  | Readonly<{ kind: "this-task-graph" }>
  /** Bound to another TaskGraph, or readable and bound to none. */
  | Readonly<{ kind: "not-this-task-graph" }>
  | Readonly<{ kind: "unavailable"; reason: string }>;

const THIS_TASK_GRAPH: RosterTaskGraphScope = Object.freeze({ kind: "this-task-graph" });
const NOT_THIS_TASK_GRAPH: RosterTaskGraphScope = Object.freeze({ kind: "not-this-task-graph" });
const unavailable = (reason: string): RosterTaskGraphScope => Object.freeze({ kind: "unavailable", reason });

/**
 * Place `session`'s roster `rosterName` against `wanted`, the resolved path of
 * the TaskGraph in scope.
 *
 * A pointer that cannot be read or parsed is `unavailable` whatever the
 * roster's state: the session may serve this graph. A pointer naming another
 * graph sets the roster aside even when the roster cannot be stat'ed. With no
 * pointer, a readable roster is bound to no graph, but one that cannot be
 * stat'ed cannot be proven foreign and is `unavailable`. A pointer naming this
 * graph makes a roster that cannot be stat'ed `unavailable`.
 */
export function rosterTaskGraphScope(
  session: string,
  rosterName: string,
  roster: RosterObservation,
  pointer: TaskGraphPointerObservation,
  wanted: string,
): RosterTaskGraphScope {
  const rosterFault = roster.kind === "unstatable" ? `cannot stat roster ${rosterName} (${roster.reason})` : null;
  return match(pointer)
    .with({ kind: "malformed" }, ({ error }) => unavailable(`malformed task-graph pointer for ${session}: ${error}`))
    .with({ kind: "unreadable" }, ({ reason }) => unavailable(`cannot read the task-graph pointer for ${session} (${reason})`))
    .with({ kind: "names" }, ({ path }) => {
      if (path !== wanted) return NOT_THIS_TASK_GRAPH;
      return rosterFault === null ? THIS_TASK_GRAPH : unavailable(rosterFault);
    })
    .with({ kind: "absent" }, () => rosterFault === null
      ? NOT_THIS_TASK_GRAPH
      : unavailable(`${rosterFault}, and no task-graph pointer places it on another graph`))
    .exhaustive();
}
