/**
 * A plan edit keeps every Removal's references in scope (loom#365, loom#373,
 * ADR-0143, ADR-0145).
 *
 * Decompose Admission judges a roster's Removals before population
 * (`removalProblems`). A plan edit changes the stored graph afterwards:
 * `rescope-task` declares a deletion (`--delete-file`) or takes a path off a
 * Task (`--remove-file`), and `withdraw-task` drops a Task whose files a
 * dependent's scope held. Each edit is judged by the same rule over the same
 * read, on the graph it would write. Three things differ from admission, all
 * because a stored graph is not new:
 *
 * - **A dependency that ran answers nothing** (loom#373). Its stored status
 *   records that it ran (implemented, completed, failed), so its `file_list`
 *   is final: a removal declared after it ran cannot travel with its files.
 *   Every Task of a decomposition is pending, so admission never meets one.
 *   An edit does not change a kept Task's status (only a pending Task is
 *   re-scoped), so the graphs before and after read every Task's progress
 *   alike, and a reference a ran dependency already left out is the graph's,
 *   not the edit's (below).
 * - **Only what the edit introduces is refused.** A stored graph may already
 *   leave a reference out of scope: it was populated before this rule, or the
 *   repository moved under it. That is not the edit's defect, so no stored
 *   graph is refused retroactively and an unrelated edit is never blocked by
 *   it.
 * - **An edit that cannot introduce a problem reads nothing.** Every removal
 *   it leaves was already declared by the same Task, judged in a scope that
 *   only grew: `add-task`, `rescope-task --add-file`, a new dependency. A
 *   scope shrinks when a path leaves a `file_list`, a Task leaves the roster,
 *   or a deleting Task's Wave moves after a holder's (`judgedRemovals`), and
 *   each is judged.
 *
 * A stored Task's only removals are its Declared Deletions: `removed_symbols`
 * is a decompose-time answer that population does not store (ADR-0133).
 *
 * Pure module: no I/O, no clock, no randomness.
 */

import { match, P } from "ts-pattern";
import { declaredDeletions } from "./declared-deletions";
import { unreadImportNotices } from "./file-reference";
import { nonEmpty } from "./orchestration-contract/identity";
import {
  fileRemovals,
  judgedRemovals,
  readScopeCovers,
  readsNothing,
  removalProblems,
  removalReadScope,
  renderRemovalProblem,
  sameRemoval,
  unreadRemovalImports,
  type JudgedRemoval,
  type RemovalProblem,
  type RemovalReadScope,
  type RemovalSources,
  type RemovalTaskView,
  type TaskProgress,
} from "./removals";
import type { TaskGraph, TaskStatus } from "../types";

/** Why a plan edit is refused for its Removals, as the operator reads it. */
export type PlanEditRemovalRefusal = Readonly<{
  /** The edit leaves a reference out of scope that the graph before it did not; or the read no longer covers the locked graph. */
  kind: "references-out-of-scope" | "removal-read-stale";
  message: string;
}>;

/**
 * Whether a stored Task can still change its files: only a pending one can.
 * Waiting, in flight or escalated, a pending Task still has a run ahead;
 * implemented, completed or failed, it already ran (loom#373).
 */
const progressOf = (status: TaskStatus): TaskProgress =>
  match(status)
    .with("pending", (): TaskProgress => "pending")
    .with(P.union("implemented", "completed", "failed"), (): TaskProgress => "ran")
    .exhaustive();

/** A stored graph's Tasks as the rule reads them: each Task's Declared Deletions are its removals, its status its progress. */
const storedRoster = (graph: TaskGraph): readonly RemovalTaskView[] =>
  graph.tasks.map((task) => ({
    id: task.id,
    wave: task.wave,
    progress: progressOf(task.status),
    dependsOn: task.depends_on,
    fileList: task.file_list ?? [],
    removals: fileRemovals(declaredDeletions(task)),
  }));

