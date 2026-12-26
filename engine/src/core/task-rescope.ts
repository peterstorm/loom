/**
 * `orchestration rescope-task` (loom#198, Cause 3): add files to, or remove
 * files from, a pending Task of the active Wave or a later one, so a Task
 * whose scope cannot satisfy its policy (a new-tests Task with no test file)
 * is repaired in place instead of by re-populating every Task.
 *
 * It is the "edit one Task's file list" case of an active-Wave plan edit
 * (loom#199). Its audit is a `WavePlanEdit`, a union over edit kinds, so
 * adding a Task or a dependency later extends the same history.
 *
 * The edit keeps every invariant population checks: the Task still owns no
 * path another Task of its Wave lists, no protected verification path, no
 * frozen Acceptance Contract path it does not write, never drops a path an
 * export binding names, still declares a test file when it owes I6, and lists
 * every member of a coupled file set it lists part of (ADR-0082). A path a
 * completed Wave sealed joins only when named with `--add-sealed-file`
 * (ADR-0081), and the audit records it as sealed. Its Proof is
 * re-derived for the new file list and its attempt baseline is cleared for
 * the next registration to capture. When it carries a population baseline,
 * that baseline gains the added files as Git held them at the Task's
 * `start_sha`, so Proof judges them from the same boundary as the rest.
 *
 * `--delete-file` declares a path of the resulting file list a Declared
 * Deletion (ADR-0134): the Task removes it from the repository, so a deleted
 * test file is no longer one its runs must pass once settlement sees it gone.
 * A removed path's declaration goes with it.
 *
 * `--waive-file` waives a file for every type and function the Task reshapes
 * (ADR-0168): the answer to a start refused over a file the change cannot
 * break (`reshape-start.ts`). A Task that no longer lists the defining file of
 * one no longer reshapes it, and one that takes a waived file no longer waives
 * it (`rescopedReshapes`).
 *
 * `--may-change-file` marks a path of the resulting file list a May-Change
 * File (ADR-0174): the Task may write it and owes no change to it. This is the
 * repair for a Task that settled failed only because a file it listed rightly
 * stayed as it was. A path that is removed or declared deleted loses its mark.
 *
 * Pure: the shell observes the added files' baselines (`rescopeBaselineDuty`
 * says which, at which revision) and commits the result.
 */

import { match } from "ts-pattern";
import { isFlagToken } from "./cli-flag-token";
import { isProtectedVerificationPath } from "./completion-suite";
import type { DeclaredArtifactBaseline } from "./artifact-baseline";
import { contractWriter, frozenPaths } from "./acceptance-contract";
import { coupledSetGaps, coupledSetKey, describeCoupledSetGap } from "./coupled-file-sets";
import { declaredAsGone, declaredDeletions, deletedFilesField } from "./declared-deletions";
import { isDistillTask } from "./distill-task";
import { flagEntryRefusal, parseFileListEntry } from "./file-list-entry";
import { mayChangeFiles, mayChangeFilesField, mayChangeProblem } from "./may-change-files";
import type { DomainResult } from "./orchestration-contract";
import { derivePendingTaskProof, redThenGreenScope, taskRedThenGreenEra, testFileTaskFiles, type TestsOnlyScope } from "./proof-obligations";
import { parseReviewPath } from "./review-packet";
import {
  classifyRefactorScope,
  classifyTestsOnlyScope,
  isCommentsOnlyScope,
  type RefactorClassificationRefusal,
  type RefactorScope,
} from "./reopen-scope";
import { declaredTaskFiles, taskArtifactScope } from "./task-artifact-expectation";
import { parseTaskId, type TaskId } from "./task-id";
import { reopenableWave, waveReopeningRefusalMessage } from "./task-revalidation";
import { renderTaskScopeProblem, taskTestFileProblem } from "./task-scope-rules";
import { rescopedReshapes, reshapedTypes, reshapedTypesField, waives, type Reshape } from "./type-reshapes";
import { taskVerificationPolicy } from "./verification-policy";
import { parsePlanEditReason, taskRescopedEdit } from "./wave-plan-edit";
import type { Task, TaskGraph, TaskRescopedEdit } from "../types";

export const TASK_RESCOPE_USAGE =
  "Usage: helper orchestration rescope-task --task <id> [--add-file <path>]... [--add-sealed-file <path>]... " +
  "[--remove-file <path>]... [--delete-file <path>]... [--waive-file <path>]... " +
  "[--may-change-file <path>]... --reason <text>";

