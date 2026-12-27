/**
 * `orchestration disposition` (loom#213 Cause 4, ADR-0090, ADR-0131): record
 * the operator's decision on advisories of the active Wave on the TaskGraph,
 * at the Wave Gate's advisory pause or after the run is abandoned to fix some
 * of them, so the decision survives the run, a deferral reaches the Task it
 * names, and later gates stop reissuing a deferred or dismissed Finding whose
 * region did not change. In a later review round of the Wave advisories
 * default to `deferred` (ADR-0190, `advisory-fix-round.ts`): a `fixed` needs
 * the operator's quoted word, and one request may defer all that is open.
 *
 * Pure: the shell observes the reviewed workspace of each Task whose Finding
 * an entry anchors (`dispositionWorkspaceTasks`) before the lock and commits
 * what this decides under it.
 */

import { match } from "ts-pattern";
import { openAdvisories, standingDispositions, waveAdvisories, type WaveAdvisory } from "./advisory-disposition";
import { AFTER_RUN_TARGET, advisoryDisposition, dispositionText } from "./advisory-disposition-wire";
import { advisoryDefault, deferredBecause, fixStands, type AdvisoryDefault } from "./advisory-fix-round";
import { dispositionAnchor } from "./advisory-anchor";
import type { AdvisoryDisposition, DeferralTarget } from "./advisory-disposition-shape";
import type { DomainResult } from "./orchestration-contract";
import { hasExactKeys, isRecord } from "./plain-record";
import { admitReviewedWorkspace, type ReviewedArtifact, type ReviewedWorkspaceObservation } from "./reviewed-workspace";
import { parseTaskId, type TaskId } from "./task-id";
import { taskReviewScope } from "./wave-review-authority";
import type { Finding, Task, TaskGraph } from "../types";

const DISPOSITION_USAGE =
  'Usage: helper orchestration disposition <<\'JSON\'\n{"dispositions":[{"finding":"<task>:<finding-id> | spec-check:high-<hex>","decision":"fixed|deferred|dismissed","reason":"<why>","target":"<pending Task of a later Wave, or after-run; deferred only>","instruction":"<the operator\'s quoted word; fixed only, owed in a later review round>"}],"remaining":{"decision":"deferred","reason":"<why>"}}\nJSON\n("remaining" is optional, and only for a later review round with no open critical)';

/** One requested decision, before its target is resolved and its anchor computed. */
export type DispositionEntry = Readonly<{
  /** The advisory as the decision request names it. */
  identity: string;
  decision: unknown;
  reason: unknown;
  /** The raw `target`, or null when the entry gives none. */
  target: unknown;
  /** The operator's quoted word, absent when the entry gives none (ADR-0190). */
  instruction?: unknown;
}>;

/** What the operation is asked to record. */
export type DispositionRequest = Readonly<{
  /** The advisories decided by name. */
  named: readonly DispositionEntry[];
  /** The reason every advisory the operator has not decided is deferred with (ADR-0190), or null when the request leaves them open. */
  remaining: Readonly<{ reason: string }> | null;
}>;

export type DispositionRefusal = Readonly<{
  kind: "not-executing" | "unknown-advisory" | "invalid-target" | "invalid-disposition" | "workspace-unobserved"
    /** A `fixed` without the operator's word where advisories default to `deferred` (ADR-0190). */
    | "instruction-owed"
    /** `remaining` where advisories have no default (ADR-0190). */
    | "no-default";
  message: string;
}>;

export type DispositionOutcome = Readonly<{
  graph: TaskGraph;
  /** The records appended, in request order. */
  recorded: readonly AdvisoryDisposition[];
  /** The advisories whose standing decision already said exactly this. */
  unchanged: readonly string[];
}>;

const freeze = Object.freeze;
const refuse = (kind: DispositionRefusal["kind"], message: string): DomainResult<never, DispositionRefusal> =>
  freeze({ ok: false as const, error: freeze({ kind, message }) });

const ENTRY_FIELDS = ["finding", "decision", "reason", "target", "instruction"] as const;
const ADVISORY_NAME = /^[^:\s]+:[^:\s]+$/;

/**
 * `{"dispositions":[…]}`, each entry naming its advisory (`<task>:<finding-id>`
 * or `spec-check:high-<hex>`) once, with an optional
 * `"remaining":{"decision":"deferred","reason":…}` that defers the rest
 * (ADR-0190). The list may be empty only beside `remaining`.
 */
