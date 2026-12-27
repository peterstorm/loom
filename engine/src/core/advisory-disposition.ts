/**
 * Advisory dispositions (loom#213 Cause 4, ADR-0090, ADR-0131): what the
 * operator decided about each advisory a Wave Gate raised, recorded on the
 * TaskGraph so it outlives the gate run that raised it.
 *
 * - `fixed`: the operator is fixing it. It closes nothing: reviewers keep
 *   re-assessing the advisory until its owner resolves it.
 * - `deferred` to a pending Task of a later Wave or past the run, and
 *   `dismissed`, each with a reason: a Finding is not reissued to reviewers
 *   while the region it was decided over holds (`issuedPriorFindings`).
 *
 * The list is append-only; the latest record for an advisory is its standing
 * decision, until a reopening names the advisory as what it is for (ADR-0176):
 * that ends a deferral or dismissal recorded before it
 * (`standingDispositions`, which every reader of a decision asks). The record's constructor, parser and identities are in
 * `advisory-disposition-wire.ts`, the region a decision covers in
 * `advisory-anchor.ts`. This module derives what the records mean:
 * `waveAdvisories` is the one derivation of the advisories a Wave Gate decides
 * (its Tasks' own, the deferrals routed to its Tasks, and its spec-check HIGH
 * lines), and `openAdvisories` the one rule of which still lack a closing
 * decision: the decision request, the approval gate and the operation all
 * read both. Pure.
 */

import { match } from "ts-pattern";
import { decisionAnchorHolds } from "./advisory-anchor";
import type {
  AdvisoryDisposition,
  AdvisoryRef,
  CurrentAdvisoryDisposition,
  FindingAdvisoryRef,
  SpecCheckHighRef,
} from "./advisory-disposition-shape";
import { advisoryIdentity, dispositionIdentity, findingRef } from "./advisory-disposition-wire";
import { advisoryDefault, fixStands, type RoundRecords } from "./advisory-fix-round";
import { parseFindingId } from "./findings";
import { openReportsHandedTo, type HandedReport, type ProblemReportLog } from "./problem-report-holds";
import type { ReviewedArtifact } from "./reviewed-workspace";
import { parseTaskId, type TaskId } from "./task-id";
import type { Finding, Task, TaskGraph } from "../types";

const freeze = Object.freeze;

// --- Standing decisions ----------------------------------------------------

/** The two records a standing decision is read from: what was decided, and what was reopened since. */
export type DecisionRecords = Pick<TaskGraph, "advisory_dispositions" | "task_reopening_history">;

export type StandingDispositions = Readonly<{
  /** The latest disposition of each advisory that still stands, by identity. */
  latest: ReadonlyMap<string, AdvisoryDisposition>;
  /** The Findings a reopening named (ADR-0176), by identity: each takes only a decision of its own, never another Finding's. */
  reopenedFor: ReadonlySet<string>;
}>;

/**
 * The standing disposition of each advisory: its latest record, unless that is
 * a deferral or dismissal recorded before a reopening named the advisory as
 * what it is for (ADR-0176). The reopening ended that decision: the advisory
 * is undecided until its owner resolves it or the operator decides it again.
 * `counts` leaves records out of the reading.
 */
export function standingDispositions(
  graph: DecisionRecords,
  counts: (record: AdvisoryDisposition) => boolean = () => true,
): StandingDispositions {
  const namedAfter = new Map((graph.task_reopening_history ?? []).flatMap(({ findings, dispositionsSeen }) =>
    (findings ?? []).map(({ taskId, findingId }) => [advisoryIdentity(findingRef(taskId, findingId)), dispositionsSeen ?? 0] as const)));
  const latest = new Map<string, AdvisoryDisposition>();
  for (const [position, record] of (graph.advisory_dispositions ?? []).entries()) {
    if (!counts(record)) continue;
    const identity = dispositionIdentity(record);
    const ended = record.decision !== "fixed" && position < (namedAfter.get(identity) ?? 0);
    if (ended) latest.delete(identity);
    else latest.set(identity, record);
  }
  return freeze({ latest, reopenedFor: new Set(namedAfter.keys()) });
}