/** One path to add, and whether it was named with `--add-sealed-file` (it must then be one a completed Wave sealed). */
export type RescopeAddition = Readonly<{ path: string; sealed: boolean }>;

export type TaskRescopeRequest = Readonly<{
  taskId: TaskId;
  /** Every path to add, plain and sealed, in the order named. */
  add: readonly RescopeAddition[];
  remove: readonly string[];
  /** Paths to declare as Declared Deletions (ADR-0134); each must be in the resulting file list. */
  delete: readonly string[];
  /** Files to waive for every type and function the Task reshapes (ADR-0168); none may be in the resulting file list. */
  waive: readonly string[];
  /** Paths to declare May-Change Files (ADR-0174); each must be in the resulting file list. */
  mayChange: readonly string[];
  reason: string;
}>;

export type TaskRescopeRefusal = Readonly<{
  kind:
    | "not-executing"
    | "live-wave-gate"
    | "implementation-active"
    | "unknown-task"
    | "not-pending"
    | "completed-wave"
    | "distill-task"
    | "attested"
    /** A tests-only Task whose first attempt already captured its reopen baseline (ADR-0093). */
    | "tests-only-attempted"
    /** The new file list leaves a tests-only Task no test file to change (ADR-0093). */
    | "tests-only-no-test-files"
    /** A refactor Task whose first attempt already captured its reopen baseline (ADR-0151). */
    | "refactor-attempted"
    /** The new file list leaves a refactor Task no test file to run green, or no implementation file to change (ADR-0151). */
    | "refactor-unclassifiable"
    /** A comments-only Task's scope is the Review Basis's reviewed files (ADR-0149); a re-scope would leave files it never reviewed. */
    | "comments-only-rescoped"
    | "path-not-addable"
    | "path-not-removable"
    /** A `--delete-file` path the resulting file list does not hold (ADR-0134). */
    | "path-not-deletable"
    /** A `--waive-file` path of a Task that reshapes no type or function, or one the resulting file list holds (ADR-0168). */
    | "path-not-waivable"
    /** A `--may-change-file` path outside the resulting file list or declared deleted, or a file list left with no file that must change (ADR-0174). */
    | "path-not-may-change"
    | "empty-file-list"
    | "unprovable-scope"
    | "contract-writer"
    | "coupled-set-split"
    | "baseline-unobserved";
  message: string;
}>;

/** Added files' bytes as the shell read them, and the commit it read them at. */
export type ObservedBaselines = Readonly<{ revision: string; entries: readonly DeclaredArtifactBaseline[] }>;

/** What the shell must observe before deciding: these paths at this revision. */
export type RescopeBaselineDuty = Readonly<{ revision: string; paths: readonly string[] }>;

type PendingTask = Extract<Task, Readonly<{ status: "pending" }>>;

export type TaskRescope =
  | Readonly<{
    kind: "rescoped";
    graph: TaskGraph;
    audit: TaskRescopedEdit;
    /** The declarations that left with their defining files: no later start judges them for this Task. */
    droppedReshapes: readonly Reshape[];
  }>
  | Readonly<{ kind: "unchanged"; taskId: TaskId }>;

const freeze = Object.freeze;
const refuse = (kind: TaskRescopeRefusal["kind"], message: string): DomainResult<never, TaskRescopeRefusal> =>
  freeze({ ok: false as const, error: freeze({ kind, message }) });

/** Every flag `rescope-task` takes. */
const RESCOPE_TASK_FLAGS: ReadonlySet<string> = new Set([
  "--task", "--reason", "--add-file", "--add-sealed-file", "--remove-file", "--delete-file", "--waive-file",
  "--may-change-file",
]);

/** Why the paths a request names contradict each other, or name none; null when they do not. */
function pathListProblem(
  { add, remove, deletions, waive, mayChange }: Readonly<Record<"add" | "remove" | "deletions" | "waive" | "mayChange", readonly string[]>>,
): string | null {
  const named = [...add, ...remove];
  const lists = [named, deletions, waive, mayChange];
  if (lists.every((paths) => paths.length === 0)) {
    return "name at least one --add-file, --add-sealed-file, --remove-file, --delete-file, --waive-file or --may-change-file";
  }
  const repeated = lists.flatMap((paths) => paths.filter((path, index) => paths.indexOf(path) !== index))[0];
  if (repeated !== undefined) return `${repeated} is named twice`;
  const removedDeletion = deletions.find((path) => remove.includes(path));
  if (removedDeletion !== undefined) return `${removedDeletion} is both removed and declared deleted`;
  const owedChange = mayChange.find((path) => remove.includes(path) || deletions.includes(path));
  if (owedChange !== undefined) return `${owedChange} is marked as one that may stay unchanged, and also removed or declared deleted`;
  const addedWaiver = waive.find((path) => add.includes(path));
  return addedWaiver === undefined ? null : `${addedWaiver} is both added and waived`;
}