export function parseDispositionInput(stdin: string): DomainResult<DispositionRequest, string> {
  const fail = (problem: string) => freeze({ ok: false as const, error: `${problem}\n${DISPOSITION_USAGE}` });
  let raw: unknown;
  try {
    raw = JSON.parse(stdin);
  } catch (error) {
    return fail(`input must be JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!isRecord(raw)) return fail("input must be a JSON object");
  const { remaining, ...rest } = raw;
  if (!hasExactKeys(rest, ["dispositions"])) return fail('input must be exactly {"dispositions":[...]}, with an optional "remaining"');
  if (remaining !== undefined && (!isRecord(remaining) || !hasExactKeys(remaining, ["decision", "reason"]) || remaining.decision !== "deferred")) {
    return fail('remaining must be exactly {"decision":"deferred","reason":"<why>"}');
  }
  const reason = remaining === undefined ? null : dispositionText(remaining.reason, "remaining.reason");
  if (reason !== null && !reason.ok) return fail(reason.error);
  const list: unknown = raw.dispositions;
  if (!Array.isArray(list) || (list.length === 0 && remaining === undefined)) return fail("dispositions must be a non-empty array");
  const items: readonly unknown[] = list;
  const entries: DispositionEntry[] = [];
  const seen = new Set<string>();
  for (const [index, entry] of items.entries()) {
    const label = `dispositions[${index}]`;
    if (!isRecord(entry)) return fail(`${label} must be an object`);
    const extra = Object.keys(entry).filter((key) => !ENTRY_FIELDS.some((field) => field === key));
    if (extra.length > 0) return fail(`${label} has unexpected fields: ${extra.join(", ")}`);
    const finding = entry.finding;
    if (typeof finding !== "string" || !ADVISORY_NAME.test(finding)) {
      return fail(`${label}.finding must be "<task>:<finding-id>" or "spec-check:high-<hex>"`);
    }
    if (seen.has(finding)) return fail(`${label} names ${finding} twice`);
    seen.add(finding);
    entries.push(freeze({
      identity: finding, decision: entry.decision, reason: entry.reason, target: entry.target ?? null,
      ...(entry.instruction === undefined ? {} : { instruction: entry.instruction }),
    }));
  }
  return freeze({
    ok: true as const,
    value: freeze({ named: freeze(entries), remaining: reason === null ? null : freeze({ reason: reason.value }) }),
  });
}

/**
 * The target the default gives `advisory`: the first pending Task of a later
 * Wave whose `file_list` holds the file it names, else past the run. A legacy
 * claim and a spec-check HIGH name no file.
 */
function defaultTarget(graph: Pick<TaskGraph, "tasks">, wave: number, { file }: WaveAdvisory): string {
  const owners = file === null ? [] : graph.tasks
    .filter((task) => task.wave > wave && task.status === "pending" && (task.file_list ?? []).includes(file))
    .sort((left, right) => left.wave - right.wave);
  return owners[0]?.id ?? AFTER_RUN_TARGET;
}

/**
 * The decisions `request` makes in Wave `wave`: its named ones, then, when it
 * says so, a deferral of every advisory still open. One the operator ordered
 * fixed in this round is decided, though open until a reviewer resolves it,
 * and stays so.
 */
function requestedEntries(graph: TaskGraph, wave: number, { named, remaining }: DispositionRequest): readonly DispositionEntry[] {
  if (remaining === null) return named;
  const standard = advisoryDefault(graph, wave);
  const decided = (identity: string) => named.some((entry) => entry.identity === identity) || fixStands(graph, standard, identity);
  return freeze([...named, ...openAdvisories(graph, wave).filter(({ advisory }) => !decided(advisory.identity)).map(({ advisory }): DispositionEntry =>
    freeze({ identity: advisory.identity, decision: "deferred", reason: remaining.reason, target: defaultTarget(graph, wave, advisory) }))]);
}

/** The Task whose reviewed bytes anchor a decision, and the Finding the anchor covers. */
type AnchorSource = Readonly<{ taskId: TaskId; finding: Pick<Finding, "file" | "line"> }>;

/**
 * What a decision on `advisory` anchors to: its own Finding (a legacy claim
 * names no file, so the Task's reviewed set), a routed deferral's source
 * Finding, or nothing for a spec-check HIGH, which is never reissued.
 */
const anchorSource = (advisory: WaveAdvisory): AnchorSource | null =>
  match(advisory)
    .with({ subject: { kind: "finding" } }, ({ ref, subject }): AnchorSource => freeze({ taskId: ref.taskId, finding: subject.finding }))
    .with({ subject: { kind: "legacy-claim" } }, ({ ref }) => freeze({ taskId: ref.taskId, finding: freeze({ file: null, line: null }) }))
    .with({ subject: { kind: "inbound" } }, ({ subject: { inbound } }) => (inbound.kind === "finding"
      ? freeze({ taskId: inbound.deferral.advisory.taskId, finding: inbound.finding })
      : null))
    .with({ subject: { kind: "spec-check-high" } }, () => null)
    .exhaustive();

/**
 * The Tasks whose reviewed workspace a request needs observed: the Task of
 * each named Finding, including the source Task of a deferral routed to the
 * active Wave. The shell observes exactly these before the lock.
 */
export function dispositionWorkspaceTasks(graph: TaskGraph, request: DispositionRequest): readonly Task[] {
  const wave = graph.current_wave;
  if (wave === undefined) return freeze([]);
  const entries = requestedEntries(graph, wave, request);
  const named: ReadonlySet<string> = new Set<string>(waveAdvisories(graph, wave)
    .filter(({ identity }) => entries.some((entry) => entry.identity === identity))
    .flatMap((advisory) => {
      const source = anchorSource(advisory);
      return source === null ? [] : [source.taskId];
    }));
  return freeze(graph.tasks.filter(({ id }) => named.has(id)));
}

/**
 * A deferral's target, resolved against the graph (ADR-0131): `after-run`, or
 * a Task that exists, is still pending and sits in a later Wave than the
 * active one, so its brief, reviewers and Wave decision can still carry it.
 */
function resolveTarget(graph: TaskGraph, wave: number, raw: unknown): DomainResult<DeferralTarget | null, DispositionRefusal> {
  if (raw === null) return freeze({ ok: true as const, value: null });
  if (raw === AFTER_RUN_TARGET) return freeze({ ok: true as const, value: freeze({ kind: AFTER_RUN_TARGET }) });
  const taskId = parseTaskId(raw, "target");
  if (!taskId.ok) {
    return refuse("invalid-target", `target must be a Task id (T<n>) or "${AFTER_RUN_TARGET}", got ${JSON.stringify(raw)}`);
  }
  const task = graph.tasks.find(({ id }) => id === taskId.value);
  if (task === undefined) return refuse("invalid-target", `target ${taskId.value} is not a Task of this TaskGraph`);
  if (task.wave <= wave) {
    return refuse("invalid-target", `target ${taskId.value} is in Wave ${task.wave}; a deferral names a Task of a later Wave than ${wave}, or "${AFTER_RUN_TARGET}"`);
  }
  if (task.status !== "pending") {
    return refuse("invalid-target", `target ${taskId.value} is ${task.status}; a deferral names a pending Task, whose brief can still carry it`);
  }
  return freeze({ ok: true as const, value: freeze({ kind: "task" as const, taskId: taskId.value }) });
}

/**
 * The refusal for a decision the engine could not carry out on `advisory`, or
 * null: `fixed` on a deferral routed here (its source Task is never reviewed
 * again), and a legacy claim deferred to a Task (it has no stored Finding to
 * route).
 */
function unroutableDecision(advisory: WaveAdvisory, entry: DispositionEntry): DomainResult<never, DispositionRefusal> | null {
  if (advisory.subject.kind === "inbound" && entry.decision === "fixed") {
    return refuse("invalid-disposition", `${advisory.identity} was deferred to ${advisory.subject.inbound.targetTaskId}; ` +
      "its source Task is never reviewed again, so record it dismissed (naming what resolved it) or deferred again");
  }
  if (advisory.subject.kind === "legacy-claim" && entry.decision === "deferred" && entry.target !== AFTER_RUN_TARGET) {
    return refuse("invalid-target", `${advisory.identity} is a legacy claim with no stored Finding, so no Task can be routed it; ` +
      `defer it "${AFTER_RUN_TARGET}" or dismiss it`);
  }
  return null;
}

/** The refusal for `remaining` where the operator decides each advisory. */
const noDefault = (wave: number): DomainResult<never, DispositionRefusal> =>
  refuse("no-default", `remaining defers what is open only in a later review round with no open critical; Wave ${wave} is not in one, so decide each advisory by name`);

/**
 * The refusal for a `fixed` that lacks the operator's word where advisories
 * default to `deferred` (ADR-0190), or null.
 */
function owedInstruction(standard: AdvisoryDefault, entry: DispositionEntry): DomainResult<never, DispositionRefusal> | null {
  if (standard.kind === "decide-each" || entry.decision !== "fixed" || entry.instruction !== undefined) return null;
  return refuse("instruction-owed", `${entry.identity}: ${deferredBecause(standard)}; ` +
    'defer or dismiss it, or quote the operator\'s explicit word to fix it in "instruction"');
}

/**
 * Append one record per decision of `request` (`requestedEntries`) whose standing decision differs, or refuse the
 * whole request: outside the execute phase; for `remaining` where advisories
 * have no default, so the operator decides each one; for an advisory the active Wave's
 * decision request would not issue (`waveAdvisories`: the set approval
 * counts); for a deferral whose target is not a pending Task of a later Wave
 * or `after-run`; for a decision the engine could not carry out
 * (`unroutableDecision`); for a `fixed` that owes the operator's word
 * (`owedInstruction`); for an invalid decision; or when an anchoring Task's
 * reviewed workspace was not observed over its current review scope. Allowed
 * while the Wave Gate is paused on its advisories and after it is abandoned.
 * Idempotent: a repeated request appends nothing. A decision a reopening
 * ended no longer stands (ADR-0176), so the same words record it anew.
 */
export function recordAdvisoryDispositions(
  graph: TaskGraph,
  request: DispositionRequest,
  workspaces: readonly ReviewedWorkspaceObservation[],
): DomainResult<DispositionOutcome, DispositionRefusal> {
  const wave = graph.current_wave;
  if (graph.current_phase !== "execute" || wave === undefined) {
    return refuse("not-executing", `advisory dispositions are recorded in the execute phase; the phase is ${graph.current_phase}`);
  }
  const advisories = waveAdvisories(graph, wave);
  const standing = standingDispositions(graph).latest;
  const standard = advisoryDefault(graph, wave);
  if (request.remaining !== null && standard.kind === "decide-each") return noDefault(wave);
  const recorded: AdvisoryDisposition[] = [];
  const unchanged: string[] = [];
  for (const entry of requestedEntries(graph, wave, request)) {
    const advisory = advisories.find(({ identity }) => identity === entry.identity);
    if (advisory === undefined) {
      return refuse("unknown-advisory", `${entry.identity} is not an advisory the active Wave ${wave}'s gate decides`);
    }
    const refused = unroutableDecision(advisory, entry) ?? owedInstruction(standard, entry);
    if (refused !== null) return refused;
    const target = entry.decision === "deferred" ? resolveTarget(graph, wave, entry.target) : freeze({ ok: true as const, value: entry.target });
    if (!target.ok) return refuse(target.error.kind, `${advisory.identity}: ${target.error.message}`);
    const anchor = entry.decision === "fixed" ? freeze({ ok: true as const, value: null }) : anchorOf(graph, advisory, workspaces);
    if (!anchor.ok) return anchor;
    const built = advisoryDisposition({
      wave,
      advisory: advisory.ref,
      decision: entry.decision,
      reason: entry.reason,
      target: target.value,
      anchor: anchor.value,
      instruction: entry.instruction,
    });
    if (!built.ok) return refuse("invalid-disposition", `${advisory.identity}: ${built.error}`);
    const previous = standing.get(advisory.identity);
    // An earlier round's `fixed` is spent: the same words decide it anew.
    const spent = built.value.decision === "fixed" && !fixStands(graph, standard, advisory.identity);
    if (previous !== undefined && !spent && JSON.stringify(previous) === JSON.stringify(built.value)) {
      unchanged.push(advisory.identity);
      continue;
    }
    recorded.push(built.value);
  }
  return freeze({
    ok: true as const,
    value: freeze({
      graph: recorded.length === 0
        ? graph
        : freeze({ ...graph, advisory_dispositions: freeze([...(graph.advisory_dispositions ?? []), ...recorded]) }),
      recorded: freeze(recorded),
      unchanged: freeze(unchanged),
    }),
  });
}

/** The anchor a deferral or dismissal of `advisory` carries: the region of its Finding over its Task's observed bytes, or none for a spec-check HIGH. */
function anchorOf(
  graph: TaskGraph,
  advisory: WaveAdvisory,
  workspaces: readonly ReviewedWorkspaceObservation[],
): DomainResult<ReturnType<typeof dispositionAnchor> | null, DispositionRefusal> {
  const source = anchorSource(advisory);
  if (source === null) return freeze({ ok: true as const, value: null });
  const { taskId, finding } = source;
  const task = graph.tasks.find(({ id }) => id === taskId);
  const unobserved = `${taskId}'s reviewed workspace was not observed over its current review scope`;
  const observation = workspaces.find((candidate) => candidate.taskId === taskId);
  if (task === undefined || observation === undefined) return refuse("workspace-unobserved", unobserved);
  const admitted = admitReviewedWorkspace(task.id, taskReviewScope(task), observation);
  if (!admitted.ok) return refuse("workspace-unobserved", `${unobserved}: ${admitted.error}`);
  const artifacts: readonly ReviewedArtifact[] = admitted.value.artifacts;
  return freeze({ ok: true as const, value: dispositionAnchor(finding, artifacts) });
}
