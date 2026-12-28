/**
 * Re-scoping a pending reopening. To comments only (ADR-0149) or to a
 * refactor (ADR-0151), it is the recovery for a Task an operator reopened with the
 * default `--needs implementation` to fix a Finding that touched only a
 * comment, or that asked for a behaviour-preserving change. Such a Task owes
 * the I6 red-then-green order, which neither fix can show (no run is red
 * before it), so every attempt fails `red-then-green-unproven` and its retry
 * would fail the same way. A scoped reopening (or an earlier re-scope) whose
 * scope ended when the lineage escalated is in the same state once
 * `remediate` retired the escalation: its fresh attempt is a full
 * re-implementation (ADR-0159).
 *
 * It also goes the other way (ADR-0189): `--needs implementation` widens a
 * reopening whose scope is still in force, when the scoped work shows that
 * the Finding needs a production change. The scope ends, the Task owes the
 * Proof its policy derives, and its attempt history and owed retry stay, so
 * widening spends no attempt. A test the scoped attempt left failing is the
 * red of the next one, which runs it before its first implementation write.
 *
 * The narrowing puts the Task under the scope the reopening would have given
 * it with `--needs comments` or `--needs refactor`, citing that reopening,
 * and gives it the pending Proof the scope derives. Everything else stays: its
 * attempt history, its failure and the retry it is owed are what happened;
 * the next attempt is judged under the scope's Proof. The reopening
 * audit stays too, and `reopening_rescope_history` records the re-scope, so
 * the State File can prove the scope against both.
 *
 * Every re-scope refuses unless the Wave can be reopened (no live gate, no
 * reservation), and the Task is pending in the active Wave, arms no
 * attestation and has a lineage that still derives a dispatch (an escalation
 * was remediated). A widening also needs a scope in force. A narrowing needs
 * the Wave's latest reopening naming the Task to be a full re-implementation
 * as it stands (`reopenScopeStanding`: it granted no scope, or every scope it
 * granted was widened or ended by an escalation of its own lineage), and a
 * Task that can take the named scope at all: `commentsOnlyTargetScope`, which
 * includes no implementation file already changed beyond comments since the
 * Review Basis, or `refactorTargetScope`. Idempotent: the latest re-scope,
 * asked for again with the same reason and needs while what it did still
 * stands (the Task carries the narrowed scope, or none after a widening),
 * writes nothing.
 *
 * The printed form of the command, for the operator hints that name it, is
 * built here beside its parser (`reopeningRescopeCommand`), so status and
 * `remediate` print what `parseReopeningRescopeArgs` reads back.
 *
 * Pure: the shell supplies the locked graph, the observation of the Task's
 * Review Basis and worktree (for a comments-only re-scope), and proves
 * quiescence.
 */

import { match } from "ts-pattern";
import { isFlagToken } from "./cli-flag-token";
import {
  commentsOnlyTargetScope,
  type CommentScopeObservation,
  type CommentsOnlyRefusalKind,
} from "./comments-only-reopening";
import type { DomainResult } from "./orchestration-contract";
import { derivePendingTaskProof, redThenGreenScope, taskRedThenGreenEra, type ProofObligation } from "./proof-obligations";
import { refactorTargetScope, type RefactorRefusalKind } from "./refactor-reopening";
import {
  reopenProofScope,
  reopenScopeKind,
  RESCOPE_NEEDS,
  type CommentsOnlyScope,
  type RefactorScope,
  type ReopenScopeKind,
  type RescopedReopenNeeds,
  type RescopeNeeds,
} from "./reopen-scope";
import { pendingWithoutScope, type PendingTask } from "./reopen-scope-end";
import { reopenScopeStanding, type EndedScopeHint } from "./reopen-scope-standing";
import { quoteShellArgument } from "./shell-quoting";
import { parseTaskId, type TaskId } from "./task-id";
import { deriveTaskImplementationDispatch } from "./task-implementation-dispatch";
import { MAX_TASK_REOPENING_REASON_LENGTH, needsRequest } from "./task-reopening";
import { reopenableWave, waveReopeningRefusalMessage, type WaveReopeningRefusal } from "./task-revalidation";
import { isolatesAttempts } from "./verification-manifest";
import { taskVerificationPolicy } from "./verification-policy";
import type { PendingReopeningRescopeAudit, Task, TaskGraph } from "../types";