/**
 * Exactly one `--task`, one non-blank `--reason`, and any number of distinct
 * repository-relative `--add-file`, `--add-sealed-file`, `--remove-file`,
 * `--delete-file`, `--waive-file` and `--may-change-file` paths, at least one
 * in all. No path is named twice among the additions and removals, none twice
 * among the deletions, the waivers or the May-Change Files, none is both
 * removed and declared deleted, none both added and waived, and no May-Change
 * File is removed or declared deleted; a path may be added and declared
 * deleted, or added and marked.
 */
export function parseTaskRescopeArgs(args: readonly string[]): DomainResult<TaskRescopeRequest, string> {
  const fail = (problem: string) => freeze({ ok: false as const, error: `${problem}. ${TASK_RESCOPE_USAGE}` });
  let task: string | undefined;
  let reason: string | undefined;
  const add: RescopeAddition[] = [];
  const remove: string[] = [];
  const deletions: string[] = [];
  const waive: string[] = [];
  const mayChange: string[] = [];
  for (let index = 0; index < args.length; index += 2) {
    const flag = args[index];
    const value = args[index + 1];
    if (flag === undefined || !RESCOPE_TASK_FLAGS.has(flag)) return fail(`unknown argument '${flag}'`);
    if (value === undefined || isFlagToken(value)) return fail(`${flag} needs a value`);
    if (flag === "--task") {
      if (task !== undefined) return fail("--task is given twice");
      task = value;
    } else if (flag === "--reason") {
      if (reason !== undefined) return fail("--reason is given twice");
      reason = value.trim();
    } else if (flag === "--remove-file") {
      // A removal names an entry the file list holds, so it may be one a graph
      // populated before ADR-0142 stored as a glob: removing it is the repair.
      const path = parseReviewPath(value, flag);
      if (!path.ok) return fail(path.errors.join("; "));
      remove.push(path.value);
    } else {
      // An added, deleted, waived or marked path names a file: never a glob or directory (ADR-0142).
      const path = parseFileListEntry(value, flag);
      if (!path.ok) return fail(flagEntryRefusal(flag, value, path.error));
      if (flag === "--delete-file") deletions.push(path.value);
      else if (flag === "--waive-file") waive.push(path.value);
      else if (flag === "--may-change-file") mayChange.push(path.value);
      else add.push(freeze({ path: path.value, sealed: flag === "--add-sealed-file" }));
    }
  }
  if (task === undefined) return fail("--task must name the Task to re-scope");
  const taskId = parseTaskId(task, "--task");
  if (!taskId.ok) return fail(taskId.error.errors.join("; "));
  const conflict = pathListProblem({ add: add.map(({ path }) => path), remove, deletions, waive, mayChange });
  if (conflict !== null) return fail(conflict);
  if (reason === undefined) return fail("--reason must say why the plan changes");
  const parsedReason = parsePlanEditReason(reason);
  if (!parsedReason.ok) return fail(`--reason ${parsedReason.error}`);
  return freeze({
    ok: true as const,
    value: freeze({
      taskId: taskId.value, add: freeze(add), remove: freeze(remove), delete: freeze(deletions), waive: freeze(waive),
      mayChange: freeze(mayChange), reason: parsedReason.value,
    }),
  });
}

/** The request's additions `task` does not list yet, in request order. */
const newAdditions = (task: Task, request: TaskRescopeRequest): readonly RescopeAddition[] =>
  request.add.filter(({ path }) => !(task.file_list ?? []).includes(path));

/**
 * The one rule for where added files' population baseline is read: the
 * Task's `start_sha` when it carries a population baseline and `added` is
 * non-empty; null otherwise, and also when it has a baseline but no
 * `start_sha` (which `rescopeTask` refuses for a request that adds a file).
 * It feeds the shell's read duty, the refusal and the audit alike.
 */
