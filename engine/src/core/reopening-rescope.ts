/**
 * Re-scoping a pending full reopening to comments only (ADR-0149): the
 * recovery for a Task an operator reopened with the default `--needs
 * implementation` to fix a Finding that touched only a comment. Such a Task
 * owes the I6 red-then-green order, which a comment fix cannot show (no run
 * is red before a comment edit), so every attempt fails
 * `red-then-green-unproven` and its retry would fail the same way.
 *
 * The re-scope puts the Task under the comments-only scope the reopening
 * would have given it with `--needs comments`, citing that reopening, and
 * gives it the pending Proof the scope derives. Everything else stays: its
 * attempt history, its failure and the retry it is owed are what happened;
 * the next attempt is judged under the comments-only Proof. The reopening
 * audit stays too, and `reopening_rescope_history` records the re-scope, so
 * the State File can prove the scope against both.
 *
 * It refuses unless the Wave can be reopened (no live gate, no reservation),
 * the Task is pending in the active Wave on a reopening for re-implementation
 * that is the Wave's latest naming it, its lineage still derives a dispatch,
 * and the Task can take a comments-only scope at all
 * (`commentsOnlyTargetScope`), which includes no implementation file already
 * changed beyond comments since the Review Basis. Idempotent: a re-scope
 * already recorded with the same reason, whose scope the Task still carries,
 * writes nothing.
 *
 * Pure: the shell supplies the locked graph, the observation of the Task's
 * Review Basis and worktree, and proves quiescence.
 */

import { isFlagToken } from "./cli-flag-token";
import {
  commentsOnlyTargetScope,
  type CommentScopeObservation,
  type CommentsOnlyRefusalKind,
} from "./comments-only-reopening";
import type { DomainResult } from "./orchestration-contract";
import { derivePendingTaskProof, redThenGreenScope, taskRedThenGreenEra } from "./proof-obligations";
import { commentsOnlyProofScope, isCommentsOnlyScope, reopeningNeedsOf, type CommentsOnlyScope } from "./reopen-scope";
import { parseTaskId, type TaskId } from "./task-id";
import { deriveTaskImplementationDispatch } from "./task-implementation-dispatch";
import { MAX_TASK_REOPENING_REASON_LENGTH, sweptDistillTaskIdsOf } from "./task-reopening";
import { reopenableWave, waveReopeningRefusalMessage, type WaveReopeningRefusal } from "./task-revalidation";
import { taskVerificationPolicy } from "./verification-policy";
import type { PendingReopeningRescopeAudit, Task, TaskGraph } from "../types";

export type ReopeningRescopeRequest = Readonly<{
  wave: number;
  taskId: TaskId;
  reason: string;
  /** The one scope a pending reopening is narrowed to. */
  needs: "comments";
  /** The Wave Gate runs root the Task's Review Basis is read from. */
  runsRoot: string;
}>;

export type ReopeningRescopeRefusalKind =
  | WaveReopeningRefusal["kind"]
  | "wrong-wave"
  | "wave-completed"
  | "unknown-task"
  | "foreign-task"
  /** The Task is not pending: an implemented one is reopened with `reopen-task --needs comments` instead. */
  | "not-pending"
  /** The Task is armed for attestation, which changes no byte. */
  | "attesting"
  /** The Task already carries a reopen scope (tests-only, or a comments-only one recorded with another reason). */
  | "already-scoped"
  /** No reopening of this Wave names the Task, or the latest one named it only as a swept Distill Task. */
  | "not-reopened"
  /** The latest reopening naming the Task already recorded a scope. */
  | "reopening-scoped"
  /** The Task's lineage escalated or cannot derive a dispatch. */
  | "lineage-not-dispatchable"
  | CommentsOnlyRefusalKind;

export type ReopeningRescopeRefusal = Readonly<{ kind: ReopeningRescopeRefusalKind; message: string }>;

export type ReopeningRescope =
  /** The Task now carries the comments-only scope and its pending Proof: persist `graph`, which appends `audit`. */
  | Readonly<{ kind: "rescoped"; graph: TaskGraph; audit: PendingReopeningRescopeAudit; scope: CommentsOnlyScope }>
  /** This exact re-scope already committed and the Task still carries its scope: nothing to write. */
  | Readonly<{ kind: "already-rescoped"; audit: PendingReopeningRescopeAudit }>;

export const REOPENING_RESCOPE_USAGE =
  'Usage: helper orchestration rescope-reopening --wave <N> --task <task-id> --needs comments --runs-root <dir> --reason "<why the Finding needs comments only>"';

const freeze = <const T extends object>(value: T): Readonly<T> => Object.freeze(value);
const refuse = (kind: ReopeningRescopeRefusalKind, message: string): DomainResult<never, ReopeningRescopeRefusal> =>
  freeze({ ok: false as const, error: freeze({ kind, message }) });