/**
 * One re-scope: the Wave, the Task and the reason, with what it re-scopes to:
 * comments only, with the Wave Gate runs root its Review Basis is read from,
 * or a refactor or a full re-implementation, which read no Run Directory.
 */
export type ReopeningRescopeRequest = Readonly<{
  wave: number;
  taskId: TaskId;
  reason: string;
}> & RescopeNeedsRequest;

/** What a re-scope names: a scope to narrow to, with what only that scope reads, or a full re-implementation to widen to. */
export type RescopeNeedsRequest =
  | Readonly<{ needs: "comments"; runsRoot: string }>
  | Readonly<{ needs: "refactor"; runsRoot?: never }>
  | Readonly<{ needs: "implementation"; runsRoot?: never }>;

/** A request with what the shell observed for it: the Task's Review Basis and worktree for a comments-only re-scope, which alone reads them. */
export type ObservedRescopeRequest =
  | (Extract<ReopeningRescopeRequest, { needs: "comments" }> & Readonly<{ observation: CommentScopeObservation }>)
  | Exclude<ReopeningRescopeRequest, { needs: "comments" }>;

/** `request` with its observation, `observe` asked only for a comments-only re-scope. */
export const observedRescopeRequest = (
  request: ReopeningRescopeRequest,
  observe: (request: Extract<ReopeningRescopeRequest, { needs: "comments" }>) => CommentScopeObservation,
): ObservedRescopeRequest => request.needs === "comments" ? freeze({ ...request, observation: observe(request) }) : request;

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
  /** A widening of a Task that carries no reopen scope: it is a full re-implementation already. */
  | "not-scoped"
  /** A narrowing of a Task that already carries a reopen scope (its reopening's, or a re-scope recorded with another reason or needs): it is in force. */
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

/**
 * What a widened Task's next attempt starts from. A test of a change already
 * made starts green, so it shows no red.
 * - `unattempted`: no attempt of this lineage has settled;
 * - `judged`: its last attempt was judged under the scope and left
 *   `changedFiles` of the scope's implementation files changed;
 * - `unrecorded`: its last attempt was not judged under the scope (it was
 *   blocked, was the agent's own fault, or ran before the scope), so what the
 *   attempts changed is not on record.
 */
export type WideningStart =
  | Readonly<{ kind: "unattempted" }>
  | Readonly<{ kind: "judged"; changedFiles: readonly string[] }>
  | Readonly<{ kind: "unrecorded" }>;

export type Widening = Readonly<{
  kind: "widened";
  graph: TaskGraph;
  audit: PendingReopeningRescopeAudit;
  ended: ReopenScopeKind;
  owed: readonly ProofObligation["kind"][];
  start: WideningStart;
}>;

export type ReopeningRescope =
  /** The Task now carries the scope and its pending Proof: persist `graph`, which appends `audit`. */
  | Readonly<{ kind: "rescoped"; graph: TaskGraph; audit: PendingReopeningRescopeAudit; scope: RescopedScope }>
  /** The Task's `ended` scope is gone and it owes `owed`, the Proof its policy derives: persist `graph`, which appends `audit`. */
  | Widening
  /** This exact re-scope already committed and still stands: nothing to write. */
  | Readonly<{ kind: "already-rescoped"; audit: PendingReopeningRescopeAudit }>;

export const REOPENING_RESCOPE_USAGE =
  'Usage: helper orchestration rescope-reopening --wave <N> --task <task-id> --needs comments|refactor|implementation [--runs-root <dir> (with --needs comments)] --reason "<why the Finding needs that>"';

const freeze = <const T extends object>(value: T): Readonly<T> => Object.freeze(value);
const refuse = (kind: ReopeningRescopeRefusalKind, message: string): DomainResult<never, ReopeningRescopeRefusal> =>
  freeze({ ok: false as const, error: freeze({ kind, message }) });
const WAVE_NUMBER = /^[1-9][0-9]*$/;
const RESCOPE_FLAGS = ["--wave", "--task", "--reason", "--needs", "--runs-root"] as const;
type RescopeFlag = (typeof RESCOPE_FLAGS)[number];
const isRescopeFlag = (flag: string | undefined): flag is RescopeFlag => RESCOPE_FLAGS.some((known) => known === flag);

