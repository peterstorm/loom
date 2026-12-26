/**
 * How the scope a Task Reopening gave a Task stands now (ADR-0093, ADR-0149,
 * ADR-0151, ADR-0159), decided from recorded facts only.
 *
 * A reopening's **scope grants** to one Task are, in order: the reopening's
 * own recorded needs when it was scoped (`tests`, `comments`, `refactor`),
 * then each narrowing of it for that Task (`reopening_rescope_history`). A
 * full reopening narrowed once has one grant; a comments reopening has one
 * before any re-scope. A **widening** (a re-scope to `implementation`,
 * ADR-0189) grants nothing: it ends the grant before it.
 *
 * A granted scope lasts through a retry and an infrastructure block. It ends
 * in three ways only: the lineage settles `implemented` (the Task is then no
 * longer pending, and only a new reopening makes it pending again), it
 * escalates (`escalation-required`, which drops the scope and gives the Task
 * the default Proof, so `remediate` dispatches a full re-implementation), or
 * the operator widens it. So a grant directly after another of its reopening
 * replaces a scope an escalation ended, and that escalation belongs to the
 * reopening's own lineage.
 *
 * **Lineages.** A Task's settlement receipts split at each `implemented`
 * receipt: lineage 0 runs to the first one, lineage k is everything after
 * the k-th. A reopening needs an implemented Task, so each reopening of the
 * Task owns a later lineage than the one before it, and the latest
 * reopening of a pending Task owns the open lineage (after the last
 * `implemented` receipt). `unpairedScopeGrant` is the one rule both readers
 * apply: it places the Task's reopenings on lineages in order and pairs each
 * grant that must have ended with an escalation of its reopening's own
 * lineage. The State File asks it about every re-grant; the standing also
 * asks it about every grant of the latest reopening, which has ended when
 * the Task carries no scope.
 *
 * Pure.
 */

import type { ImplementationAttemptSettlementReceipt } from "./implementation-completion";
import { reopeningNeedsOf, type RecordedReopenNeeds, type ReopenNeeds, type ReopenScope, type RescopedReopenNeeds } from "./reopen-scope";
import { sweptDistillTaskIdsOf } from "./task-reopening";
import type { PendingReopeningRescopeAudit, TaskReopeningAudit } from "../types";

/** What this module reads of a settlement receipt: its transition, from the receipt union itself. */
type SettledTransition = Pick<ImplementationAttemptSettlementReceipt, "transition">;

/** What `reopenScopeStanding` and `unpairedScopeGrant` read of the TaskGraph. */
export type ReopenScopeGraph = Readonly<{
  task_reopening_history?: readonly TaskReopeningAudit[];
  reopening_rescope_history?: readonly PendingReopeningRescopeAudit[];
}>;

/** What `unpairedScopeGrant` reads of the Task. */
export type ScopeGrantTask = Readonly<{
  id: string;
  implementation_attempt_history?: readonly SettledTransition[];
}>;

/** What `reopenScopeStanding` reads of the Task. */
export type ReopenScopeTask = ScopeGrantTask & Readonly<{
  wave: number;
  reopen_scope?: ReopenScope;
}>;

/**
 * A reopening of the Task whose grants that must have ended outnumber the
 * escalations of every lineage it can own: `grants` it gave that no widening
 * ended, the last of them `needs`, against the most `escalations` one of
 * those lineages holds.
 */
export type UnpairedScopeGrant = Readonly<{ reopening: number; needs: RecordedReopenNeeds; grants: number; escalations: number }>;

/**
 * The scope standing of a Task under the latest reopening of its Wave that
 * named it (not as a swept Distill Task):
 * - `not-reopened`: no such reopening;
 * - `full`: the reopening granted no scope, or the operator widened the last
 *   one it granted, so the Task is a full re-implementation;
 * - `in-force`: the Task carries a scope;
 * - `ended-by-escalation`: every granted scope ended, each that no widening
 *   ended paired with an escalation of the reopening's own lineage; `needs` is
 *   the last granted;
 * - `unaccounted`: the Task carries no scope, yet its reopening's lineage
 *   holds fewer escalations than the scopes it was granted.
 */
