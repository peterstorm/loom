/**
 * Task Reopening: the operator path that makes an `implemented` Task in the
 * active Wave dispatchable again, so a Wave Gate advisory (or a surviving
 * critical) on it can be fixed without discarding the Wave's settled evidence.
 *
 * The Wave Gate records only approval. To act on a Finding instead, the
 * operator abandons the run, reopens the affected Task here, re-dispatches it
 * through `helper orchestration brief`, and starts a fresh Wave Gate. The
 * reopened Task returns to protected revalidation through the transition a
 * Contract Revision uses (`returnWaveTasksToRevalidation`): its Findings stay
 * as prior Findings for the next Review Run, the Wave's review and suite
 * authority is retired, and only a fresh implementation settlement lets the
 * next gate start. The other Tasks of the Wave stay `implemented`, except its
 * Distill Task: the transition sweeps a settled one back with the named Tasks
 * (ADR-0068 §7), so the re-implemented code is distilled again. The audit
 * lists it among the reopened Tasks and again under `sweptDistillTaskIds`,
 * which is how a replay and the operator message tell a swept Task from a
 * named one. Naming the Distill Task alone reopens only it, and sweeps none.
 *
 * It shares its Wave precondition with Contract Revision (`reopenableWave`)
 * and adds only its own: the named Wave is the active one, it has not
 * completed, and an abandoned run names no successor.
 *
 * A reopening names what the Finding needs (ADR-0093): a full
 * re-implementation by default; with `--needs tests`, new or strengthened
 * tests only, whose Proof owes no I6 order and fails on any production write
 * (`core/reopen-scope`); or, with `--needs comments` (ADR-0149), a fix to
 * comments only, whose Proof owes no I6 order, passing tests, and fails on
 * any implementation change beyond comments since the Review Basis
 * (`core/comments-only-reopening`); or, with `--needs refactor` (ADR-0151), a
 * behaviour-preserving change, whose Proof owes a green run of the Task's
 * tests before its first implementation write, a changed implementation file
 * and passing tests, and no I6 order (`core/refactor-reopening`).
 *
 * A reopening also names the Findings it is for (ADR-0176): each named Task
 * with open Findings is answered with `--finding` or `--no-finding`, and the
 * audit records the named ones and how many advisory decisions stood then, so
 * a decision the reopening overrides is told from a later one
 * (`core/reopening-findings`, `core/advisory-disposition`).
 *
 * Pure: the shell supplies the locked graph and proves quiescence.
 */

import { match } from "ts-pattern";
import { isFlagToken } from "./cli-flag-token";
import { declaredAsGone } from "./declared-deletions";
import { dispositionCountOf } from "./disposition-count";
import { isDistillTask } from "./distill-task";
import { advisoryDefault, deferredBecause, fixStands } from "./advisory-fix-round";
import { nonEmpty, type DomainResult, type NonEmpty } from "./orchestration-contract";
import {
  commentsOnlyTargetScope,
  NO_COMMENT_SCOPE_OBSERVATIONS,
  type CommentScopeObservations,
  type CommentsOnlyRefusalKind,
} from "./comments-only-reopening";
import { redThenGreenScope, writtenContract } from "./proof-obligations";
import { refactorTargetScope, type RefactorRefusalKind } from "./refactor-reopening";
import {
  judgeFindingGrounds,
  namedFindings,
  parseFindingGrounds,
  reopenedFindingName,
  sameReopenedFindings,
  type FindingGroundRefusal,
  type FindingGrounds,
} from "./reopening-findings";
import { classifyTestsOnlyScope, REOPEN_NEEDS, reopeningNeedsOf, type ReopenNeeds, type ReopenScope } from "./reopen-scope";
import { parseTaskId, type TaskId } from "./task-id";
import { deriveTaskImplementationDispatch } from "./task-implementation-dispatch";
import {
  NO_REOPEN_SCOPES,
  reopenableWave,
  reopenedTaskIdsOf,
  returnWaveTasksToRevalidation,
  type ReopenableWave,
  type ReopenScopes,
  type WaveReopeningRefusal,
} from "./task-revalidation";
import { waveHasBlockCause } from "./wave-gate-model";
import type { ReopenedFinding, Task, TaskGraph, TaskReopeningAudit } from "../types";