const normalizedClaim = (claim: string): string => claim.trim().replace(/\s+/gu, " ");

/**
 * The decision that governs `finding`, an advisory of `task` (ADR-0131): its
 * own standing record, else the standing deferral or dismissal of another
 * advisory of the same Task with the same file and claim, which a re-raised
 * Finding takes. Undefined when neither exists, and when the only one is
 * another's while a reopening named `finding` itself (ADR-0176).
 */
export function effectiveDisposition(
  task: Pick<Task, "id" | "findings">,
  finding: Finding,
  standing: StandingDispositions,
): AdvisoryDisposition | undefined {
  const identity = `${task.id}:${finding.id}`;
  const own = standing.latest.get(identity);
  if (own !== undefined || standing.reopenedFor.has(identity)) return own;
  const claim = normalizedClaim(finding.claim);
  for (const other of task.findings ?? []) {
    if (other.id === finding.id || other.severity !== "advisory" || other.file !== finding.file) continue;
    if (normalizedClaim(other.claim) !== claim) continue;
    const decided = standing.latest.get(`${task.id}:${other.id}`);
    if (decided !== undefined && decided.decision !== "fixed") return decided;
  }
  return undefined;
}

/**
 * The Tasks whose advisories Wave `wave`'s gate counts: every Task of that
 * Wave, in graph order. The decision request, the approval gate and the
 * disposition operation all read this one set (ADR-0090). It needs no gate
 * registration, so the operation reads it alike while the gate is paused and
 * after it is abandoned. While a gate is live the set cannot move: add-task
 * and withdraw-task are refused under a live gate, and the decision's
 * membership check refuses a registration whose Tasks differ from it.
 */
export function advisoryDecisionTasks(graph: Pick<TaskGraph, "tasks">, wave: number): readonly Task[] {
  return freeze(graph.tasks.filter((task) => task.wave === wave));
}

// --- The one advisory derivation -----------------------------------------

/** The deferral record that routes an advisory to a Task. */
export type RoutingDeferral = Extract<CurrentAdvisoryDisposition, { decision: "deferred" }>;
type FindingRoutingDeferral = Extract<RoutingDeferral, { advisory: FindingAdvisoryRef }>;
type SpecCheckRoutingDeferral = Extract<RoutingDeferral, { advisory: SpecCheckHighRef }>;

/**
 * A deferral that routed an advisory to a Task: the record, which names the
 * advisory and its Task, and, for a Finding, that Finding as its source Task
 * still holds it. A spec-check HIGH's claim is its record's reference.
 */
export type InboundDeferral =
  | Readonly<{ kind: "finding"; identity: string; targetTaskId: TaskId; deferral: FindingRoutingDeferral; finding: Finding }>
  | Readonly<{ kind: "spec-check-high"; identity: string; targetTaskId: TaskId; deferral: SpecCheckRoutingDeferral }>;

/** An advisory a Task raised itself: one of its advisory Findings, or a legacy claim of a Task that predates stored Findings. */
export type OwnAdvisory = Readonly<{
  identity: string;
  ref: FindingAdvisoryRef;
  /** The file the advisory names, or null when it names none. */
  file: string | null;
  subject: Readonly<{ kind: "finding"; finding: Finding }> | Readonly<{ kind: "legacy-claim"; claim: string }>;
}>;

/** An advisory an earlier Wave deferred to one of this Wave's Tasks. */
export type InboundAdvisory = Readonly<{
  identity: string;
  ref: AdvisoryRef;
  file: string | null;
  subject: Readonly<{ kind: "inbound"; inbound: InboundDeferral }>;
}>;

/** A HIGH line of the Wave's captured spec-check: its claim is its reference. */
export type SpecCheckHighAdvisory = Readonly<{
  identity: string;
  ref: SpecCheckHighRef;
  file: null;
  subject: Readonly<{ kind: "spec-check-high" }>;
}>;

