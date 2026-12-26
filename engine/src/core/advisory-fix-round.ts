/**
 * Which review round a Wave is in, and what that makes of its advisories
 * (ADR-0190, loom#256): the Wave Gate's half of the stop rule ADR-0157 and
 * ADR-0160 give standalone Fix Rounds. A fix invites the next remark, so a
 * Wave whose every round fixes its advisories does not converge.
 *
 * - The first round whose Findings were acted on fixes what it likes.
 * - In every later round with no critical open, an advisory defaults to
 *   `deferred`: a new `fixed` decision needs the operator's quoted word, and
 *   one request may defer everything still open (`remainingDeferrals`).
 * - With a critical open the Wave owes another round anyway, so advisories
 *   are decided freely.
 *
 * A round is read from what the graph already records: a reopening retires the
 * abandoned run it acts on, and names the Findings it is for (ADR-0176).
 * Pure.
 */

import { openAdvisories, type DecisionRecords, type WaveAdvisory } from "./advisory-disposition";
import { dispositionIdentity } from "./advisory-disposition-wire";
import type { DeferralTarget } from "./advisory-disposition-shape";
import { parseTaskId } from "./task-id";
import type { TaskGraph, TaskReopeningAudit } from "../types";

/** What an advisory of the active Wave defaults to. */
export type AdvisoryDefault =
  /** The operator decides each one, with no default. */
  | Readonly<{ kind: "decide-each" }>
  /**
   * `deferred`, in review round `round` of the Wave. `decidedFrom` is how many
   * `advisory_dispositions` the earlier rounds left behind: only a record from
   * that position on was decided in this round.
   */
  | Readonly<{ kind: "deferred"; round: number; decidedFrom: number }>;

type RoundGraph = Pick<TaskGraph, "tasks" | "spec_check" | "active_wave_gate"> & DecisionRecords;

const freeze = Object.freeze;
const DECIDE_EACH: AdvisoryDefault = freeze({ kind: "decide-each" });

/** One round's reopenings: they act on one gate run, which only the first of them retires. */
type RoundReopenings = readonly TaskReopeningAudit[];

/** Wave `wave`'s reopenings, by the round they acted on, oldest first. */
function reopeningsByRound(graph: DecisionRecords, wave: number): readonly RoundReopenings[] {
  const rounds: TaskReopeningAudit[][] = [];
  for (const audit of (graph.task_reopening_history ?? []).filter((candidate) => candidate.wave === wave)) {
    const current = rounds.at(-1);
    if (current === undefined || audit.abandonedRunId !== null) rounds.push([audit]);
    else current.push(audit);
  }
  return rounds;
}

const hasOpenCritical = ({ tasks, spec_check: specCheck }: RoundGraph, wave: number): boolean =>
  tasks.some((task) => task.wave === wave && (task.critical_findings ?? []).some((claim) => claim.trim() !== "")) ||
  (specCheck?.wave === wave && (specCheck.critical_count ?? 0) > 0);

/**
 * What Wave `wave`'s advisories default to now. A round counts once a
 * reopening named a Finding of it, so a run abandoned before its reviews (a
 * rejected suite) spends none. While no gate is registered the last
 * reopenings are still this round's own: the operator may reopen its Tasks
 * one command at a time.
 */
export function advisoryDefault(graph: RoundGraph, wave: number): AdvisoryDefault {
  const rounds = reopeningsByRound(graph, wave);
  const earlier = graph.active_wave_gate === undefined ? rounds.slice(0, -1) : rounds;
  const spent = earlier.filter((round) => round.some(({ findings }) => findings !== undefined));
  if (spent.length === 0 || hasOpenCritical(graph, wave)) return DECIDE_EACH;
  return freeze({
    kind: "deferred",
    round: spent.length + 1,
    decidedFrom: Math.max(...spent.flat().map(({ dispositionsSeen }) => dispositionsSeen ?? 0)),
  });
}

/** Whether the latest decision on `identity` is a `fixed` recorded from position `decidedFrom` on. */
export function fixedSince(graph: DecisionRecords, identity: string, decidedFrom: number): boolean {
  return (graph.advisory_dispositions ?? []).slice(decidedFrom)
    .findLast((record) => dispositionIdentity(record) === identity)?.decision === "fixed";
}

/** The file `advisory` names, when its deferral can reach a Task: a legacy claim has no stored Finding to route. */
const routableFile = (advisory: WaveAdvisory): string | null => (advisory.subject.kind === "legacy-claim" ? null : advisory.file);

/**
 * Where the default sends `advisory`: the first pending Task of a later Wave
 * whose `file_list` holds the file it names, else past the run.
 */
export function defaultDeferralTarget(graph: Pick<TaskGraph, "tasks">, wave: number, advisory: WaveAdvisory): DeferralTarget {
  const file = routableFile(advisory);
  const owners = file === null ? [] : graph.tasks
    .filter((task) => task.wave > wave && task.status === "pending" && (task.file_list ?? []).includes(file))
    .sort((left, right) => left.wave - right.wave);
  const owner = parseTaskId(owners[0]?.id);
  return owner.ok ? freeze({ kind: "task", taskId: owner.value }) : freeze({ kind: "after-run" });
}

/** An advisory the default defers, and to whom. */
export type DefaultDeferral = Readonly<{ identity: string; target: DeferralTarget }>;

/** Every advisory still open in Wave `wave` but those in `decided`, each with its default target. */
export function remainingDeferrals(graph: RoundGraph, wave: number, decided: ReadonlySet<string>): readonly DefaultDeferral[] {
  return freeze(openAdvisories(graph, wave)
    .filter(({ advisory }) => !decided.has(advisory.identity))
    .map(({ advisory }) => freeze({ identity: advisory.identity, target: defaultDeferralTarget(graph, wave, advisory) })));
}