/** The longest reason a reopening records; it is an audit line, not a document. */
export const MAX_TASK_REOPENING_REASON_LENGTH = 512;

export type TaskReopeningRequest = Readonly<{
  wave: number;
  /** Distinct Task ids, in the order the operator named them. */
  taskIds: NonEmpty<TaskId>;
  reason: string;
  /** What the operator answered about the named Tasks' open Findings (ADR-0176). */
  grounds: FindingGrounds;
}> & ReopeningNeedsRequest;

/**
 * What the Finding needs (ADR-0093, ADR-0149, ADR-0151): `implementation`
 * (the default), `tests` only, a `refactor`, or `comments` only with the Wave
 * Gate runs root its Review Basis is read from. Only a comments-only request
 * names one.
 */
export type ReopeningNeedsRequest =
  | Readonly<{ needs: Exclude<ReopenNeeds, "comments">; runsRoot?: never }>
  | Readonly<{ needs: "comments"; runsRoot: string }>;

export type TaskReopeningRefusalKind =
  | "not-executing"
  | "wrong-wave"
  | "wave-completed"
  | "live-wave-gate"
  | "successor-named"
  | "implementation-active"
  | "unknown-task"
  | "foreign-task"
  | "not-implemented"
  | "lineage-not-dispatchable"
  /** The same Tasks still await the last reopening, which named other `--needs`. */
  | "needs-conflict"
  /** The same Tasks still await the last reopening, which named other Findings (ADR-0176). */
  | "findings-conflict"
  /** A `--finding` that is not open on its Task, or open Findings the request does not answer (ADR-0176). */
  | FindingGroundRefusal["kind"]
  /** A `--finding` that is an advisory where advisories default to `deferred`, and not recorded `fixed` in this round (ADR-0190). */
  | "advisory-fix-unrecorded"
  /** A `--needs tests` target that a tests-only Proof cannot judge (ADR-0093). */
  | "tests-only-distill-task"
  | "tests-only-contract-task"
  | "tests-only-unclassified"
  | "tests-only-no-test-files"
  /** A `--needs comments` target that a comments-only Proof cannot judge (ADR-0149). */
  | CommentsOnlyRefusalKind
  /** A `--needs refactor` target that a refactor Proof cannot judge (ADR-0151). */
  | RefactorRefusalKind;

export type TaskReopeningRefusal = Readonly<{ kind: TaskReopeningRefusalKind; message: string }>;

export type TaskReopening =
  /** The Tasks were reopened: persist `graph`, which appends `audit`. The
   *  audit lists every reopened Task and, apart, the ones among them the
   *  engine swept back (`sweptDistillTaskIds`: the Wave's settled Distill
   *  Task, ADR-0068 §7). */
  | Readonly<{ kind: "reopened"; graph: TaskGraph; audit: TaskReopeningAudit }>
  /** This exact reopening already committed and its Tasks still await
   *  re-implementation: nothing to write. */
  | Readonly<{ kind: "already-reopened"; audit: TaskReopeningAudit }>;

export const TASK_REOPENING_USAGE =
  'Usage: helper orchestration reopen-task --wave <N> --task <task-id> [--task <task-id>]... [--finding <task-id>:<finding-id>]... [--no-finding <task-id>]... --reason "<the Finding to fix>" [--needs implementation|tests|comments|refactor] [--runs-root <dir> (with --needs comments)]';

const freeze = <const T extends object>(value: T): Readonly<T> => Object.freeze(value);
const refuse = (kind: TaskReopeningRefusalKind, message: string): DomainResult<never, TaskReopeningRefusal> =>
  freeze({ ok: false as const, error: freeze({ kind, message }) });
const WAVE_NUMBER = /^[1-9][0-9]*$/;

const SINGLE_FLAGS = ["--wave", "--reason", "--needs", "--runs-root"] as const;
const REPEATED_FLAGS = ["--task", "--finding", "--no-finding"] as const;
type SingleFlag = (typeof SINGLE_FLAGS)[number];
type RepeatedFlag = (typeof REPEATED_FLAGS)[number];
const FLAGS = [...SINGLE_FLAGS, ...REPEATED_FLAGS] as const;
const isRepeated = (flag: SingleFlag | RepeatedFlag): flag is RepeatedFlag => REPEATED_FLAGS.some((known) => known === flag);
const parseNeeds = (raw: string): ReopenNeeds | undefined => REOPEN_NEEDS.find((needs) => needs === raw);