/**
 * One advisory a Wave Gate's decision request issues (ADR-0090, ADR-0131): an
 * advisory Finding of one of its Tasks, a Task's legacy advisory claim (a Task
 * that predates stored Findings, named `legacy-advisory-<n>`), an advisory an
 * earlier Wave deferred to one of its Tasks, or a HIGH line of its captured
 * spec-check. Each arm pairs its subject with the reference it can have.
 */
export type WaveAdvisory = OwnAdvisory | InboundAdvisory | SpecCheckHighAdvisory;

/**
 * The advisories `tasks` raised themselves, in Task order: stored advisory
 * Findings, else non-blank legacy claims. A stored Finding's id is a parsed
 * `FindingId` and `legacy-advisory-<n>` always parses; a Task id is canonical
 * once the State File parser admits the graph (`tasks[i].id` must match
 * T<n>), so the guards below drop nothing a loaded graph holds.
 */
export function taskAdvisories(
  tasks: readonly Pick<Task, "id" | "findings" | "advisory_findings">[],
): readonly OwnAdvisory[] {
  return freeze(tasks.flatMap((task): readonly OwnAdvisory[] => {
    const taskId = parseTaskId(task.id);
    if (!taskId.ok) return [];
    if (task.findings !== undefined) {
      return task.findings.filter((finding) => finding.severity === "advisory").map((finding) => {
        const ref = findingRef(taskId.value, finding.id);
        return freeze({ identity: advisoryIdentity(ref), ref, file: finding.file, subject: freeze({ kind: "finding" as const, finding }) });
      });
    }
    return (task.advisory_findings ?? []).filter((claim) => claim.trim() !== "").flatMap((claim, index) => {
      const id = parseFindingId(`legacy-advisory-${index + 1}`);
      if (id === null) return [];
      const ref = findingRef(taskId.value, id);
      return [freeze({ identity: advisoryIdentity(ref), ref, file: null, subject: freeze({ kind: "legacy-claim" as const, claim }) })];
    });
  }));
}

/** The HIGH lines of Wave `wave`'s captured spec-check, once each, in report order. */
function specCheckHighAdvisories(graph: Pick<TaskGraph, "spec_check">, wave: number): readonly SpecCheckHighAdvisory[] {
  const specCheck = graph.spec_check;
  if (specCheck === undefined || specCheck.wave !== wave || specCheck.verdict === "EVIDENCE_CAPTURE_FAILED") return freeze([]);
  return freeze([...new Set(specCheck.high_findings)].map((claim) => {
    const ref = freeze({ kind: "spec-check-high" as const, claim });
    return freeze({ identity: advisoryIdentity(ref), ref, file: null, subject: freeze({ kind: "spec-check-high" as const }) });
  }));
}

const routesFinding = (deferral: RoutingDeferral): deferral is FindingRoutingDeferral => deferral.advisory.kind === "finding";

/** The deferral `deferral` routing to `targetTaskId`, or null when the Finding it defers is no longer active on its source Task. */
function inboundDeferral(graph: Pick<TaskGraph, "tasks">, deferral: RoutingDeferral, targetTaskId: TaskId): InboundDeferral | null {
  const identity = advisoryIdentity(deferral.advisory);
  if (!routesFinding(deferral)) return freeze({ kind: "spec-check-high" as const, identity, targetTaskId, deferral });
  const { taskId, findingId } = deferral.advisory;
  const finding = graph.tasks.find(({ id }) => id === taskId)?.findings
    ?.find(({ id, severity }) => id === findingId && severity === "advisory");
  return finding === undefined ? null : freeze({ kind: "finding" as const, identity, targetTaskId, deferral, finding });
}

/**
 * The deferrals routed to the Tasks of Wave `wave` (ADR-0131): each advisory
 * whose standing record from an earlier Wave defers it to one of those Tasks, in
 * Task order, then record order. Records of an earlier Wave cannot change once
 * this Wave is active, so the set is fixed while its gate is live, and a
 * re-decision recorded in this Wave keeps the advisory in it. An advisory
 * whose source Finding is no longer active is not routed.
 */