/**
 * Exactly one each of `--wave <N>`, `--task <id>`,
 * `--needs comments|refactor|implementation` and a non-blank `--reason` of at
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
  const needs = RESCOPE_NEEDS.find((known) => known === rawNeeds);
  if (needs === undefined) {
    return fail("--needs must be comments or refactor, to narrow a pending reopening, or implementation, to widen a scoped one" +
      (rawNeeds === undefined ? "" : `, not '${rawNeeds}'`));
  }
  const scoped = needsRequest(needs, values.get("--runs-root"));
  if (!scoped.ok) return fail(scoped.error);
  const reason = values.get("--reason")?.trim();
  if (reason === undefined || reason.length === 0) return fail(`--reason must say why the Finding needs ${needs === "comments" ? "comments only" : FIX[needs]}`);
  if (reason.length > MAX_TASK_REOPENING_REASON_LENGTH) return fail(`--reason is longer than ${MAX_TASK_REOPENING_REASON_LENGTH} characters`);
  return freeze({ ok: true as const, value: freeze({ wave: Number(wave), taskId: taskId.value, reason, ...scoped.value }) });
}

/** The fix each needs asks for, as a re-scope's messages name it. */
const FIX: Readonly<Record<RescopeNeeds, string>> = freeze({
  comments: "a comment fix",
  refactor: "a refactor",
  implementation: "an implementation change",
});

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
 * What an operator is told when a scoped attempt settles with a retry owed
 * (ADR-0189): the retry is under the same scope, and how to widen it when the
 * work showed that the Finding needs more. Null for a Task with no scope.
 */
export function wideningNote(task: Pick<Task, "id" | "wave" | "reopen_scope">): string | null {
  if (task.reopen_scope === undefined) return null;
  const widening = reopeningRescopeCommand({
    wave: task.wave, taskId: task.id, needs: "implementation", reason: "<what the implementation must change>",
  });
  return `${task.id}'s retry is under the same ${reopenScopeKind(task.reopen_scope)} reopening. If the attempt showed that the Finding needs ` +
    `an implementation change the scope forbids, widen it before dispatching, which spends no attempt: ${widening}`;
}

const CONTINUED_RED = " It runs a failing test before its first implementation write: the one an earlier attempt left failing, or a new one.";

/** Where a widened Task's next attempt gets its red from (I6), and what a change already made means for it. */
const wideningRed = (start: WideningStart, isolated: boolean): string => match(start)
  .with({ kind: "unattempted" }, () => " It runs a failing test before its first implementation write.")
  .with({ kind: "judged" }, ({ changedFiles }) => `${CONTINUED_RED}${changedFiles.length === 0
    ? ""
    : ` Its last attempt already changed ${changedFiles.join(", ")}, so a test of that change starts green and shows no red: have the next ` +
      `attempt add a test that fails against the changed code${isolated ? "" : ", or undo that change before you dispatch"}.`}`)
  .with({ kind: "unrecorded" }, () => `${CONTINUED_RED} Whether earlier attempts changed the implementation is not on record: check before you ` +
    "dispatch, because a test of a change already made starts green and shows no red.")
  .exhaustive();

/** What the operator is told of a committed widening: what the next attempt may change, owes and starts from. */
export function wideningReport({ graph, audit: { wave, taskId, reopening }, ended, owed, start }: Widening): string {
  const red = owed.includes("red-then-green") ? wideningRed(start, isolatesAttempts(graph.verification_manifest)) : "";
  return `Wave ${wave}: ${taskId}'s ${ended} reopening ${reopening} is widened to a full re-implementation. Its next attempt may change ` +
    `every file of its file list and owes ${owed.join(", ")}.${red} Its attempt history, failure and owed retry are kept. ` +
    `Run helper orchestration brief --task ${taskId} to dispatch it.`;
}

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
      return `${hint.taskId}'s reopening ${hint.reopening} scoped it to --needs ${hint.needs}, and its escalation ended that scope, ` +
        `so ${fullAttempt}. If the Finding still needs only ${FIX[hint.needs]}, restore the scope after remediating and before dispatching: ` +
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
 * The recorded re-scope `request` repeats, while what it did still stands, or
 * undefined: the Task carries the scope a narrowing set, or none after a
 * widening. Only the latest re-scope of the Task's reopening can stand: an
 * earlier one with the same reason and needs set a scope that has since
 * ended, or ended one that was granted again.
 */