/**
 * `--needs` with its `--runs-root`: required by `comments`, which reads the
 * Review Basis from its Run Directory, and refused beside any other needs.
 * Shared with `rescope-reopening`'s parse.
 */
export function needsRequest<N extends Exclude<ReopenNeeds, "comments">>(needs: N | "comments", runsRoot: string | undefined): DomainResult<
  Readonly<{ needs: "comments"; runsRoot: string }> | Readonly<{ needs: N; runsRoot?: never }>, string> {
  if (needs === "comments") {
    return runsRoot === undefined
      ? freeze({ ok: false as const, error: "--needs comments reads the Review Basis from its Run Directory, so name the Wave Gate runs root with --runs-root" })
      : freeze({ ok: true as const, value: freeze({ needs, runsRoot }) });
  }
  return runsRoot === undefined
    ? freeze({ ok: true as const, value: freeze({ needs }) })
    : freeze({ ok: false as const, error: "--runs-root is read only with --needs comments" });
}

/**
 * Exactly one `--wave <N>`, one or more distinct `--task <id>`, any distinct
 * `--finding <task-id>:<finding-id>` and `--no-finding <task-id>` of those
 * Tasks (`parseFindingGrounds`), one non-blank `--reason` of at most
 * `MAX_TASK_REOPENING_REASON_LENGTH` characters, at most one
 * `--needs implementation|tests|comments|refactor` (absent is
 * `implementation`), and, exactly when it is `comments`, one `--runs-root`
 * naming the Wave Gate runs root the Review Basis is read from, in any order.
 * A value that is itself a flag is refused.
 */
export function parseTaskReopeningArgs(args: readonly string[]): DomainResult<TaskReopeningRequest, string> {
  const fail = (problem: string) => freeze({ ok: false as const, error: `${problem}. ${TASK_REOPENING_USAGE}` });
  const single = new Map<SingleFlag, string>();
  const repeatable: Readonly<Record<RepeatedFlag, string[]>> = { "--task": [], "--finding": [], "--no-finding": [] };
  for (let index = 0; index < args.length; index += 2) {
    const raw = args[index];
    const value = args[index + 1];
    const flag = FLAGS.find((known) => known === raw);
    if (flag === undefined) return fail(`unknown argument '${raw}'`);
    if (value === undefined || isFlagToken(value)) return fail(`${flag} needs a value`);
    if (isRepeated(flag)) repeatable[flag].push(value);
    else if (single.has(flag)) return fail(`${flag} is given twice`);
    else single.set(flag, value);
  }
  const wave = single.get("--wave");
  const reason = single.get("--reason")?.trim();
  const rawNeeds = single.get("--needs");
  const needs = rawNeeds === undefined ? "implementation" : parseNeeds(rawNeeds);
  if (needs === undefined) return fail(`--needs must be implementation, tests, comments or refactor, not '${rawNeeds}'`);
  const scoped = needsRequest(needs, single.get("--runs-root"));
  if (!scoped.ok) return fail(scoped.error);
  if (wave === undefined || !WAVE_NUMBER.test(wave) || !Number.isSafeInteger(Number(wave))) {
    return fail("--wave must name the active Wave as a positive integer");
  }
  const parsed = repeatable["--task"].map((raw) => parseTaskId(raw, "--task"));
  const invalid = parsed.flatMap((result) => result.ok ? [] : result.error.errors);
  if (invalid.length > 0) return fail(invalid.join("; "));
  const [first, ...rest] = parsed.flatMap((result) => result.ok ? [result.value] : []);
  if (first === undefined) return fail("--task must name at least one implemented Task");
  const taskIds: NonEmpty<TaskId> = Object.freeze([first, ...rest] as const);
  const repeated = taskIds.find((id, index) => taskIds.indexOf(id) !== index);
  if (repeated !== undefined) return fail(`--task ${repeated} is given twice`);
  const grounds = parseFindingGrounds(taskIds, repeatable["--finding"], repeatable["--no-finding"]);
  if (!grounds.ok) return fail(grounds.error);
  if (reason === undefined || reason.length === 0) return fail("--reason must say why the Task must be re-implemented");
  if (reason.length > MAX_TASK_REOPENING_REASON_LENGTH) {
    return fail(`--reason is longer than ${MAX_TASK_REOPENING_REASON_LENGTH} characters`);
  }
  return freeze({ ok: true as const, value: freeze({ wave: Number(wave), taskIds, reason, grounds: grounds.value, ...scoped.value }) });
}