export function inboundDeferrals(
  graph: Pick<TaskGraph, "tasks"> & DecisionRecords,
  wave: number,
): readonly InboundDeferral[] {
  const earlier = standingDispositions(graph, (record) => record.wave < wave).latest;
  const waveTaskIds: readonly string[] = advisoryDecisionTasks(graph, wave).map(({ id }) => id);
  const routed: InboundDeferral[] = [];
  for (const record of earlier.values()) {
    if (record.schemaVersion !== 2 || record.decision !== "deferred" || record.target.kind !== "task") continue;
    if (!waveTaskIds.includes(record.target.taskId)) continue;
    const inbound = inboundDeferral(graph, record, record.target.taskId);
    if (inbound !== null) routed.push(inbound);
  }
  return freeze(routed.sort((left, right) =>
    waveTaskIds.indexOf(left.targetTaskId) - waveTaskIds.indexOf(right.targetTaskId)));
}

/**
 * Every advisory Wave `wave`'s gate decides, in one order: its Tasks' own
 * (Task order), the deferrals routed to its Tasks, then its spec-check HIGH
 * lines. The decision request, the approval gate, the disposition operation
 * and the Wave's advisory count all read this one derivation.
 */
export function waveAdvisories(
  graph: Pick<TaskGraph, "tasks" | "spec_check"> & DecisionRecords,
  wave: number,
): readonly WaveAdvisory[] {
  const own = taskAdvisories(advisoryDecisionTasks(graph, wave));
  const seen = new Set(own.map(({ identity }) => identity));
  const inbound = inboundDeferrals(graph, wave)
    .filter(({ identity }) => !seen.has(identity))
    .map((routed): InboundAdvisory => freeze({
      identity: routed.identity,
      ref: routed.deferral.advisory,
      file: routed.kind === "finding" ? routed.finding.file : null,
      subject: freeze({ kind: "inbound" as const, inbound: routed }),
    }));
  for (const { identity } of inbound) seen.add(identity);
  const spec = specCheckHighAdvisories(graph, wave).filter(({ identity }) => !seen.has(identity));
  return freeze([...own, ...inbound, ...spec]);
}

// --- Closure ---------------------------------------------------------------

/**
 * Why an advisory still holds a Wave Gate's approval (ADR-0131):
 *
 * - `undecided`: no standing decision governs it, a reopening for it having
 *   ended any earlier one (ADR-0176);
 * - `fixed-unresolved`: it is recorded `fixed` and still active, so no
 *   reviewer (or later spec-check) has judged it resolved;
 * - `legacy-deferral`: a version 1 deferral whose target is free text;
 * - `awaiting-redecision`: a deferral routed it to this Wave, which has not
 *   decided it again.
 */
export type OpenAdvisoryReason = "undecided" | "fixed-unresolved" | "legacy-deferral" | "awaiting-redecision";
export type OpenAdvisory = Readonly<{ advisory: WaveAdvisory; reason: OpenAdvisoryReason }>;

/** The standing decision that governs one of a Wave's advisories (`effectiveDisposition` for a Task's own Finding). */
export function governingDisposition(
  graph: Pick<TaskGraph, "tasks">,
  advisory: WaveAdvisory,
  standing: StandingDispositions,
): AdvisoryDisposition | undefined {
  return match(advisory)
    .with({ subject: { kind: "finding" } }, ({ identity, ref, subject }) => {
      const task = graph.tasks.find(({ id }) => id === ref.taskId);
      return task === undefined ? standing.latest.get(identity) : effectiveDisposition(task, subject.finding, standing);
    })
    .otherwise(({ identity }) => standing.latest.get(identity));
}

/** Why `advisory` still holds Wave `wave`'s approval, or null when a standing decision closes it. */
export function openReason(
  graph: Pick<TaskGraph, "tasks">,
  wave: number,
  advisory: WaveAdvisory,
  standing: StandingDispositions,
): OpenAdvisoryReason | null {
  const decided = governingDisposition(graph, advisory, standing);
  if (advisory.subject.kind === "inbound") {
    return decided !== undefined && decided.wave === wave && decided.decision !== "fixed" ? null : "awaiting-redecision";
  }
  if (decided === undefined) return "undecided";
  if (decided.decision === "fixed") return "fixed-unresolved";
  return decided.schemaVersion === 1 && decided.decision === "deferred" ? "legacy-deferral" : null;
}

