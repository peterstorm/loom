/**
 * `rosterTaskGraphScope`: one session's roster against the TaskGraph in scope
 * (ADR-0122). A roster is set aside only when its pointer proves it serves
 * another graph, or when it is readable and no pointer binds it to any graph;
 * a roster that cannot be read and cannot be proven foreign fails closed.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  rosterTaskGraphScope,
  type RosterObservation,
  type RosterTaskGraphScope,
  type TaskGraphPointerObservation,
} from "../../src/core/roster-task-graph-scope";

const WANTED = "/repo/ours/.claude/state/active_task_graph.json";
const OTHER = "/repo/theirs/.claude/state/active_task_graph.json";
const SESSION = "session-a";
const ROSTER = `${SESSION}.active`;

const OCCUPIED: RosterObservation = { kind: "occupied" };
const UNSTATABLE: RosterObservation = { kind: "unstatable", reason: "ELOOP: too many symbolic links" };
const ABSENT: TaskGraphPointerObservation = { kind: "absent" };
const OURS: TaskGraphPointerObservation = { kind: "names", path: WANTED };
const THEIRS: TaskGraphPointerObservation = { kind: "names", path: OTHER };
const POINTER_ERROR = "TaskGraph pointer must be one exact canonical absolute path";
const MALFORMED: TaskGraphPointerObservation = { kind: "malformed", error: POINTER_ERROR };
const UNREADABLE: TaskGraphPointerObservation = { kind: "unreadable", reason: "EACCES: permission denied" };

const place = (roster: RosterObservation, pointer: TaskGraphPointerObservation): RosterTaskGraphScope =>
  rosterTaskGraphScope(SESSION, ROSTER, roster, pointer, WANTED);

describe("rosterTaskGraphScope", () => {
  it.each<[string, RosterObservation, TaskGraphPointerObservation, RosterTaskGraphScope]>([
    ["a readable roster bound to this graph", OCCUPIED, OURS, { kind: "this-task-graph" }],
    ["a readable roster bound to another graph", OCCUPIED, THEIRS, { kind: "not-this-task-graph" }],
    ["a readable roster bound to no graph", OCCUPIED, ABSENT, { kind: "not-this-task-graph" }],
    ["an unstatable roster bound to another graph", UNSTATABLE, THEIRS, { kind: "not-this-task-graph" }],
    ["an unstatable roster bound to this graph", UNSTATABLE, OURS,
      { kind: "unavailable", reason: `cannot stat roster ${ROSTER} (ELOOP: too many symbolic links)` }],
    ["an unstatable roster with no pointer, which cannot be proven foreign", UNSTATABLE, ABSENT,
      { kind: "unavailable", reason: `cannot stat roster ${ROSTER} (ELOOP: too many symbolic links), and no task-graph pointer places it on another graph` }],
  ])("places %s", (_case, roster, pointer, expected) => {
    expect(place(roster, pointer)).toEqual(expected);
  });

  it.each<[string, RosterObservation]>([["readable", OCCUPIED], ["unstatable", UNSTATABLE]])(
    "lets a malformed or unreadable pointer win over a %s roster",
    (_case, roster) => {
      expect(place(roster, MALFORMED)).toEqual({
        kind: "unavailable",
        reason: `malformed task-graph pointer for ${SESSION}: ${POINTER_ERROR}`,
      });
      expect(place(roster, UNREADABLE)).toEqual({
        kind: "unavailable",
        reason: `cannot read the task-graph pointer for ${SESSION} (EACCES: permission denied)`,
      });
    },
  );

  const roster = fc.oneof(
    fc.constant(OCCUPIED),
    fc.string().map((reason): RosterObservation => ({ kind: "unstatable", reason })),
  );
  const pointer = fc.oneof(
    fc.constant(ABSENT),
    fc.constantFrom(WANTED, OTHER, "/elsewhere/graph.json").map((path): TaskGraphPointerObservation => ({ kind: "names", path })),
    fc.string().map((error): TaskGraphPointerObservation => ({ kind: "malformed", error })),
    fc.string().map((reason): TaskGraphPointerObservation => ({ kind: "unreadable", reason })),
  );

  it("never sets aside a roster it cannot read unless its pointer names another graph", () => {
    fc.assert(fc.property(roster, pointer, (observed, bound) => {
      const namesAnother = bound.kind === "names" && bound.path !== WANTED;
      return observed.kind !== "unstatable" || namesAnother || place(observed, bound).kind === "unavailable";
    }));
  });

  it("calls a roster this graph's only when it is readable and its pointer names this graph", () => {
    fc.assert(fc.property(roster, pointer, (observed, bound) =>
      place(observed, bound).kind !== "this-task-graph" ||
        (observed.kind === "occupied" && bound.kind === "names" && bound.path === WANTED)));
  });
});