/** The Distill Tasks an audit says the engine swept back; none when it records none. */
export const sweptDistillTaskIdsOf = (audit: Pick<TaskReopeningAudit, "sweptDistillTaskIds">): readonly TaskId[] =>
  audit.sweptDistillTaskIds ?? [];

/**
 * Whether `audit` reopened what `request` names: every named Task, and beyond
 * them only the Tasks the audit records as swept, which no request has to
 * name. The audit is the record of what the operator named; the roster is not
 * consulted.
 */
const reopenedWhatRequestNames = (audit: TaskReopeningAudit, request: TaskReopeningRequest): boolean => {
  const swept = sweptDistillTaskIdsOf(audit);
  return request.taskIds.every((id) => audit.reopenedTaskIds.includes(id)) &&
    audit.reopenedTaskIds.every((id) => request.taskIds.includes(id) || swept.includes(id));
};

/** Every target still sits in protected revalidation, awaiting its fresh settlement. */
const awaitingReimplementation = (task: Task | undefined): boolean =>
  task?.status === "pending" && task.revalidation_required === true;

/**
 * The last committed audit when it reopened this request's Wave and Tasks and
 * every one of them still awaits re-implementation: the request repeats it.
 */
function repeatedAudit(graph: TaskGraph, request: TaskReopeningRequest): TaskReopeningAudit | undefined {
  const last = (graph.task_reopening_history ?? []).at(-1);
  if (last === undefined || last.wave !== request.wave || !reopenedWhatRequestNames(last, request)) return undefined;
  return last.reopenedTaskIds.every((id) => awaitingReimplementation(graph.tasks.find((task) => task.id === id)))
    ? last
    : undefined;
}

const findingNames = (findings: readonly ReopenedFinding[] = []): string =>
  findings.length === 0 ? "no named Finding" : findings.map(reopenedFindingName).join(", ");

/**
 * A repeat answered before any precondition: the same reason, `--needs` and
 * named Findings replay it, while other `--needs` or other Findings conflict
 * with it. A repeat with another reason alone falls through to the ordinary
 * refusals (null: nothing to say here), as before `--needs` existed.
 */
function repeatOutcome(
  graph: TaskGraph,
  request: TaskReopeningRequest,
): DomainResult<TaskReopening, TaskReopeningRefusal> | null {
  const repeated = repeatedAudit(graph, request);
  if (repeated === undefined) return null;
  const recorded = reopeningNeedsOf(repeated);
  if (recorded !== request.needs) {
    return refuse("needs-conflict", `${repeated.reopenedTaskIds.join(", ")} already await the reopening that named ` +
      `--needs ${recorded}; a reopening names one scope, so ${request.needs === "implementation"
        ? "widen a pending Task's with helper orchestration rescope-reopening --needs implementation"
        : `let that attempt settle (or escalate) before reopening for ${request.needs}`}`);
  }
  const requested = namedFindings(request.grounds);
  if (!sameReopenedFindings(repeated.findings ?? [], requested)) {
    return refuse("findings-conflict", `${repeated.reopenedTaskIds.join(", ")} already await the reopening for ` +
      `${findingNames(repeated.findings)}, and this request is for ${findingNames(requested)}; the Findings of a pending reopening do not ` +
      "change, so let that attempt settle (or escalate) before reopening again");
  }
  return repeated.reason === request.reason
    ? freeze({ ok: true as const, value: freeze({ kind: "already-reopened" as const, audit: repeated }) })
    : null;
}