const within = (smaller: ReadonlySet<string>, larger: ReadonlySet<string>): boolean => [...smaller].every((path) => larger.has(path));

/** The removals of `after` an edit can have orphaned a reference of: new to their Task, or judged in a scope that lost a path. */
function exposedRemovals(before: TaskGraph, after: TaskGraph): readonly JudgedRemoval[] {
  const prior = judgedRemovals(storedRoster(before));
  return judgedRemovals(storedRoster(after)).filter((judged) => !prior.some((earlier) =>
    earlier.taskId === judged.taskId && sameRemoval(earlier.removal, judged.removal) && within(earlier.scope, judged.scope)));
}

/** The read a plan edit from `before` to `after` owes: nothing when it exposes no removal, otherwise what both graphs' removals name. */
export function planEditReadScope(before: TaskGraph, after: TaskGraph): RemovalReadScope {
  return exposedRemovals(before, after).length === 0
    ? removalReadScope([])
    : removalReadScope([...storedRoster(before), ...storedRoster(after)]);
}

const waivedOf = (problem: RemovalProblem): string | null => ("waived" in problem ? problem.waived : null);

/** Whether two problems are about the same thing: one kind, one Task, one removal, one waiver. */
const sameSubject = (left: RemovalProblem, right: RemovalProblem): boolean =>
  left.kind === right.kind && left.taskId === right.taskId && sameRemoval(left.removal, right.removal) && waivedOf(left) === waivedOf(right);

/** What of `problem` the graph before the edit did not already have: the references newly out of scope, or the whole problem. */
function introduced(problem: RemovalProblem, prior: readonly RemovalProblem[]): readonly RemovalProblem[] {
  const earlier = prior.filter((candidate) => sameSubject(candidate, problem));
  if (problem.kind !== "references-out-of-scope") return earlier.length === 0 ? [problem] : [];
  const known = new Set(earlier.flatMap((candidate) => (candidate.kind === "references-out-of-scope" ? candidate.references : [])));
  const fresh = nonEmpty(problem.references.filter((reference) => !known.has(reference)));
  return fresh === null ? [] : [{ ...problem, references: fresh }];
}

/**
 * What a plan edit's Removals come to: a refusal, or an admission with what
 * the operator is told beside it, the imports its read could not resolve
 * (`unreadImportNotices`). One value, so no caller admits and stays silent.
 */
export type PlanEditRemovalJudgement =
  | Readonly<{ kind: "refused"; refusal: PlanEditRemovalRefusal }>
  | Readonly<{ kind: "admitted"; notices: readonly string[] }>;

const refused = (kind: PlanEditRemovalRefusal["kind"], message: string): PlanEditRemovalJudgement =>
  ({ kind: "refused", refusal: { kind, message } });

/**
 * Judge a plan edit from `before` to `after` over `sources`. Refused: one that
 * leaves a reference of a Removal out of scope which `before` did not, or one
 * whose read does not cover what the edit owes (the graph changed between the
 * read and the lock). An edit that owes no read is admitted without a notice.
 */
export function judgePlanEditRemovals(before: TaskGraph, after: TaskGraph, sources: RemovalSources): PlanEditRemovalJudgement {
  const needed = planEditReadScope(before, after);
  if (readsNothing(needed)) return { kind: "admitted", notices: [] };
  if (!readScopeCovers(sources.scope, needed)) {
    return refused(
      "removal-read-stale",
      "the TaskGraph gained a Declared Deletion while the repository was read for it, so the read does not cover the edit; retry",
    );
  }
  const roster = storedRoster(after);
  const prior = removalProblems(storedRoster(before), sources);
  const problems = nonEmpty(removalProblems(roster, sources).flatMap((problem) => introduced(problem, prior)));
  return problems === null
    ? { kind: "admitted", notices: unreadImportNotices(unreadRemovalImports(roster, sources)) }
    : refused("references-out-of-scope", `the edit would leave a Removal's references out of scope: ${problems.map(renderRemovalProblem).join("; ")}`);
}
