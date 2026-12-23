/**
 * Re-scoping a pending reopening to comments only (ADR-0149) or to a
 * refactor (ADR-0151): the recovery for a Task an operator reopened with the
 * default `--needs implementation` to fix a Finding that touched only a
 * comment, or that asked for a behaviour-preserving change. Such a Task owes
 * the I6 red-then-green order, which neither fix can show (no run is red
 * before it), so every attempt fails `red-then-green-unproven` and its retry
 * would fail the same way. A scoped reopening (or an earlier re-scope) whose
 * scope ended when the lineage escalated is in the same state once
 * `remediate` retired the escalation: its fresh attempt is a full
 * re-implementation (ADR-0159).
 *
 * The re-scope puts the Task under the scope the reopening would have given
 * it with `--needs comments` or `--needs refactor`, citing that reopening,
 * and gives it the pending Proof the scope derives. Everything else stays: its
 * attempt history, its failure and the retry it is owed are what happened;
 * the next attempt is judged under the scope's Proof. The reopening
 * audit stays too, and `reopening_rescope_history` records the re-scope, so
 * the State File can prove the scope against both.
 *
 * It refuses unless the Wave can be reopened (no live gate, no reservation),
 * the Task is pending in the active Wave under the Wave's latest reopening
 * naming it, that reopening is a full re-implementation as it stands
 * (`reopenScopeStanding`: it granted no scope, or every scope it granted
 * ended by an escalation of its own lineage), its lineage still derives a
 * dispatch (an escalation was remediated), and the Task can
 * take the named scope at all: `commentsOnlyTargetScope`,
 * which includes no implementation file already changed beyond comments
 * since the Review Basis, or `refactorTargetScope`. Idempotent: a re-scope
 * already recorded with the same reason and needs, whose scope the Task
 * still carries, writes nothing.
 *
 * The printed form of the command, for the operator hints that name it, is
 * built here beside its parser (`reopeningRescopeCommand`), so status and
 * `remediate` print what `parseReopeningRescopeArgs` reads back.
 *
 * Pure: the shell supplies the locked graph, the observation of the Task's
 * Review Basis and worktree (for a comments-only re-scope), and proves
 * quiescence.
 */

import { isFlagToken } from "./cli-flag-token";
import {
  commentsOnlyTargetScope,
  type CommentScopeObservation,
  type CommentsOnlyRefusalKind,
} from "./comments-only-reopening";
import type { DomainResult } from "./orchestration-contract";
import { derivePendingTaskProof, redThenGreenScope, taskRedThenGreenEra } from "./proof-obligations";
import { refactorTargetScope, type RefactorRefusalKind } from "./refactor-reopening";
import {
  reopenProofScope,
  reopenScopeKind,
  RESCOPED_REOPEN_NEEDS,
  type CommentsOnlyScope,
  type RefactorScope,
  type RescopedReopenNeeds,
} from "./reopen-scope";
import { reopenScopeStanding, type EndedScopeHint } from "./reopen-scope-standing";
import { quoteShellArgument } from "./shell-quoting";
import { parseTaskId, type TaskId } from "./task-id";
import { deriveTaskImplementationDispatch } from "./task-implementation-dispatch";
import { MAX_TASK_REOPENING_REASON_LENGTH, needsRequest } from "./task-reopening";
import { reopenableWave, waveReopeningRefusalMessage, type WaveReopeningRefusal } from "./task-revalidation";
import { taskVerificationPolicy } from "./verification-policy";
import type { PendingReopeningRescopeAudit, Task, TaskGraph } from "../types";

/**
 * One re-scope: the Wave, the Task and the reason, with the scope it narrows
 * to: comments only, with the Wave Gate runs root its Review Basis is read
 * from, or a refactor, which reads no Run Directory.
 */
export type ReopeningRescopeRequest = Readonly<{
  wave: number;
  taskId: TaskId;
  reason: string;
}> & RescopeNeedsRequest;

/** The scope a re-scope narrows to, with what only that scope reads. */
export type RescopeNeedsRequest =
  | Readonly<{ needs: "comments"; runsRoot: string }>
  | Readonly<{ needs: "refactor"; runsRoot?: never }>;

/** The scope a re-scope puts a Task under. */
export type RescopedScope = CommentsOnlyScope | RefactorScope;