function baselineRevisionFor(task: Task, added: readonly string[]): string | null {
  if (task.artifact_baseline === undefined || added.length === 0) return null;
  return task.start_sha === undefined || task.start_sha === "" ? null : task.start_sha;
}

/**
 * What the shell must read before `rescopeTask` can extend the Task's
 * population baseline: the added paths at `baselineRevisionFor`'s revision.
 * Null when nothing is owed: no such Task, nothing new added, no population
 * baseline, or a baseline with no `start_sha` (which `rescopeTask` refuses
 * when the request adds a file).
 */
export function rescopeBaselineDuty(graph: TaskGraph, request: TaskRescopeRequest): RescopeBaselineDuty | null {
  const task = graph.tasks.find(({ id }) => id === request.taskId);
  if (task === undefined) return null;
  const paths = newAdditions(task, request).map(({ path }) => path);
  const revision = baselineRevisionFor(task, paths);
  return revision === null ? null : freeze({ revision, paths });
}

/**
 * The removals that name a path the Task does not list and no earlier
 * audited edit of it removed: a typo or a stale path, never a replay.
 */
function unknownRemovals(graph: TaskGraph, task: Task, request: TaskRescopeRequest): readonly string[] {
  const listed = task.file_list ?? [];
  const removedBefore = new Set((graph.wave_plan_edits ?? []).flatMap((edit) =>
    edit.kind === "task-rescoped" && edit.taskId === task.id ? edit.removed : []));
  return request.remove.filter((path) => !listed.includes(path) && !removedBefore.has(path));
}

/** The flags an operation names plain and sealed paths with, for its refusal sentences. */
export type PathFlags = Readonly<{ plain: string; sealed: string }>;

/** The flags `rescope-task` names them with. */
export const RESCOPE_FLAGS: PathFlags = Object.freeze({ plain: "--add-file", sealed: "--add-sealed-file" });

/** How a path may join a Task's scope: freely, as code that `sealedBy` sealed in a completed Wave, or not at all. */
export type PathAdmission =
  | Readonly<{ kind: "plain" }>
  | Readonly<{ kind: "sealed"; sealedBy: Task }>
  | Readonly<{ kind: "barred"; why: string }>;

/**
 * How `path` may join the scope of the Task `owner` (one Task of `graph`, or
 * one about to join it) in `graph`. One owner per path within a Wave; no
 * protected verification path; no Acceptance Contract path frozen for another
 * Task: no flag lifts those, so they are judged before the seal is.
 */
export function pathAdmission(graph: TaskGraph, owner: Readonly<{ id: string; wave: number }>, path: string): PathAdmission {
  const barred = (why: string): PathAdmission => ({ kind: "barred", why });
  if (isProtectedVerificationPath(path)) return barred(`${path} is a protected verification path; no Task lists it`);
  const completedWaves = new Set((graph.wave_gate_history ?? []).map(({ wave }) => wave));
  let sealedBy: Task | undefined;
  for (const other of graph.tasks) {
    if (other.id === owner.id || !(other.file_list ?? []).includes(path)) continue;
    if (other.wave === owner.wave) return barred(`${path} is already ${other.id}'s, in the same Wave`);
    if (completedWaves.has(other.wave)) sealedBy ??= other;
  }
  const frozen = (graph.acceptance_contracts ?? []).find((contract) =>
    contract.contractTask !== owner.id && frozenPaths(contract).includes(path));
  if (frozen !== undefined) return barred(`${path} is frozen by ${frozen.id}; only its contract Task ${frozen.contractTask} lists it`);
  return sealedBy === undefined ? { kind: "plain" } : { kind: "sealed", sealedBy };
}

/**
 * Why `path` cannot join the scope of `owner` as it was named, or null: a
 * path a completed Wave sealed joins only when `namedSealed`, and a path named
 * sealed must be one (ADR-0081). Shared by `rescope-task` and `add-task`
 * (ADR-0086).
 */
export function pathAdmissionRefusal(
  graph: TaskGraph,
  owner: Readonly<{ id: string; wave: number }>,
  path: string,
  namedSealed: boolean,
  flags: PathFlags,
): string | null {
  return match(pathAdmission(graph, owner, path))
    .with({ kind: "barred" }, ({ why }) => why)
    .with({ kind: "plain" }, () => (namedSealed ? `${path} is not sealed by a completed Wave; name it with ${flags.plain}` : null))
    .with({ kind: "sealed" }, ({ sealedBy }) => (namedSealed ? null
      : `${path} belongs to ${sealedBy.id} of completed Wave ${sealedBy.wave}; name it with ${flags.sealed} to take sealed code into ${owner.id}`))
    .exhaustive();
}