/** The advisories of Wave `wave` (`waveAdvisories`) that no standing decision closes, in its order. */
export function openAdvisories(
  graph: Pick<TaskGraph, "tasks" | "spec_check"> & DecisionRecords,
  wave: number,
): readonly OpenAdvisory[] {
  const standing = standingDispositions(graph);
  return freeze(waveAdvisories(graph, wave).flatMap((advisory) => {
    const reason = openReason(graph, wave, advisory, standing);
    return reason === null ? [] : [freeze({ advisory, reason })];
  }));
}

// --- Reissue and routing ----------------------------------------------------

/**
 * The prior Findings a fresh review of `task` is issued over `artifacts`, its
 * reviewed bytes: every active Finding but an advisory whose governing
 * decision (`effectiveDisposition`) is a deferral or dismissal whose anchor
 * still holds over those bytes. A reopening for an advisory ended such a
 * decision (`standingDispositions`, ADR-0176), so every reviewer owes a
 * verdict on it. The rule behind `waveReviewPriorFindings`, which every
 * issuing site reads. A Finding left out stays active on the Task, because a
 * run resolves only the priors it issued.
 */
export function issuedPriorFindings(
  graph: DecisionRecords,
  task: Pick<Task, "id" | "findings">,
  artifacts: readonly ReviewedArtifact[],
): readonly Finding[] {
  const standing = standingDispositions(graph);
  return freeze((task.findings ?? []).filter((finding) => {
    if (finding.severity !== "advisory") return true;
    const decided = effectiveDisposition(task, finding, standing);
    return decided === undefined || !decisionAnchorHolds(decided, finding.file, artifacts);
  }));
}

/** The identities whose standing record defers them to Task `taskId`, in record order. */
export function deferralsTargeting(graph: DecisionRecords, taskId: string): readonly string[] {
  return freeze([...standingDispositions(graph).latest.entries()].flatMap(([identity, record]) =>
    record.schemaVersion === 2 && record.decision === "deferred" && record.target.kind === "task" && record.target.taskId === taskId
      ? [identity] : []));
}

/** One of a Task's own advisories recorded `fixed` and still active. */
export type FixedAdvisory = Readonly<{
  identity: string;
  file: string | null;
  line: number | null;
  claim: string;
  reason: string;
}>;

/** What was routed to one Task's implementation: the advisories deferred to it, its own whose `fixed` stands (ADR-0131), and the Problem Reports handed to it (ADR-0193). */
export type TaskAdvisoryObligations = Readonly<{
  deferred: readonly InboundDeferral[];
  fixed: readonly FixedAdvisory[];
  reports: readonly HandedReport[];
}>;

/**
 * What `task`'s brief carries so a deferral or a fix never depends on a
 * hand-written note: every advisory a deferral routed to it, every one of its
 * own active advisories whose latest decision is a `fixed` that stands in this
 * review round (`fixStands`, ADR-0190), and every open Problem Report handed to
 * it.
 */
export function taskAdvisoryObligations(
  graph: RoundRecords & ProblemReportLog,
  task: Task,
): TaskAdvisoryObligations {
  const standard = advisoryDefault(graph, task.wave);
  const standing = standingDispositions(graph).latest;
  const fixed = taskAdvisories([task]).flatMap(({ identity, subject }): readonly FixedAdvisory[] => {
    const decided = standing.get(identity);
    if (decided?.decision !== "fixed" || !fixStands(graph, standard, identity)) return [];
    const { reason } = decided;
    return [match(subject)
      .with({ kind: "finding" }, ({ finding }) => freeze({ identity, file: finding.file, line: finding.line, claim: finding.claim, reason }))
      .with({ kind: "legacy-claim" }, ({ claim }) => freeze({ identity, file: null, line: null, claim, reason }))
      .exhaustive()];
  });
  return freeze({
    deferred: freeze(inboundDeferrals(graph, task.wave).filter(({ targetTaskId }) => targetTaskId === task.id)),
    fixed: freeze(fixed),
    reports: openReportsHandedTo(graph, task.id),
  });
}