/** The shared Wave-reopening refusal, in this operation's words. */
const waveReopeningRefusal = (refusal: WaveReopeningRefusal): DomainResult<never, TaskReopeningRefusal> =>
  match(refusal)
    .with({ kind: "not-executing" }, ({ phase }) =>
      refuse("not-executing", `reopening a Task requires the execute Phase (current: ${phase})`))
    .with({ kind: "live-wave-gate" }, ({ runId, wave }) =>
      refuse("live-wave-gate", `Wave Gate run ${runId} owns Wave ${wave}'s verification; ` +
        "abandon it with helper orchestration abandon, then retry"))
    .with({ kind: "implementation-active" }, ({ holders }) =>
      refuse("implementation-active", `implementation reservations are active: ${holders.join(", ")}`))
    .exhaustive();

/** Task Reopening's own refusals over the reopenable Wave, after the shared precondition, or null. */
function waveRefusal(reopenable: ReopenableWave, request: TaskReopeningRequest): DomainResult<never, TaskReopeningRefusal> | null {
  const { graph, wave } = reopenable;
  if (wave !== request.wave) return refuse("wrong-wave", `Wave ${request.wave} is not the active Wave ${wave}`);
  if ((graph.wave_gate_history ?? []).some((entry) => entry.wave === wave)) {
    return refuse("wave-completed", `Wave ${wave} has completed; reopen the completed Wave instead (helper reopen-completed-wave)`);
  }
  const outcome = graph.active_wave_gate?.terminalOutcome;
  if (outcome?.kind === "terminal-abandoned" && outcome.supersededBy !== null) {
    return refuse("successor-named", `abandoned Wave Gate run ${reopenable.abandonedRunId} names successor ` +
      `${outcome.supersededBy}; reopening would orphan that successor's authority, so start it ` +
      "(or abandon it naming no successor) first");
  }
  return null;
}

/**
 * The refusal for a reopening that would fix an advisory against its default,
 * or null. In a later review round advisories default to `deferred`
 * (ADR-0190), and only a `fixed` that stands (`fixStands`), which quotes the
 * operator, says otherwise. A critical is never deferred.
 */
function unrecordedFixRefusal(graph: TaskGraph, wave: number, named: readonly ReopenedFinding[]): DomainResult<never, TaskReopeningRefusal> | null {
  const standard = advisoryDefault(graph, wave);
  if (standard.kind === "decide-each") return null;
  const severityOf = ({ taskId, findingId }: ReopenedFinding) =>
    graph.tasks.find(({ id }) => id === taskId)?.findings?.find(({ id }) => id === findingId)?.severity;
  const unrecorded = named.filter((finding) =>
    severityOf(finding) === "advisory" && !fixStands(graph, standard, reopenedFindingName(finding)));
  return unrecorded.length === 0 ? null : refuse("advisory-fix-unrecorded", `${deferredBecause(standard)}, ` +
    `and ${findingNames(unrecorded)} ${unrecorded.length === 1 ? "has" : "have"} no fixed decision of this round that quotes the operator; ` +
    "defer each one, or record it fixed with the operator's quoted word (helper orchestration disposition) and reopen again");
}

/** The first target that cannot be reopened, in request order, or null. */
function targetRefusal(graph: TaskGraph, request: TaskReopeningRequest): DomainResult<never, TaskReopeningRefusal> | null {
  for (const id of request.taskIds) {
    const task = graph.tasks.find((candidate) => candidate.id === id);
    if (task === undefined) return refuse("unknown-task", `${id} is not a Task of this TaskGraph`);
    if (task.wave !== request.wave) {
      return refuse("foreign-task", `${id} belongs to Wave ${task.wave}, not the active Wave ${request.wave}`);
    }
    if (task.status !== "implemented") {
      return refuse("not-implemented", `${id} is ${task.status}; only an implemented Task is reopened ` +
        "(a pending Task is already owed a dispatch)");
    }
    const derivation = deriveTaskImplementationDispatch(task, graph.export_bindings);
    if (derivation.kind !== "dispatch") {
      const why = derivation.kind === "escalated"
        ? `its lineage reached terminal escalation ${derivation.receiptId}; remediate it first (helper orchestration remediate)`
        : `its implementation lineage cannot derive a dispatch (${derivation.kind})`;
      return refuse("lineage-not-dispatchable", `${id} cannot be re-dispatched: ${why}`);
    }
  }
  return null;
}