/** Why a listed `path` cannot leave its Task's file list in `graph`, or null. */
function removeRefusal(graph: TaskGraph, path: string): string | null {
  const bound = (graph.export_bindings ?? []).find((binding) => binding.path === path);
  return bound === undefined ? null : `${path} is bound to ${bound.contract} by the plan's export bindings; re-plan the binding first`;
}

/** Why no Task can be re-scoped now, whichever it is, or null: the preconditions shared with Task reopening, in this operation's words. */
export function waveRefusal(graph: TaskGraph): TaskRescopeRefusal | null {
  const reopenable = reopenableWave(graph);
  return reopenable.ok
    ? null
    : freeze({ kind: reopenable.error.kind, message: waveReopeningRefusalMessage(reopenable.error, "re-scoping a Task", "re-scope") });
}

/**
 * Why the added files' observed baselines cannot extend `task`'s population
 * baseline, or null when they can (or the Task carries none to extend).
 */
function baselineRefusal(task: PendingTask, added: readonly string[], observed: ObservedBaselines | null): string | null {
  if (task.artifact_baseline === undefined || added.length === 0) return null;
  const revision = baselineRevisionFor(task, added);
  if (revision === null) {
    return `${task.id} carries a population baseline but no start_sha, so its added files cannot be read at its start`;
  }
  if (observed === null || observed.revision !== revision) {
    return `the added files were not read at ${task.id}'s start_sha ${revision}; retry so the shell reads them there`;
  }
  const unread = added.filter((path) => !observed.entries.some(({ artifact }) => artifact === path));
  return unread.length === 0 ? null : `the start_sha baseline of ${unread.join(", ")} was not observed`;
}

/** A re-scoped Task's declarations over its new file list. */
type RescopedFiles = Readonly<{
  fileList: readonly string[];
  deleted: readonly string[];
  mayChange: readonly string[];
  reshapes: readonly Reshape[];
}>;

/**
 * The May-Change Files of a re-scoped Task, in `fileList` order: the ones it
 * had and the newly `marking` ones, less a path that left the file list or is
 * now declared deleted. Refused when a marked path is not the Task's to mark,
 * or when no file would be left that must change (`mayChangeProblem`).
 */
function rescopedMayChange(
  task: Task,
  marking: readonly string[],
  { fileList, deleted }: Pick<RescopedFiles, "fileList" | "deleted">,
): DomainResult<readonly string[], TaskRescopeRefusal> {
  const unlisted = marking.filter((path) => !fileList.includes(path));
  if (unlisted.length > 0) {
    return refuse("path-not-may-change", `${unlisted.join(", ")} ${unlisted.length === 1 ? "is" : "are"} not in ${task.id}'s file_list; ` +
      "only a file it declares may stay unchanged, so add it with --add-file in the same re-scope");
  }
  const kept = mayChangeFiles(task).filter((path) => !deleted.includes(path));
  const mayChange = fileList.filter((path) => marking.includes(path) || kept.includes(path));
  const problem = mayChangeProblem({ fileList, deleted }, mayChange);
  return problem === null
    ? freeze({ ok: true as const, value: freeze(mayChange) })
    : refuse("path-not-may-change", `${task.id}'s may_change_files ${problem}`);
}

/**
 * The Task with its new file list, Declared Deletions, May-Change Files and Type Reshapes: a Proof re-derived
 * for it, the population baseline extended by `observed` (absent when the
 * Task had none), the attempt baseline cleared, and recorded skeleton
 * outcomes of removed paths dropped. A tests-only (ADR-0093) or refactor
 * (ADR-0151) Task carries `reopenScope`, its scope re-classified over the new
 * file list, and its Proof is derived from that scope.
 */