export type ReopenScopeStanding =
  | Readonly<{ kind: "not-reopened" }>
  | Readonly<{ kind: "full"; reopening: number }>
  | Readonly<{ kind: "in-force"; reopening: number; scope: ReopenScope }>
  | Readonly<{ kind: "ended-by-escalation"; reopening: number; needs: RecordedReopenNeeds }>
  | Readonly<{ kind: "unaccounted" } & UnpairedScopeGrant>;

/** The latest reopening of `wave` that named `taskId` on its own ground, with its `history` position, or null. */
function latestReopeningOf(
  history: readonly TaskReopeningAudit[],
  wave: number,
  taskId: string,
): Readonly<{ index: number; audit: TaskReopeningAudit }> | null {
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const audit = history[index];
    if (audit !== undefined && audit.wave === wave && audit.reopenedTaskIds.some((id) => id === taskId)) {
      return sweptDistillTaskIdsOf(audit).some((id) => id === taskId) ? null : { index, audit };
    }
  }
  return null;
}

/** What reopening `reopening` (whose audit is `audit`) did to `taskId`'s scope, in order: each scope it granted, and `implementation` for each widening. */
function scopeStepsOf(
  audit: Pick<TaskReopeningAudit, "needs">,
  reopening: number,
  taskId: string,
  rescopes: readonly PendingReopeningRescopeAudit[],
): readonly ReopenNeeds[] {
  const recorded = reopeningNeedsOf(audit);
  return [
    ...(recorded === "implementation" ? [] : [recorded]),
    ...rescopes.filter((rescope) => rescope.reopening === reopening && rescope.taskId === taskId).map(({ needs }) => needs),
  ];
}

/** Whether a step of `scopeStepsOf` granted a scope: a widening ends one instead. */
const isScopeGrant = (step: ReopenNeeds | undefined): step is RecordedReopenNeeds => step !== undefined && step !== "implementation";

/** What the last step of a reopening left a Task's scope as: never scoped, granted, or widened to a full re-implementation (ADR-0189). */
export type LatestScope = Readonly<{ kind: "none" }> | Readonly<{ kind: "granted"; needs: RecordedReopenNeeds }> | Readonly<{ kind: "widened" }>;

/** The scope reopening `reopening` (whose audit is `audit`) last gave `taskId`, by its own needs or a re-scope; whether an attempt has ended it since is `reopenScopeStanding`'s. */
export function latestScopeOf(
  audit: Pick<TaskReopeningAudit, "needs">,
  reopening: number,
  taskId: string,
  rescopes: readonly PendingReopeningRescopeAudit[],
): LatestScope {
  const step = scopeStepsOf(audit, reopening, taskId, rescopes).at(-1);
  if (step === undefined) return { kind: "none" };
  return isScopeGrant(step) ? { kind: "granted", needs: step } : { kind: "widened" };
}

/** The grants of `steps` no widening ended, in order: each but one still in force ended by an escalation. */
const unwidenedGrants = (steps: readonly ReopenNeeds[]): readonly RecordedReopenNeeds[] =>
  steps.flatMap((step, position) => isScopeGrant(step) && steps[position + 1] !== "implementation" ? [step] : []);

/** The `escalation-required` receipts of each lineage of `history`, split after each `implemented` receipt. */
function lineageEscalations(history: readonly SettledTransition[]): readonly number[] {
  const lineages = [0];
  for (const { transition } of history) {
    if (transition === "implemented") lineages.push(0);
    else if (transition === "escalation-required") lineages[lineages.length - 1] = (lineages.at(-1) ?? 0) + 1;
  }
  return lineages;
}

/** Which grants of a reopening `unpairedScopeGrant` pairs with escalations. */
export type ScopeGrantEnding =
  /** Every grant another grant of its reopening directly replaced: that scope ended (the State File's bound). */
  | "re-grants"
  /** As `re-grants`, and every grant of the latest reopening too, by escalations of the open lineage: the Task carries no scope. */
  | "every-grant";

/**
 * The one pairing rule of the module comment: places `task`'s reopenings on
 * its lineages in order, each on the first lineage after the previous one's
 * whose escalations cover its grants that must have ended (the latest on the
 * open lineage under `every-grant`), and returns the first reopening no such
 * lineage covers, or null when every grant is paired. A reopening whose
 * grants need no escalation never fails to place, so a history recorded
 * before receipts were kept parses as before.
 */