/**
 * Each named Task's tests-only scope under `--needs tests` (ADR-0093), or the
 * first target, in request order, whose Proof could not be tests-only:
 * a Distill Task (its Proof is `behaviour-preserved`), an Acceptance Contract
 * writer (its tests stay red by contract), a TaskGraph with no frozen
 * Test-File Classification, or a `file_list` with no test file. A policy that
 * waives regression is no refusal (ADR-0106): its tests-only Proof owes
 * `test-files-pass`, a passing run of the scope's test files, instead. Swept
 * Distill Tasks take no scope: they are dispatched again as distill passes.
 * Each scope names the audit this reopening appends, at the end of
 * `task_reopening_history`.
 */
function testsOnlyScopes(graph: TaskGraph, request: TaskReopeningRequest): DomainResult<ReopenScopes, TaskReopeningRefusal> {
  const writers = redThenGreenScope(graph.verification_manifest, graph.acceptance_contracts ?? []);
  const reopening = (graph.task_reopening_history ?? []).length;
  const scopes = new Map<string, ReopenScope>();
  for (const id of request.taskIds) {
    const task = graph.tasks.find((candidate) => candidate.id === id);
    if (task === undefined) return refuse("unknown-task", `${id} is not a Task of this TaskGraph`);
    if (isDistillTask(task)) {
      return refuse("tests-only-distill-task", `${id} is a Distill Task; its pass preserves behaviour and adds no tests, so reopen it without --needs tests`);
    }
    const contract = writtenContract(writers, id);
    if (contract !== undefined) {
      return refuse("tests-only-contract-task", `${id} writes Acceptance Contract ${contract}, whose tests stay red by contract; reopen it without --needs tests`);
    }
    const scope = classifyTestsOnlyScope(task.file_list ?? [], graph.verification_manifest, reopening, declaredAsGone(task));
    if (!scope.ok) {
      return scope.error.kind === "classification-unfrozen"
        ? refuse("tests-only-unclassified", "this TaskGraph froze no Test-File Classification, so a tests-only Proof cannot tell test files from implementation files; reopen without --needs tests")
        : refuse("tests-only-no-test-files", `${id}'s file_list names no test file; add one first (helper orchestration rescope-task after a full reopening) or reopen without --needs tests`);
    }
    scopes.set(id, scope.value);
  }
  return freeze({ ok: true as const, value: scopes });
}

/**
 * Each named Task's comments-only scope under `--needs comments` (ADR-0149),
 * from what the shell observed of its Review Basis and worktree, or the first
 * target, in request order, that cannot take one (`commentsOnlyTargetScope`).
 * Each scope names the audit this reopening appends.
 */
function commentsOnlyScopes(
  graph: TaskGraph,
  request: TaskReopeningRequest,
  observed: CommentScopeObservations,
): DomainResult<ReopenScopes, TaskReopeningRefusal> {
  const reopening = (graph.task_reopening_history ?? []).length;
  const scopes = new Map<string, ReopenScope>();
  for (const id of request.taskIds) {
    const task = graph.tasks.find((candidate) => candidate.id === id);
    if (task === undefined) return refuse("unknown-task", `${id} is not a Task of this TaskGraph`);
    const scope = commentsOnlyTargetScope(graph, task, reopening, observed.get(id), "reopen it without --needs comments");
    if (!scope.ok) return scope;
    scopes.set(id, scope.value);
  }
  return freeze({ ok: true as const, value: scopes });
}

/**
 * Each named Task's refactor scope under `--needs refactor` (ADR-0151), or the
 * first target, in request order, that cannot take one
 * (`refactorTargetScope`). Each scope names the audit this reopening appends.
 */
function refactorScopes(graph: TaskGraph, request: TaskReopeningRequest): DomainResult<ReopenScopes, TaskReopeningRefusal> {
  const reopening = (graph.task_reopening_history ?? []).length;
  const scopes = new Map<string, ReopenScope>();
  for (const id of request.taskIds) {
    const task = graph.tasks.find((candidate) => candidate.id === id);
    if (task === undefined) return refuse("unknown-task", `${id} is not a Task of this TaskGraph`);
    const scope = refactorTargetScope(graph, task, reopening, "reopen it without --needs refactor");
    if (!scope.ok) return scope;
    scopes.set(id, scope.value);
  }
  return freeze({ ok: true as const, value: scopes });
}