function rescopedTask(
  graph: TaskGraph,
  task: PendingTask,
  files: RescopedFiles,
  observed: ObservedBaselines | null,
  reopenScope: RescopedReopenScope | undefined,
): Task {
  const { fileList, deleted, mayChange, reshapes } = files;
  const scope = redThenGreenScope(graph.verification_manifest, graph.acceptance_contracts ?? []);
  const baselineOf = new Map([...(task.artifact_baseline ?? []), ...(observed?.entries ?? [])].map((entry) => [entry.artifact, entry] as const));
  const artifactBaseline = task.artifact_baseline === undefined
    ? undefined
    : freeze(fileList.flatMap((path) => {
      const entry = baselineOf.get(path);
      return entry === undefined ? [] : [entry];
    }));
  const {
    attempt_artifact_baseline: _staleAttemptBaseline, reopen_scope: _staleScope, deleted_files: _staleDeletions,
    may_change_files: _staleMayChange, reshaped_types: _staleReshapes, ...rest
  } = task;
  return freeze({
    ...rest,
    file_list: freeze(fileList),
    ...deletedFilesField(deleted),
    ...mayChangeFilesField(mayChange),
    ...reshapedTypesField(reshapes),
    ...(artifactBaseline === undefined ? {} : { artifact_baseline: artifactBaseline }),
    ...(task.skeleton_outcomes === undefined
      ? {}
      : { skeleton_outcomes: freeze(task.skeleton_outcomes.filter(({ path }) => fileList.includes(path))) }),
    ...(reopenScope === undefined ? {} : { reopen_scope: reopenScope }),
    proof: derivePendingTaskProof({
      verificationPolicy: taskVerificationPolicy(task),
      declaredArtifacts: fileList,
      ...taskArtifactScope(
        { agent: task.agent, implementation_attestation: task.implementation_attestation, reopen_scope: reopenScope, may_change_files: mayChange },
        testFileTaskFiles(scope, declaredTaskFiles({ ...task, file_list: fileList, deleted_files: deleted })),
      ),
      redThenGreen: taskRedThenGreenEra(scope, task.id),
    }),
  });
}

/** Why a refactor Task's new file list cannot keep its scope, in the refusal's words: each refusal named, none read as another. */
function refactorUnclassifiable(refusal: RefactorClassificationRefusal): string {
  return match(refusal)
    .with({ kind: "classification-unfrozen" }, () => "cannot be classified: the TaskGraph froze no Test-File Classification")
    .with({ kind: "no-test-files" }, () => "would leave it no test file to run green under the frozen Test-File Classification")
    .with({ kind: "no-implementation-files" }, () => "would leave it no implementation file to change under the frozen Test-File Classification")
    .exhaustive();
}

/** The scope a re-scoped Task keeps: a tests-only or refactor one, re-classified over its new file list. */
type RescopedReopenScope = TestsOnlyScope | RefactorScope;

/**
 * A tests-only (ADR-0093) or refactor (ADR-0151) Task's scope over its new
 * file list, re-classified by the frozen Test-File Classification and still
 * awaiting its first attempt (a captured one is refused before this); none
 * for any other Task.
 */
function rescopedReopenScope(
  graph: TaskGraph,
  task: Task,
  files: Pick<RescopedFiles, "fileList" | "deleted">,
): DomainResult<RescopedReopenScope | undefined, TaskRescopeRefusal> {
  if (task.reopen_scope === undefined) return freeze({ ok: true as const, value: undefined });
  if (isCommentsOnlyScope(task.reopen_scope)) {
    return refuse("comments-only-rescoped", `${task.id} is reopened for comments only; a re-scope cannot keep its Review Basis`);
  }
  const deletions = declaredAsGone({ deleted_files: files.deleted });
  if (task.reopen_scope.needs === "refactor") {
    const refactor = classifyRefactorScope(files.fileList, graph.verification_manifest, task.reopen_scope.reopening, deletions);
    return refactor.ok
      ? freeze({ ok: true as const, value: refactor.value })
      : refuse("refactor-unclassifiable", `${task.id} is reopened for a refactor, and its new file list ${refactorUnclassifiable(refactor.error)}`);
  }
  const scope = classifyTestsOnlyScope(files.fileList, graph.verification_manifest, task.reopen_scope.reopening, deletions);
  return scope.ok
    ? freeze({ ok: true as const, value: scope.value })
    : refuse("tests-only-no-test-files", `${task.id} is reopened for tests only, and its new file list would leave it no test file to change ` +
      "under the frozen Test-File Classification");
}

/**
 * `task` as one a re-scope may edit, whatever the paths, or why it is none:
 * it is pending, its Wave is not completed, and no engine-derived scope,
 * attestation or reopening baseline fixes its file list. A Problem Report's
 * recovery asks here too (ADR-0178), so it offers no re-scope the Task's own
 * state refuses.
 */
