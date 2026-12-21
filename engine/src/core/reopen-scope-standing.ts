/**
 * How the scope a Task Reopening gave a Task stands now (ADR-0093, ADR-0149,
 * ADR-0151, ADR-0158), decided from recorded facts only.
 *
 * A reopening's **scope grants** to one Task are, in order: the reopening's
 * own recorded needs when it was scoped (`tests`, `comments`, `refactor`),
 * then each re-scope of it for that Task (`reopening_rescope_history`). A
 * full reopening re-scoped once has one grant; a comments reopening has one
 * before any re-scope.
 *
 * A granted scope lasts through a retry and an infrastructure block. It ends
 * in two ways only: the lineage settles `implemented` (the Task is then no
 * longer pending, and only a new reopening makes it pending again), or it
 * escalates (`escalation-required`, which drops the scope and gives the Task
 * the default Proof, so `remediate` dispatches a full re-implementation). A
 * reopening needs an implemented Task, so every receipt after the Task's last
 * `implemented` receipt belongs to the latest reopening's lineage: a pending
 * Task that carries no scope although its latest reopening granted `g`
 * scopes must have escalated at least `g` times since it was last
 * implemented. Anything less is a scope that ended some way this module
 * cannot account for.
 *
 * Pure.
 */

import { reopeningNeedsOf, type RecordedReopenNeeds, type ReopenScope } from "./reopen-scope";
import { sweptDistillTaskIdsOf } from "./task-reopening";
import type { PendingReopeningRescopeAudit, TaskReopeningAudit } from "../types";

/** The settlement receipts this module reads: only what each one did. */
type SettledTransition = Readonly<{ transition: string }>;

/** What `reopenScopeStanding` reads of the TaskGraph. */
export type ReopenScopeGraph = Readonly<{
  task_reopening_history?: readonly TaskReopeningAudit[];
  reopening_rescope_history?: readonly PendingReopeningRescopeAudit[];
}>;

/** What `reopenScopeStanding` reads of the Task. */
export type ReopenScopeTask = Readonly<{
  id: string;
  wave: number;
  reopen_scope?: ReopenScope;
  implementation_attempt_history?: readonly SettledTransition[];
}>;

/**
 * The scope standing of a Task under the latest reopening of its Wave that
 * named it (not as a swept Distill Task):
 * - `not-reopened`: no such reopening;
 * - `full`: the reopening granted no scope, so the Task is a full
 *   re-implementation as reopened;
 * - `in-force`: the Task carries a scope;
 * - `ended-by-escalation`: every granted scope ended, each by an escalation
 *   of the lineage since the Task was last implemented; `needs` is the last
 *   one granted;
 * - `unaccounted`: the Task carries no scope, yet its history since it was
 *   last implemented holds fewer escalations than the scopes it was granted.
 */
export type ReopenScopeStanding =
  | Readonly<{ kind: "not-reopened" }>
  | Readonly<{ kind: "full"; reopening: number }>
  | Readonly<{ kind: "in-force"; reopening: number; scope: ReopenScope }>
  | Readonly<{ kind: "ended-by-escalation"; reopening: number; needs: RecordedReopenNeeds }>
  | Readonly<{ kind: "unaccounted"; reopening: number; needs: RecordedReopenNeeds; grants: number; escalations: number }>;

/** The position in `history` of the latest reopening of `wave` that named `taskId` on its own ground, or null. */
function latestReopeningOf(history: readonly TaskReopeningAudit[], wave: number, taskId: string): number | null {
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const audit = history[index];
    if (audit !== undefined && audit.wave === wave && audit.reopenedTaskIds.some((id) => id === taskId)) {
      return sweptDistillTaskIdsOf(audit).some((id) => id === taskId) ? null : index;
    }
  }
  return null;
}

/** The scopes reopening `reopening` (whose audit is `audit`) granted `taskId`, in order. */
export function scopeGrantsOf(
  audit: Pick<TaskReopeningAudit, "needs">,
  reopening: number,
  taskId: string,
  rescopes: readonly PendingReopeningRescopeAudit[],
): readonly RecordedReopenNeeds[] {
  const recorded = reopeningNeedsOf(audit);
  return [
    ...(recorded === "implementation" ? [] : [recorded]),
    ...rescopes.filter((rescope) => rescope.reopening === reopening && rescope.taskId === taskId).map(({ needs }) => needs),
  ];
}