/** The scope each named Task returns under, by what the request needs. */
function reopenScopes(
  graph: TaskGraph,
  request: TaskReopeningRequest,
  observed: CommentScopeObservations,
): DomainResult<ReopenScopes, TaskReopeningRefusal> {
  switch (request.needs) {
    case "implementation": return freeze({ ok: true as const, value: NO_REOPEN_SCOPES });
    case "tests": return testsOnlyScopes(graph, request);
    case "comments": return commentsOnlyScopes(graph, request, observed);
    case "refactor": return refactorScopes(graph, request);
    default: {
      const unreachable: never = request;
      return unreachable;
    }
  }
}

/**
 * Reopen implemented Tasks of the active Wave for re-implementation, or
 * refuse with the exact precondition that failed: the shared Wave-reopening
 * precondition (`reopenableWave`), then this operation's own Wave and target
 * checks, then whether its named Tasks' open Findings are answered (ADR-0176)
 * and each named advisory may be fixed in this review round (ADR-0190), then, under a scoped `--needs`, whether each named Task's Proof can be
 * scoped so. `observed` is what the shell read of each target's Review Basis
 * and worktree, for `--needs comments` only. Replaying a committed reopening
 * whose Tasks still await re-implementation changes nothing, and is answered
 * first: a re-dispatched reopened Task holds a reservation the precondition
 * would refuse. A repeat naming other `--needs` or other Findings is refused
 * just as early.
 *
 * Under a scoped `--needs` the transition returns each named Task under its
 * scope, with the pending Proof that scope derives, in one rewrite (ADR-0093,
 * ADR-0149, ADR-0151); the audit records the needs.
 */
export function reopenImplementedTasks(
  graph: TaskGraph,
  request: TaskReopeningRequest,
  observed: CommentScopeObservations = NO_COMMENT_SCOPE_OBSERVATIONS,
): DomainResult<TaskReopening, TaskReopeningRefusal> {
  const repeat = repeatOutcome(graph, request);
  if (repeat !== null) return repeat;
  const reopenable = reopenableWave(graph);
  if (!reopenable.ok) return waveReopeningRefusal(reopenable.error);
  const refusal = waveRefusal(reopenable.value, request) ?? targetRefusal(graph, request);
  if (refusal !== null) return refusal;
  const findings = judgeFindingGrounds(graph.tasks.filter(({ id }) => request.taskIds.some((named) => named === id)), request.grounds);
  if (!findings.ok) return findings;
  const unrecorded = unrecordedFixRefusal(graph, request.wave, findings.value);
  if (unrecorded !== null) return unrecorded;
  const scopes = reopenScopes(graph, request, observed);
  if (!scopes.ok) return scopes;

  const reopened = returnWaveTasksToRevalidation(reopenable.value, request.taskIds, scopes.value);
  // The audited ids are every Task the transition returned, named and swept,
  // in TaskGraph order, so one reopening has one canonical audit whatever
  // order the operator named. The transition returns none only when no named
  // id is a Task of the roster, which `targetRefusal` has already refused in
  // these words; the branch is the narrowing the type needs, not a second rule.
  const reopenedIds = reopenedTaskIdsOf(reopened.returned);
  if (reopenedIds === null) return refuse("unknown-task", `${request.taskIds[0]} is not a Task of this TaskGraph`);
  const named = nonEmpty(findings.value);
  const dispositionsSeen = dispositionCountOf(graph.advisory_dispositions);
  const specCheckCritical = waveHasBlockCause([], graph.spec_check, request.wave);
  const audit: TaskReopeningAudit = freeze({
    schemaVersion: 1,
    kind: "implemented-tasks-reopened",
    wave: request.wave,
    ...reopenedIds,
    reason: request.reason,
    abandonedRunId: reopenable.value.abandonedRunId,
    ...(request.needs === "implementation" ? {} : { needs: request.needs }),
    ...(named === null ? {} : { findings: named, ...(dispositionsSeen === null ? {} : { dispositionsSeen }) }),
    ...(specCheckCritical ? { specCheckCritical } : {}),
  });
  return freeze({
    ok: true as const,
    value: freeze({
      kind: "reopened" as const,
      graph: { ...reopened.graph, task_reopening_history: Object.freeze([...(graph.task_reopening_history ?? []), audit]) },
      audit,
    }),
  });
}
