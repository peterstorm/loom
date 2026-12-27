/**
 * Which review round a Wave is in, and what that makes of its advisories
 * (ADR-0190, loom#256): the Wave Gate's half of the stop rule ADR-0157 and
 * ADR-0160 give standalone Fix Rounds. A fix invites the next remark, so a
 * Wave whose every round fixes its advisories does not converge.
 *
 * - The first round whose Findings were acted on fixes what it likes.
 * - In every later round with no critical open, an advisory defaults to
 *   `deferred`, and only a `fixed` that quotes the operator stands against it.
 * - With a critical open the Wave owes another round anyway, so advisories
 *   are decided freely.
 *
 * A round is read from what the graph already records: a reopening retires the
 * abandoned run it acts on, and names the Findings it is for (ADR-0176). This
 * module owns the rule and its words; the disposition operation, `reopen-task`,
 * the implementation brief and the approval refusal ask it. Pure.
 */

import { dispositionIdentity } from "./advisory-disposition-wire";
import { waveHasBlockCause } from "./wave-gate-model";
import type { TaskGraph, TaskReopeningAudit } from "../types";

/** What an advisory of a Wave defaults to. */
export type AdvisoryDefault =
  /** The operator decides each one, with no default. */
  | Readonly<{ kind: "decide-each" }>
  /**
   * `deferred`, in review round `round` of Wave `wave`. `decidedFrom` is how
   * many `advisory_dispositions` the earlier rounds' reopenings had seen: a
   * record before that position was acted on, and is spent.
   */
  | Readonly<{ kind: "deferred"; wave: number; round: number; decidedFrom: number }>;

/** What a round is read from. */
export type RoundRecords =
  Pick<TaskGraph, "tasks" | "spec_check" | "active_wave_gate" | "advisory_dispositions" | "task_reopening_history">;

const freeze = Object.freeze;
const DECIDE_EACH: AdvisoryDefault = freeze({ kind: "decide-each" });

/** One round's reopenings: they act on one gate run, which only the first of them retires. */
type RoundReopenings = readonly TaskReopeningAudit[];

/** Wave `wave`'s reopenings, by the round they acted on, oldest first. */
function reopeningsByRound(graph: RoundRecords, wave: number): readonly RoundReopenings[] {
  const rounds: TaskReopeningAudit[][] = [];
  for (const audit of (graph.task_reopening_history ?? []).filter((candidate) => candidate.wave === wave)) {
    const current = rounds.at(-1);
    if (current === undefined || audit.abandonedRunId !== null) rounds.push([audit]);
    else current.push(audit);
  }
  return rounds;
}

/**
 * What Wave `wave`'s advisories default to now. An earlier round counts when
 * one of its reopenings named a Finding, so a first run abandoned over a
 * rejected suite, whose reopening has no Finding to name, spends none. While
 * no gate is registered the last reopenings are still this round's own: the
 * operator may reopen its Tasks one command at a time. The first of them
 * cleared the spec-check, so a critical it held is read from their audits.
 */
export function advisoryDefault(graph: RoundRecords, wave: number): AdvisoryDefault {
  const rounds = reopeningsByRound(graph, wave);
  const [earlier, own] = graph.active_wave_gate === undefined ? [rounds.slice(0, -1), rounds.at(-1) ?? []] : [rounds, []];
  const spent = earlier.filter((round) => round.some(({ findings }) => findings !== undefined));
  const critical = waveHasBlockCause(graph.tasks, graph.spec_check, wave) || own.some(({ specCheckCritical }) => specCheckCritical === true);
  if (spent.length === 0 || critical) return DECIDE_EACH;
  return freeze({
    kind: "deferred",
    wave,
    round: spent.length + 1,
    decidedFrom: Math.max(...spent.flat().map(({ dispositionsSeen }) => dispositionsSeen ?? 0)),
  });
}

/** Why advisories default to `deferred`, as every refusal says it. */
export const deferredBecause = ({ wave, round }: Extract<AdvisoryDefault, { kind: "deferred" }>): string =>
  `this is review round ${round} of Wave ${wave} and no critical is open, so advisories default to deferred`;

/**
 * Whether the latest decision on `identity` is a `fixed` that stands under
 * `standard`: any one where the operator decides each, else one no earlier
 * round acted on that quotes the operator.
 */
export function fixStands(graph: Pick<TaskGraph, "advisory_dispositions">, standard: AdvisoryDefault, identity: string): boolean {
  const from = standard.kind === "deferred" ? standard.decidedFrom : 0;
  const latest = (graph.advisory_dispositions ?? []).slice(from).findLast((record) => dispositionIdentity(record) === identity);
  if (latest?.decision !== "fixed") return false;
  return standard.kind === "decide-each" || (latest.schemaVersion === 2 && latest.instruction !== undefined);
}