export function rescopableTask(graph: TaskGraph, task: Task): DomainResult<PendingTask, TaskRescopeRefusal> {
  if (task.status !== "pending") return refuse("not-pending", `${task.id} is ${task.status}; only a pending Task is re-scoped (reopen it first)`);
  const completedWaves = new Set((graph.wave_gate_history ?? []).map(({ wave }) => wave));
  if (completedWaves.has(task.wave) || task.wave < (graph.current_wave ?? task.wave)) {
    return refuse("completed-wave", `${task.id} is in completed Wave ${task.wave}; take its sealed code into a Task of the active Wave ` +
      "(rescope-task --add-sealed-file, or add-task --sealed-file)");
  }
  if (isDistillTask(task)) return refuse("distill-task", `${task.id} is a Distill Task; the engine derives its scope`);
  if (task.implementation_attestation === true) return refuse("attested", `${task.id} is armed for attestation; a re-scoped Task needs a fresh implementation, not an attestation`);
  if (task.reopen_scope !== undefined && isCommentsOnlyScope(task.reopen_scope)) {
    return refuse("comments-only-rescoped", `${task.id} is reopened for comments only, measured from the files its Review Basis ` +
      "reviewed; a re-scope would add files that basis never froze, so let the lineage settle (or reopen it fully) first");
  }
  if (task.reopen_baseline !== undefined) {
    const refactor = task.reopen_scope?.needs === "refactor";
    return refuse(refactor ? "refactor-attempted" : "tests-only-attempted",
      `${task.id} is reopened for ${refactor ? "a refactor" : "tests only"} and an attempt already measures from its reopen ` +
      "baseline; a re-scope would move what that baseline covers, so let the lineage settle first");
  }
  return freeze({ ok: true as const, value: task });
}

/**
 * Re-scope one pending Task. `observed` are the added files as the shell read
 * them at the revision `rescopeBaselineDuty` named; they must be read at the
 * Task's `start_sha` and cover every added path when the Task carries a
 * population baseline. Idempotent: a request whose additions are all present,
 * whose removals are all absent, whose deletions are all declared, whose
 * waivers are all recorded and whose May-Change Files are all marked changes
 * nothing.
 */