export type ReopeningRescopeRefusalKind =
  | WaveReopeningRefusal["kind"]
  | "wrong-wave"
  | "wave-completed"
  | "unknown-task"
  | "foreign-task"
  /** The Task is not pending: an implemented one is reopened with `reopen-task --needs <scope>` instead. */
  | "not-pending"
  /** The Task is armed for attestation, which changes no byte. */
  | "attesting"
  /** The Task already carries a reopen scope (its reopening's, or a re-scope recorded with another reason or needs): it is in force. */
  | "already-scoped"
  /** No reopening of this Wave names the Task, or the latest one named it only as a swept Distill Task. */
  | "not-reopened"
  /** The latest reopening naming the Task granted it a scope that is no longer in force, and its history records no escalation that ended it. */
  | "reopening-scoped"
  /** The Task's lineage escalated or cannot derive a dispatch. */
  | "lineage-not-dispatchable"
  | CommentsOnlyRefusalKind
  | RefactorRefusalKind;

export type ReopeningRescopeRefusal = Readonly<{ kind: ReopeningRescopeRefusalKind; message: string }>;

export type ReopeningRescope =
  /** The Task now carries the scope and its pending Proof: persist `graph`, which appends `audit`. */
  | Readonly<{ kind: "rescoped"; graph: TaskGraph; audit: PendingReopeningRescopeAudit; scope: RescopedScope }>
  /** This exact re-scope already committed and the Task still carries its scope: nothing to write. */
  | Readonly<{ kind: "already-rescoped"; audit: PendingReopeningRescopeAudit }>;

export const REOPENING_RESCOPE_USAGE =
  'Usage: helper orchestration rescope-reopening --wave <N> --task <task-id> --needs comments|refactor [--runs-root <dir> (with --needs comments)] --reason "<why the Finding needs that scope>"';

const freeze = <const T extends object>(value: T): Readonly<T> => Object.freeze(value);
const refuse = (kind: ReopeningRescopeRefusalKind, message: string): DomainResult<never, ReopeningRescopeRefusal> =>
  freeze({ ok: false as const, error: freeze({ kind, message }) });
const WAVE_NUMBER = /^[1-9][0-9]*$/;
const RESCOPE_FLAGS = ["--wave", "--task", "--reason", "--needs", "--runs-root"] as const;
type RescopeFlag = (typeof RESCOPE_FLAGS)[number];
const isRescopeFlag = (flag: string | undefined): flag is RescopeFlag => RESCOPE_FLAGS.some((known) => known === flag);

/**
 * Exactly one each of `--wave <N>`, `--task <id>`, `--needs comments|refactor`
 * (the scopes a pending reopening narrows to) and a non-blank `--reason` of at
 * most `MAX_TASK_REOPENING_REASON_LENGTH` characters, and, exactly when the
 * needs are `comments`, one `--runs-root <dir>`, in any order. A value that is
 * itself a flag is refused.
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
  const rawNeeds = values.get("--needs");
  const needs = RESCOPED_REOPEN_NEEDS.find((known) => known === rawNeeds);
  if (needs === undefined) {
    return fail(`--needs must be comments or refactor, the scopes a pending reopening is narrowed to${rawNeeds === undefined ? "" : `, not '${rawNeeds}'`}`);
  }
  const scoped = rescopeNeedsRequest(needs, values.get("--runs-root"));
  if (!scoped.ok) return fail(scoped.error);
  const reason = values.get("--reason")?.trim();
  if (reason === undefined || reason.length === 0) return fail(`--reason must say why the Finding needs ${needs === "comments" ? "comments only" : "a refactor"}`);
  if (reason.length > MAX_TASK_REOPENING_REASON_LENGTH) return fail(`--reason is longer than ${MAX_TASK_REOPENING_REASON_LENGTH} characters`);
  return freeze({ ok: true as const, value: freeze({ wave: Number(wave), taskId: taskId.value, reason, ...scoped.value }) });
}

/** `--needs` with its `--runs-root`, by Task Reopening's one rule (`needsRequest`), narrowed to the re-scopable needs. */
function rescopeNeedsRequest(
  needs: RescopedReopenNeeds,
  runsRoot: string | undefined,
): DomainResult<RescopeNeedsRequest, string> {
  const scoped = needsRequest(needs, runsRoot);
  if (!scoped.ok) return scoped;
  const request = scoped.value;
  if (request.needs === "comments") return freeze({ ok: true as const, value: freeze({ needs: "comments" as const, runsRoot: request.runsRoot }) });
  return freeze({ ok: true as const, value: freeze({ needs: "refactor" as const }) });
}