export function unpairedScopeGrant(graph: ReopenScopeGraph, task: ScopeGrantTask, ending: ScopeGrantEnding): UnpairedScopeGrant | null {
  const rescopes = graph.reopening_rescope_history ?? [];
  const reopenings = (graph.task_reopening_history ?? []).flatMap((audit, reopening) =>
    audit.reopenedTaskIds.some((id) => id === task.id) ? [{ reopening, steps: scopeStepsOf(audit, reopening, task.id, rescopes) }] : []);
  const lineages = lineageEscalations(task.implementation_attempt_history ?? []);
  const escalationsOf = (lineage: number): number => lineages[lineage] ?? 0;
  let next = 0;
  for (const [position, { reopening, steps }] of reopenings.entries()) {
    const open = ending === "every-grant" && position === reopenings.length - 1;
    const grants = unwidenedGrants(steps);
    // The last grant may still be in force, unless the Task is known to carry no scope.
    const owed = grants.length - (!open && isScopeGrant(steps.at(-1)) ? 1 : 0);
    const ownable = (open ? [lineages.length - 1] : lineages.map((_, lineage) => lineage)).filter((lineage) => lineage >= next);
    const lineage = ownable.find((candidate) => escalationsOf(candidate) >= owed);
    const needs = grants.at(-1);
    if (lineage === undefined && needs !== undefined && owed > 0) {
      return { reopening, needs, grants: grants.length, escalations: Math.max(0, ...ownable.map(escalationsOf)) };
    }
    // A reopening that owes nothing and finds no recorded lineage takes the next one, still to come.
    next = (lineage ?? next) + 1;
  }
  return null;
}

/** How the scope the latest reopening of its Wave gave `task` stands now (see `ReopenScopeStanding`). */
export function reopenScopeStanding(graph: ReopenScopeGraph, task: ReopenScopeTask): ReopenScopeStanding {
  // A scope cites the reopening that backs it, and the State File proves the citation.
  if (task.reopen_scope !== undefined) return { kind: "in-force", reopening: task.reopen_scope.reopening, scope: task.reopen_scope };
  const latest = latestReopeningOf(graph.task_reopening_history ?? [], task.wave, task.id);
  if (latest === null) return { kind: "not-reopened" };
  const scope = latestScopeOf(latest.audit, latest.index, task.id, graph.reopening_rescope_history ?? []);
  if (scope.kind !== "granted") return { kind: "full", reopening: latest.index };
  const unpaired = unpairedScopeGrant(graph, task, "every-grant");
  return unpaired === null ? { kind: "ended-by-escalation", reopening: latest.index, needs: scope.needs } : { kind: "unaccounted", ...unpaired };
}

/**
 * What an operator is told about an escalated Task whose reopening granted a
 * scope it no longer carries; `endedScopeNote` (`reopening-rescope.ts`)
 * renders it beside the `rescope-reopening` command it names:
 * - `restorable`: the escalation ended a comments or refactor scope, which
 *   `rescope-reopening` restores;
 * - `tests-only`: the escalation ended a tests-only scope, which it does not
 *   restore (ADR-0093);
 * - `unaccounted`: no escalation of the reopening's lineage accounts for the
 *   scope's end, so `rescope-reopening` refuses and the Task is reopened
 *   instead once it is implemented.
 */
export type EndedScopeHint =
  | Readonly<{ kind: "restorable"; taskId: string; wave: number; reopening: number; needs: RescopedReopenNeeds }>
  | Readonly<{ kind: "tests-only"; taskId: string; reopening: number }>
  | Readonly<{ kind: "unaccounted"; taskId: string } & UnpairedScopeGrant>;

/** The hint for `task` under `standing`, or null when its reopening granted no scope or the scope is in force. */
export function endedScopeHint(standing: ReopenScopeStanding, task: Pick<ReopenScopeTask, "id" | "wave">): EndedScopeHint | null {
  switch (standing.kind) {
    case "not-reopened":
    case "full":
    case "in-force":
      return null;
    case "ended-by-escalation":
      return standing.needs === "tests"
        ? { kind: "tests-only", taskId: task.id, reopening: standing.reopening }
        : { kind: "restorable", taskId: task.id, wave: task.wave, reopening: standing.reopening, needs: standing.needs };
    case "unaccounted": {
      const { kind: _standing, ...unpaired } = standing;
      return { kind: "unaccounted", taskId: task.id, ...unpaired };
    }
    default: {
      const unreachable: never = standing;
      return unreachable;
    }
  }
}