function repeatedRescope(graph: TaskGraph, request: ReopeningRescopeRequest): PendingReopeningRescopeAudit | undefined {
  const task = graph.tasks.find(({ id }) => id === request.taskId);
  if (task?.status !== "pending") return undefined;
  const standing = reopenScopeStanding(graph, task);
  const stands = request.needs === "implementation" ? "full" : "in-force";
  if (standing.kind !== stands) return undefined;
  const latest = (graph.reopening_rescope_history ?? []).findLast((audit) =>
    audit.wave === request.wave && audit.taskId === request.taskId && audit.reopening === standing.reopening);
  return latest?.needs === request.needs && latest.reason === request.reason ? latest : undefined;
}

/** `task` as the pending, unattested Task of `wave` any re-scope to `needs` starts from, or why it is not one. */
function pendingTaskOf(task: Task, wave: number, needs: RescopeNeeds): DomainResult<PendingTask, ReopeningRescopeRefusal> {
  if (task.wave !== wave) return refuse("foreign-task", `${task.id} belongs to Wave ${task.wave}, not the active Wave ${wave}`);
  if (task.status !== "pending") {
    return refuse("not-pending", `${task.id} is ${task.status}; an implemented Task is reopened for ${needs} with ` +
      `helper orchestration reopen-task --needs ${needs}`);
  }
  if (task.implementation_attestation === true) {
    return refuse("attesting", `${task.id} is armed for attestation, which changes no byte; ${FIX[needs]} is not an attestation`);
  }
  return freeze({ ok: true as const, value: task });
}

/** Why `task`'s lineage owes no dispatch a re-scope could change, or null when it owes one. */
function lineageRefusal(graph: TaskGraph, task: PendingTask): DomainResult<never, ReopeningRescopeRefusal> | null {
  const derivation = deriveTaskImplementationDispatch(task, graph);
  if (derivation.kind === "dispatch") return null;
  const why = derivation.kind === "escalated"
    ? `its lineage reached terminal escalation ${derivation.receiptId}; remediate it first (helper orchestration remediate)`
    : `its implementation lineage cannot derive a dispatch (${derivation.kind})`;
  return refuse("lineage-not-dispatchable", `${task.id} cannot be re-dispatched: ${why}`);
}

/** The reopening position a narrowing of `task` to `needs` cites, or the first precondition it fails. */
function narrowableReopening(graph: TaskGraph, task: PendingTask, wave: number, needs: RescopedReopenNeeds): DomainResult<number, ReopeningRescopeRefusal> {
  const standing = reopenScopeStanding(graph, task);
  if (standing.kind === "in-force") {
    return refuse("already-scoped", `${task.id} already carries a ${reopenScopeKind(standing.scope)} ` +
      "reopen scope; let its attempt settle (or escalate) first, or widen it with --needs implementation");
  }
  if (standing.kind === "not-reopened") {
    return refuse("not-reopened", `no reopening of Wave ${wave} named ${task.id}; a Task that was never reopened owes its own ` +
      `implementation, not ${FIX[needs]}`);
  }
  if (standing.kind === "unaccounted") {
    return refuse("reopening-scoped", `${task.id}'s reopening ${standing.reopening} scoped it to --needs ${standing.needs} ` +
      `${standing.grants} time(s), and it carries no scope now, yet the lineage after that reopening records ` +
      `${standing.escalations} escalation(s), so how that scope ended cannot be told; reopen the Task instead of re-scoping it`);
  }
  return lineageRefusal(graph, task) ?? freeze({ ok: true as const, value: standing.reopening });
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
      proofScope: reopenProofScope(scope),
      redThenGreen: taskRedThenGreenEra(rtgScope, task.id),
    }),
  });
}

/** The scope `request` narrows `task`'s reopening to, or why the Task cannot take it. */
function rescopedScope(
  graph: TaskGraph,
  task: PendingTask,
  reopening: number,
  request: Exclude<ObservedRescopeRequest, { needs: "implementation" }>,
): DomainResult<RescopedScope, ReopeningRescopeRefusal> {
  const fallback = "let its full re-implementation run instead (helper orchestration brief)";
  return request.needs === "comments"
    ? commentsOnlyTargetScope(graph, task, reopening, request.observation, fallback)
    : refactorTargetScope(graph, task, reopening, fallback);
}