/** What a printed re-scope names: a request, or one whose task id and operands are the operator's to fill in. */
type PrintedRescope = Readonly<{ wave: number; taskId: string; reason: string }> & RescopeNeedsRequest;

/** The argument words of `rescope`, in the order the usage line lists them; `parseReopeningRescopeArgs` reads them back. */
export function reopeningRescopeArgs(rescope: PrintedRescope): readonly string[] {
  return [
    "--wave", String(rescope.wave),
    "--task", rescope.taskId,
    "--needs", rescope.needs,
    ...(rescope.needs === "comments" ? ["--runs-root", rescope.runsRoot] : []),
    "--reason", rescope.reason,
  ];
}

/** The printed `rescope-reopening` command for `rescope`, each value shell-quoted, so pasting it passes them unchanged. */
export function reopeningRescopeCommand(rescope: PrintedRescope): string {
  // The words alternate flag, value.
  const words = reopeningRescopeArgs(rescope).map((word, index) => index % 2 === 0 ? word : quoteShellArgument(word));
  return `helper orchestration rescope-reopening ${words.join(" ")}`;
}

/** The re-scope that restores `needs` for `taskId` in `wave`, with the operands the operator writes left as placeholders. */
const restoringRescope = (taskId: string, wave: number, needs: RescopedReopenNeeds): PrintedRescope =>
  needs === "comments"
    ? { wave, taskId, needs, runsRoot: "<wave-gate-runs-dir>", reason: "<why the Finding needs comments only>" }
    : { wave, taskId, needs, reason: "<why the Finding needs a refactor>" };

/**
 * What an operator is told, at status and at `remediate`, about an escalated
 * Task whose reopening granted a scope it no longer carries (ADR-0159): the
 * attempt `remediate` dispatches is a full re-implementation owing the I6
 * order, and how to put the scope back, or why it cannot be put back.
 */
export function endedScopeNote(hint: EndedScopeHint): string {
  const fullAttempt = "the attempt remediate dispatches is a full re-implementation that owes the I6 red-then-green order";
  switch (hint.kind) {
    case "restorable": {
      const fix = hint.needs === "comments" ? "a comment fix" : "a refactor";
      return `${hint.taskId}'s reopening ${hint.reopening} scoped it to --needs ${hint.needs}, and its escalation ended that scope, ` +
        `so ${fullAttempt}. If the Finding still needs only ${fix}, restore the scope after remediating and before dispatching: ` +
        reopeningRescopeCommand(restoringRescope(hint.taskId, hint.wave, hint.needs));
    }
    case "tests-only":
      return `${hint.taskId}'s reopening ${hint.reopening} scoped it to --needs tests, and its escalation ended that scope, ` +
        `so ${fullAttempt}. rescope-reopening does not restore a tests-only scope: let the full re-implementation settle, then ` +
        "reopen it with --needs tests (ADR-0093)";
    case "unaccounted":
      return `${hint.taskId}'s reopening ${hint.reopening} scoped it to --needs ${hint.needs} ${hint.grants} time(s), and it carries ` +
        `no scope now, yet the lineage after that reopening records ${hint.escalations} escalation(s): how that scope ended ` +
        `cannot be told, so rescope-reopening refuses it (reopening-scoped), and ${fullAttempt}. Let it settle, then reopen it with --needs ${hint.needs} ` +
        "instead (helper orchestration reopen-task)";
    default: {
      const unreachable: never = hint;
      return unreachable;
    }
  }
}

/**
 * The recorded re-scope `request` repeats, while the Task still carries the
 * scope it set, or undefined. A reopening can be re-scoped once per
 * escalation that ended its scope (ADR-0159), so the scope in force is the
 * latest re-scope of that reopening for the Task: an earlier one with the
 * same reason and needs set a scope that has since ended.
 */
function repeatedRescope(graph: TaskGraph, request: ReopeningRescopeRequest): PendingReopeningRescopeAudit | undefined {
  const task = graph.tasks.find(({ id }) => id === request.taskId);
  const scope = task?.reopen_scope;
  if (task?.status !== "pending" || scope === undefined || scope.needs !== request.needs) return undefined;
  const setter = (graph.reopening_rescope_history ?? []).findLast((audit) =>
    audit.wave === request.wave && audit.taskId === request.taskId && audit.reopening === scope.reopening);
  return setter?.needs === request.needs && setter.reason === request.reason ? setter : undefined;
}

type PendingTask = Extract<Task, Readonly<{ status: "pending" }>>;