export function rescopeTask(
  graph: TaskGraph,
  request: TaskRescopeRequest,
  observed: ObservedBaselines | null,
): DomainResult<TaskRescope, TaskRescopeRefusal> {
  const blocked = waveRefusal(graph);
  if (blocked !== null) return freeze({ ok: false as const, error: blocked });
  const task = graph.tasks.find(({ id }) => id === request.taskId);
  if (task === undefined) return refuse("unknown-task", `${request.taskId} is not in the TaskGraph`);
  const unknown = unknownRemovals(graph, task, request);
  if (unknown.length > 0) return refuse("path-not-removable", `${unknown.join(", ")} ${unknown.length === 1 ? "is" : "are"} not in ${task.id}'s file_list`);
  const current = task.file_list ?? [];
  const additions = newAdditions(task, request);
  const added = additions.map(({ path }) => path);
  const removed = current.filter((path) => request.remove.includes(path));
  const alreadyDeleted = declaredDeletions(task);
  const declaring = request.delete.filter((path) => !alreadyDeleted.includes(path));
  const declaredReshapes = reshapedTypes(task);
  const waiving = request.waive.filter((path) => declaredReshapes.length === 0 || declaredReshapes.some((reshape) => !waives(reshape, path)));
  const marking = request.mayChange.filter((path) => !mayChangeFiles(task).includes(path));
  if ([added, removed, declaring, waiving, marking].every((paths) => paths.length === 0)) {
    return freeze({ ok: true as const, value: freeze({ kind: "unchanged" as const, taskId: request.taskId }) });
  }
  const standing = rescopableTask(graph, task);
  if (!standing.ok) return standing;
  const pending = standing.value;
  for (const { path, sealed } of additions) {
    const refusal = pathAdmissionRefusal(graph, task, path, sealed, RESCOPE_FLAGS);
    if (refusal !== null) return refuse("path-not-addable", refusal);
  }
  for (const path of removed) {
    const refusal = removeRefusal(graph, path);
    if (refusal !== null) return refuse("path-not-removable", refusal);
  }
  const fileList = [...current.filter((path) => !removed.includes(path)), ...added];
  if (fileList.length === 0) return refuse("empty-file-list", `${task.id} would list no file`);
  const undeclarable = declaring.filter((path) => !fileList.includes(path));
  if (undeclarable.length > 0) {
    return refuse("path-not-deletable", `${undeclarable.join(", ")} ${undeclarable.length === 1 ? "is" : "are"} not in ${task.id}'s file_list; ` +
      "a Task deletes only a file it declares, so add it with --add-file in the same re-scope");
  }
  const reshapes = rescopedReshapes(declaredReshapes, fileList, { paths: waiving, reason: request.reason });
  if (waiving.length > 0 && reshapes.length === 0) {
    return refuse("path-not-waivable", `${task.id} reshapes no type or function, so it has no waiver to record`);
  }
  const held = waiving.filter((path) => fileList.includes(path));
  if (held.length > 0) {
    return refuse("path-not-waivable", `${held.join(", ")} ${held.length === 1 ? "is" : "are"} in ${task.id}'s file_list already; only a file it does not hold is waived`);
  }
  // A removed path leaves the file list, and its declaration with it.
  const deleted = fileList.filter((path) => alreadyDeleted.includes(path) || declaring.includes(path));
  const mayChange = rescopedMayChange(task, marking, { fileList, deleted });
  if (!mayChange.ok) return mayChange;
  const files = freeze({ fileList, deleted, mayChange: mayChange.value, reshapes });
  const scopeProblem = taskTestFileProblem(
    { ...declaredTaskFiles({ ...task, file_list: fileList, deleted_files: deleted }), policy: taskVerificationPolicy(task) },
    { manifest: graph.verification_manifest, contracts: graph.acceptance_contracts ?? [] },
  );
  if (scopeProblem !== null) return refuse("unprovable-scope", renderTaskScopeProblem(scopeProblem));
  const unobserved = baselineRefusal(pending, added, observed);
  if (unobserved !== null) return refuse("baseline-unobserved", unobserved);
  const reopenScope = rescopedReopenScope(graph, task, files);
  if (!reopenScope.ok) return reopenScope;
  const tasks = graph.tasks.map((candidate) =>
    (candidate.id === task.id ? rescopedTask(graph, pending, files, observed, reopenScope.value) : candidate));
  // Only a set this edit touches: a live graph may predate ADR-0082, and an
  // unrelated re-scope must not have to repair a split it did not make.
  const touched = new Set([...added, ...removed].flatMap((path) => coupledSetKey(path) ?? []));
  const gap = coupledSetGaps(tasks, { id: task.id, file_list: fileList })
    .find(({ listed }) => touched.has(coupledSetKey(listed[0]) ?? ""));
  if (gap !== undefined) {
    return refuse("coupled-set-split", `${describeCoupledSetGap(gap)}; add the rest in the same re-scope, after removing it from any Task of this Wave that lists it`);
  }
  for (const contract of graph.acceptance_contracts ?? []) {
    const writer = contractWriter(frozenPaths(contract), tasks.map(({ id, file_list }) => ({ id, file_list: file_list ?? [] })));
    if (!writer.ok || writer.value !== contract.contractTask) {
      return refuse("contract-writer", `${contract.id}'s frozen paths must stay with its contract Task ${contract.contractTask}`);
    }
  }
  const audit = taskRescopedEdit({
    wave: task.wave, taskId: task.id, added, removed, baselineRevision: baselineRevisionFor(task, added),
    sealed: additions.flatMap(({ path, sealed }) => (sealed ? [path] : [])),
    deleted: deleted.filter((path) => declaring.includes(path)), waived: waiving,
    mayChange: mayChange.value.filter((path) => marking.includes(path)), reason: request.reason,
  });
  // Every input was proven above (parsed paths, a change, the reason); a refusal here is a broken invariant.
  if (!audit.ok) throw new Error(`rescope-task built an invalid audit: ${audit.error}`);
  return freeze({
    ok: true as const,
    value: freeze({
      kind: "rescoped" as const,
      graph: freeze({ ...graph, tasks: freeze(tasks), wave_plan_edits: freeze([...(graph.wave_plan_edits ?? []), audit.value]) }),
      audit: audit.value,
      droppedReshapes: freeze(declaredReshapes.filter(({ path }) => !fileList.includes(path))),
    }),
  });
}