/** The `escalation-required` receipts after the last `implemented` one (or in the whole history, when none is). */
function escalationsSinceImplemented(history: readonly SettledTransition[]): number {
  const lastImplemented = history.map(({ transition }) => transition).lastIndexOf("implemented");
  return history.slice(lastImplemented + 1).filter(({ transition }) => transition === "escalation-required").length;
}

/**
 * Whether the scope grants every reopening of `taskId` recorded can each have
 * followed the end of the one before it: a grant after the first of its
 * reopening needs an escalation that ended the scope it replaced, so the
 * re-grants of all reopenings together never outnumber the Task's
 * escalations. The State File's bound on `reopening_rescope_history`.
 */
export function regrantsWithinEscalations(
  taskId: string,
  reopenings: readonly TaskReopeningAudit[],
  rescopes: readonly PendingReopeningRescopeAudit[],
  history: readonly SettledTransition[],
): boolean {
  const regrants = reopenings.reduce((sum, audit, reopening) =>
    sum + Math.max(0, scopeGrantsOf(audit, reopening, taskId, rescopes).length - 1), 0);
  // Every escalation the Task holds counts: each is the one way a granted scope ends with the Task pending.
  return regrants <= history.filter(({ transition }) => transition === "escalation-required").length;
}

/** How the scope the latest reopening of its Wave gave `task` stands now (see `ReopenScopeStanding`). */
export function reopenScopeStanding(graph: ReopenScopeGraph, task: ReopenScopeTask): ReopenScopeStanding {
  // A scope cites the reopening that backs it, and the State File proves the citation.
  if (task.reopen_scope !== undefined) return { kind: "in-force", reopening: task.reopen_scope.reopening, scope: task.reopen_scope };
  const history = graph.task_reopening_history ?? [];
  const reopening = latestReopeningOf(history, task.wave, task.id);
  const audit = reopening === null ? undefined : history[reopening];
  if (reopening === null || audit === undefined) return { kind: "not-reopened" };
  const grants = scopeGrantsOf(audit, reopening, task.id, graph.reopening_rescope_history ?? []);
  const needs = grants.at(-1);
  if (needs === undefined) return { kind: "full", reopening };
  const escalations = escalationsSinceImplemented(task.implementation_attempt_history ?? []);
  return escalations >= grants.length
    ? { kind: "ended-by-escalation", reopening, needs }
    : { kind: "unaccounted", reopening, needs, grants: grants.length, escalations };
}

/**
 * What an operator is told about a Task whose reopening's scope ended by
 * escalation: the attempt `remediate` dispatches is a full re-implementation
 * owing the I6 order, and how to put the scope back. `rescope-reopening`
 * narrows to comments only or a refactor; a tests-only scope is not one it
 * restores (ADR-0093). Null for any other standing.
 */
export function endedScopeNote(standing: ReopenScopeStanding, task: Pick<ReopenScopeTask, "id" | "wave">): string | null {
  if (standing.kind !== "ended-by-escalation") return null;
  const { reopening, needs } = standing;
  const ended = `${task.id}'s reopening ${reopening} scoped it to --needs ${needs}, and its escalation ended that scope, ` +
    "so the attempt remediate dispatches is a full re-implementation that owes the I6 red-then-green order";
  if (needs === "tests") {
    return `${ended}. rescope-reopening does not restore a tests-only scope: let the full re-implementation settle, then reopen it ` +
      "with --needs tests (ADR-0093)";
  }
  const { fix, runsRoot, why } = needs === "comments"
    ? { fix: "a comment fix", runsRoot: " --runs-root <wave-gate-runs-dir>", why: "comments only" }
    : { fix: "a refactor", runsRoot: "", why: "a refactor" };
  return `${ended}. If the Finding still needs only ${fix}, restore the scope ` +
    `after remediating and before dispatching: helper orchestration rescope-reopening --wave ${task.wave} --task ${task.id} ` +
    `--needs ${needs}${runsRoot} --reason '<why the Finding needs ${why}>'`;
}