/** The first precondition on the Task the re-scope fails, or the pending Task and the reopening position it narrows. */
function rescopableReopening(
  graph: TaskGraph,
  task: Task,
  wave: number,
  needs: RescopedReopenNeeds,
): DomainResult<Readonly<{ task: PendingTask; reopening: number }>, ReopeningRescopeRefusal> {
  const fix = needs === "comments" ? "a comment fix" : "a refactor";
  if (task.wave !== wave) return refuse("foreign-task", `${task.id} belongs to Wave ${task.wave}, not the active Wave ${wave}`);
  if (task.status !== "pending") {
    return refuse("not-pending", `${task.id} is ${task.status}; an implemented Task is reopened for ${needs} with ` +
      `helper orchestration reopen-task --needs ${needs}`);
  }
  if (task.implementation_attestation === true) {
    return refuse("attesting", `${task.id} is armed for attestation, which changes no byte; ${fix} is not an attestation`);
  }
  const standing = reopenScopeStanding(graph, task);
  if (standing.kind === "in-force") {
    return refuse("already-scoped", `${task.id} already carries a ${reopenScopeKind(standing.scope)} ` +
      "reopen scope; let its attempt settle (or escalate) first");
  }
  if (standing.kind === "not-reopened") {
    return refuse("not-reopened", `no reopening of Wave ${wave} named ${task.id}; a Task that was never reopened owes its own ` +
      `implementation, not ${fix}`);
  }
  if (standing.kind === "unaccounted") {
    return refuse("reopening-scoped", `${task.id}'s reopening ${standing.reopening} scoped it to --needs ${standing.needs} ` +
      `${standing.grants} time(s), and it carries no scope now, yet the lineage after that reopening records ` +
      `${standing.escalations} escalation(s), so how that scope ended cannot be told; reopen the Task instead of re-scoping it`);
  }
  const { reopening } = standing;
  const derivation = deriveTaskImplementationDispatch(task, graph.export_bindings);
  if (derivation.kind !== "dispatch") {
    const why = derivation.kind === "escalated"
      ? `its lineage reached terminal escalation ${derivation.receiptId}; remediate it first (helper orchestration remediate)`
      : `its implementation lineage cannot derive a dispatch (${derivation.kind})`;
    return refuse("lineage-not-dispatchable", `${task.id} cannot be re-dispatched: ${why}`);
  }
  return freeze({ ok: true as const, value: freeze({ task, reopening }) });
}

/** `task` under `scope`, its pending Proof derived from it as a reopening with those needs derives it. */
function scopedTask(graph: TaskGraph, task: PendingTask, scope: RescopedScope): Task {
  const rtgScope = redThenGreenScope(graph.verification_manifest, graph.acceptance_contracts ?? []);
  return freeze({
    ...task,
    reopen_scope: scope,
    proof: derivePendingTaskProof({
      verificationPolicy: taskVerificationPolicy(task),
      declaredArtifacts: task.file_list ?? [],
      ...reopenProofScope(scope),
      redThenGreen: taskRedThenGreenEra(rtgScope, task.id),
    }),
  });
}

/** The scope `request` narrows `task`'s reopening to, or why the Task cannot take it. */
function rescopedScope(
  graph: TaskGraph,
  task: PendingTask,
  reopening: number,
  request: ReopeningRescopeRequest,
  observation: CommentScopeObservation | undefined,
): DomainResult<RescopedScope, ReopeningRescopeRefusal> {
  const fallback = "let its full re-implementation run instead (helper orchestration brief)";
  return request.needs === "comments"
    ? commentsOnlyTargetScope(graph, task, reopening, observation, fallback)
    : refactorTargetScope(graph, task, reopening, fallback);
}

/**
 * Re-scope the pending reopening `request` names to comments only (from
 * `observation`, what the shell read of the Task's Review Basis and
 * worktree) or to a refactor (which observes nothing); or refuse with the
 * first precondition that failed.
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
  const rescopable = rescopableReopening(graph, named, wave, request.needs);
  if (!rescopable.ok) return rescopable;
  const { task, reopening } = rescopable.value;
  const scope = rescopedScope(graph, task, reopening, request, observation);
  if (!scope.ok) return scope;
  const rescoped = scopedTask(graph, task, scope.value);
  const audit: PendingReopeningRescopeAudit = freeze({
    schemaVersion: 1,
    kind: "pending-reopening-rescoped",
    wave,
    taskId: request.taskId,
    reopening,
    needs: request.needs,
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