type ProofResult = PendingTask["proof"]["results"][number];

/** How a Proof under each scope records the implementation files its attempt left changed: the files, or none when `result` records no such change. */
const CHANGED_FILES: Readonly<Record<ReopenScopeKind, (result: ProofResult) => readonly string[]>> = freeze({
  "tests-only": (result) => result.state === "failed" && result.failure.kind === "implementation-files-changed" ? result.failure.artifacts : [],
  "comments-only": (result) => result.state === "failed" && result.failure.kind === "implementation-changes-beyond-comments" ? result.failure.artifacts : [],
  refactor: (result) => result.state === "satisfied" && result.evidence.kind === "implementation-changed" ? result.evidence.changed : [],
});

/** What the attempt after `task`'s widening starts from, by its receipts and the Proof the ended scope left it. */
function wideningStart({ proof, implementation_attempt_history: history = [] }: PendingTask, ended: ReopenScopeKind): WideningStart {
  const last = history.at(-1)?.transition;
  if (last === undefined || last === "implemented") return { kind: "unattempted" };
  return last === "retry-required" && proof.state === "failed"
    ? { kind: "judged", changedFiles: proof.results.flatMap(CHANGED_FILES[ended]) }
    : { kind: "unrecorded" };
}

/** `graph` with `task` re-scoped as `rescoped` and the re-scope recorded by `audit`. */
const recordedRescope = (graph: TaskGraph, rescoped: Task, audit: PendingReopeningRescopeAudit): TaskGraph => freeze({
  ...graph,
  tasks: Object.freeze(graph.tasks.map((candidate) => (candidate.id === rescoped.id ? rescoped : candidate))),
  reopening_rescope_history: Object.freeze([...(graph.reopening_rescope_history ?? []), audit]),
});

/** The audit of `request` over the reopening at `reopening`. */
const rescopeAudit = ({ wave, taskId, needs, reason }: ReopeningRescopeRequest, reopening: number): PendingReopeningRescopeAudit =>
  freeze({ schemaVersion: 1, kind: "pending-reopening-rescoped", wave, taskId, reopening, needs, reason });

/** Widen `task`'s scoped reopening to a full re-implementation (ADR-0189), or refuse a Task with no scope in force. */
function widenedReopening(graph: TaskGraph, task: PendingTask, request: ReopeningRescopeRequest): DomainResult<ReopeningRescope, ReopeningRescopeRefusal> {
  // First: an escalated Task has no scope either, and its operator must hear of the remediation it awaits.
  const stuck = lineageRefusal(graph, task);
  if (stuck !== null) return stuck;
  const scope = task.reopen_scope;
  if (scope === undefined) {
    return refuse("not-scoped", `${task.id} carries no reopen scope to widen: its next attempt is a full implementation already`);
  }
  const audit = rescopeAudit(request, scope.reopening);
  const ended = reopenScopeKind(scope);
  const widened = pendingWithoutScope(task, redThenGreenScope(graph.verification_manifest, graph.acceptance_contracts ?? []));
  return freeze({
    ok: true as const,
    value: freeze({
      kind: "widened" as const,
      graph: recordedRescope(graph, widened, audit),
      audit,
      ended,
      owed: [...new Set(widened.proof.obligations.map(({ kind }) => kind))],
      start: wideningStart(task, ended),
    }),
  });
}

/**
 * Re-scope the pending reopening `request` names: narrow it to comments only
 * (from the observation it carries) or to a refactor, or widen it to a full
 * re-implementation (both observe nothing); or refuse with the first
 * precondition that failed.
 */
export function rescopePendingReopening(
  graph: TaskGraph,
  request: ObservedRescopeRequest,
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
  const pending = pendingTaskOf(named, wave, request.needs);
  if (!pending.ok) return pending;
  const task = pending.value;
  if (request.needs === "implementation") return widenedReopening(graph, task, request);
  const reopening = narrowableReopening(graph, task, wave, request.needs);
  if (!reopening.ok) return reopening;
  const scope = rescopedScope(graph, task, reopening.value, request);
  if (!scope.ok) return scope;
  const audit = rescopeAudit(request, reopening.value);
  return freeze({
    ok: true as const,
    value: freeze({ kind: "rescoped" as const, graph: recordedRescope(graph, scopedTask(graph, task, scope.value), audit), audit, scope: scope.value }),
  });
}