const WAVE_NUMBER = /^[1-9][0-9]*$/;
const RESCOPE_FLAGS = ["--wave", "--task", "--reason", "--needs", "--runs-root"] as const;
type RescopeFlag = (typeof RESCOPE_FLAGS)[number];
const isRescopeFlag = (flag: string | undefined): flag is RescopeFlag => RESCOPE_FLAGS.some((known) => known === flag);

/**
 * Exactly one each of `--wave <N>`, `--task <id>`, `--needs comments` (the one
 * scope a pending reopening narrows to), `--runs-root <dir>` and a non-blank
 * `--reason` of at most `MAX_TASK_REOPENING_REASON_LENGTH` characters, in any
 * order. A value that is itself a flag is refused.
 */
export function parseReopeningRescopeArgs(args: readonly string[]): DomainResult<ReopeningRescopeRequest, string> {
  const fail = (problem: string) => freeze({ ok: false as const, error: `${problem}. ${REOPENING_RESCOPE_USAGE}` });
  const values = new Map<RescopeFlag, string>();
  for (let index = 0; index < args.length; index += 2) {
    const flag = args[index];
    const value = args[index + 1];
    if (!isRescopeFlag(flag)) return fail(`unknown argument '${flag}'`);
    if (value === undefined || isFlagToken(value)) return fail(`${flag} needs a value`);
    if (values.has(flag)) return fail(`${flag} is given twice`);
    values.set(flag, value);
  }
  const wave = values.get("--wave");
  if (wave === undefined || !WAVE_NUMBER.test(wave) || !Number.isSafeInteger(Number(wave))) {
    return fail("--wave must name the active Wave as a positive integer");
  }
  const rawTask = values.get("--task");
  if (rawTask === undefined) return fail("--task must name the pending reopened Task");
  const taskId = parseTaskId(rawTask, "--task");
  if (!taskId.ok) return fail(taskId.error.errors.join("; "));
  const needs = values.get("--needs");
  if (needs !== "comments") {
    return fail(`--needs must be comments, the one scope a pending reopening is narrowed to${needs === undefined ? "" : `, not '${needs}'`}`);
  }
  const runsRoot = values.get("--runs-root");
  if (runsRoot === undefined) return fail("--runs-root must name the Wave Gate runs root the Review Basis is read from");
  const reason = values.get("--reason")?.trim();
  if (reason === undefined || reason.length === 0) return fail("--reason must say why the Finding needs comments only");
  if (reason.length > MAX_TASK_REOPENING_REASON_LENGTH) return fail(`--reason is longer than ${MAX_TASK_REOPENING_REASON_LENGTH} characters`);
  return freeze({ ok: true as const, value: freeze({ wave: Number(wave), taskId: taskId.value, reason, needs, runsRoot }) });
}

/** The position in `task_reopening_history` of the latest reopening of `wave` that names `taskId`, or null. */
function latestReopeningOf(graph: TaskGraph, wave: number, taskId: string): number | null {
  const history = graph.task_reopening_history ?? [];
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const audit = history[index];
    if (audit !== undefined && audit.wave === wave && audit.reopenedTaskIds.some((id) => id === taskId)) return index;
  }
  return null;
}

/** The recorded re-scope `request` repeats, while the Task still carries the scope it set, or undefined. */
function repeatedRescope(graph: TaskGraph, request: ReopeningRescopeRequest): PendingReopeningRescopeAudit | undefined {
  const task = graph.tasks.find(({ id }) => id === request.taskId);
  const scope = task?.reopen_scope;
  if (task?.status !== "pending" || scope === undefined || !isCommentsOnlyScope(scope)) return undefined;
  return (graph.reopening_rescope_history ?? []).find((audit) =>
    audit.wave === request.wave && audit.taskId === request.taskId && audit.reopening === scope.reopening && audit.reason === request.reason);
}

type PendingTask = Extract<Task, Readonly<{ status: "pending" }>>;

/** The first precondition on the Task the re-scope fails, or the pending Task and the reopening position it narrows. */
function rescopableReopening(
  graph: TaskGraph,
  task: Task,
  wave: number,
): DomainResult<Readonly<{ task: PendingTask; reopening: number }>, ReopeningRescopeRefusal> {
  if (task.wave !== wave) return refuse("foreign-task", `${task.id} belongs to Wave ${task.wave}, not the active Wave ${wave}`);
  if (task.status !== "pending") {
    return refuse("not-pending", `${task.id} is ${task.status}; an implemented Task is reopened for comments with ` +
      "helper orchestration reopen-task --needs comments");
  }
  if (task.implementation_attestation === true) {
    return refuse("attesting", `${task.id} is armed for attestation, which changes no byte; a comment fix is not an attestation`);
  }
  if (task.reopen_scope !== undefined) {
    return refuse("already-scoped", `${task.id} already carries a ${isCommentsOnlyScope(task.reopen_scope) ? "comments-only" : "tests-only"} ` +
      "reopen scope; let its attempt settle (or escalate) first");
  }
  const reopening = latestReopeningOf(graph, wave, task.id);
  const audit = reopening === null ? undefined : (graph.task_reopening_history ?? [])[reopening];
  if (reopening === null || audit === undefined || sweptDistillTaskIdsOf(audit).some((id) => id === task.id)) {
    return refuse("not-reopened", `no reopening of Wave ${wave} named ${task.id}; a Task that was never reopened owes its own ` +
      "implementation, not a comment fix");
  }
  const needs = reopeningNeedsOf(audit);
  if (needs !== "implementation") {
    return refuse("reopening-scoped", `${task.id}'s reopening ${reopening} already named --needs ${needs}`);
  }
  const derivation = deriveTaskImplementationDispatch(task, graph.export_bindings);
  if (derivation.kind !== "dispatch") {
    const why = derivation.kind === "escalated"
      ? `its lineage reached terminal escalation ${derivation.receiptId}; remediate it first (helper orchestration remediate)`
      : `its implementation lineage cannot derive a dispatch (${derivation.kind})`;
    return refuse("lineage-not-dispatchable", `${task.id} cannot be re-dispatched: ${why}`);
  }
  return freeze({ ok: true as const, value: freeze({ task, reopening }) });
}

/** `task` under the comments-only `scope`, its pending Proof derived from it as a comments-only reopening derives it. */
function commentsScopedTask(graph: TaskGraph, task: PendingTask, scope: CommentsOnlyScope): Task {
  const rtgScope = redThenGreenScope(graph.verification_manifest, graph.acceptance_contracts ?? []);
  return freeze({
    ...task,
    reopen_scope: scope,
    proof: derivePendingTaskProof({
      verificationPolicy: taskVerificationPolicy(task),
      declaredArtifacts: task.file_list ?? [],
      commentsOnly: commentsOnlyProofScope(scope),
      redThenGreen: taskRedThenGreenEra(rtgScope, task.id),
    }),
  });
}

/**
 * Re-scope the pending reopening `request` names to comments only, from
 * `observation`, what the shell read of the Task's Review Basis and worktree;
 * or refuse with the first precondition that failed.
 */
export function rescopePendingReopening(
  graph: TaskGraph,
  request: ReopeningRescopeRequest,
  observation: CommentScopeObservation | undefined,
): DomainResult<ReopeningRescope, ReopeningRescopeRefusal> {
  const repeated = repeatedRescope(graph, request);
  if (repeated !== undefined) return freeze({ ok: true as const, value: freeze({ kind: "already-rescoped" as const, audit: repeated }) });
  const open = reopenableWave(graph);
  if (!open.ok) return refuse(open.error.kind, waveReopeningRefusalMessage(open.error, "re-scoping a reopening", "retry"));
  const { wave } = open.value;
  if (wave !== request.wave) return refuse("wrong-wave", `Wave ${request.wave} is not the active Wave ${wave}`);
  if ((graph.wave_gate_history ?? []).some((entry) => entry.wave === wave)) {
    return refuse("wave-completed", `Wave ${wave} has completed; nothing in it awaits a reopened attempt`);
  }
  const named = graph.tasks.find(({ id }) => id === request.taskId);
  if (named === undefined) return refuse("unknown-task", `${request.taskId} is not a Task of this TaskGraph`);
  const rescopable = rescopableReopening(graph, named, wave);
  if (!rescopable.ok) return rescopable;
  const { task, reopening } = rescopable.value;
  const scope = commentsOnlyTargetScope(graph, task, reopening, observation,
    "let its full re-implementation run instead (helper orchestration brief)");
  if (!scope.ok) return scope;
  const rescoped = commentsScopedTask(graph, task, scope.value);
  const audit: PendingReopeningRescopeAudit = freeze({
    schemaVersion: 1,
    kind: "pending-reopening-rescoped",
    wave,
    taskId: request.taskId,
    reopening,
    needs: "comments",
    reason: request.reason,
  });
  return freeze({
    ok: true as const,
    value: freeze({
      kind: "rescoped" as const,
      graph: freeze({
        ...graph,
        tasks: Object.freeze(graph.tasks.map((candidate) => (candidate.id === task.id ? rescoped : candidate))),
        reopening_rescope_history: Object.freeze([...(graph.reopening_rescope_history ?? []), audit]),
      }),
      audit,
      scope: scope.value,
    }),
  });
}
