/**
 * `orchestration disposition` (loom#213 Cause 4, ADR-0090, ADR-0131): record
 * the operator's decision on advisories of the active Wave on the TaskGraph,
 * at the Wave Gate's advisory pause or after the run is abandoned to fix some
 * of them, so the decision survives the run, a deferral reaches the Task it
 * names, and later gates stop reissuing a deferred or dismissed Finding whose
 * region did not change.
 *
 * Pure: the shell observes the reviewed workspace of each Task whose Finding
 * an entry anchors (`dispositionWorkspaceTasks`) before the lock and commits
 * what this decides under it.
 */

import { match } from "ts-pattern";
import {
  AFTER_RUN_TARGET,
  advisoryDisposition,
  dispositionAnchor,
  standingDispositions,
  waveAdvisories,
  type AdvisoryDisposition,
  type DeferralTarget,
  type WaveAdvisory,
} from "./advisory-disposition";
import type { DomainResult } from "./orchestration-contract";
import { hasExactKeys, isRecord } from "./plain-record";
import { admitReviewedWorkspace, type ReviewedArtifact, type ReviewedWorkspaceObservation } from "./reviewed-workspace";
import { parseTaskId } from "./task-id";
import { taskReviewScope } from "./wave-review-authority";
import type { Finding, Task, TaskGraph } from "../types";

const DISPOSITION_USAGE =
  'Usage: helper orchestration disposition <<\'JSON\'\n{"dispositions":[{"finding":"<task>:<finding-id> | spec-check:high-<hex>","decision":"fixed|deferred|dismissed","reason":"<why>","target":"<pending Task of a later Wave, or after-run; deferred only>"}]}\nJSON';

/** One requested decision, before its target is resolved and its anchor computed. */
export type DispositionEntry = Readonly<{
  /** The advisory as the decision request names it. */
  identity: string;
  decision: unknown;
  reason: unknown;
  /** The raw `target`, or null when the entry gives none. */
  target: unknown;
}>;

export type DispositionRefusal = Readonly<{
  kind: "not-executing" | "unknown-advisory" | "invalid-target" | "invalid-disposition" | "workspace-unobserved";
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

const ENTRY_FIELDS = ["finding", "decision", "reason", "target"] as const;
const ADVISORY_NAME = /^[^:\s]+:[^:\s]+$/;

/** `{"dispositions":[…]}` with at least one entry, each naming its advisory (`<task>:<finding-id>` or `spec-check:high-<hex>`) once. */
export function parseDispositionInput(stdin: string): DomainResult<readonly DispositionEntry[], string> {
  const fail = (problem: string) => freeze({ ok: false as const, error: `${problem}\n${DISPOSITION_USAGE}` });
  let raw: unknown;
  try {
    raw = JSON.parse(stdin);
  } catch (error) {
    return fail(`input must be JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!isRecord(raw) || !hasExactKeys(raw, ["dispositions"])) return fail('input must be exactly {"dispositions":[...]}');
  const list: unknown = raw.dispositions;
  if (!Array.isArray(list) || list.length === 0) return fail("dispositions must be a non-empty array");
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
    entries.push(freeze({ identity: finding, decision: entry.decision, reason: entry.reason, target: entry.target ?? null }));
  }
  return freeze({ ok: true as const, value: freeze(entries) });
}

/** The Task whose reviewed bytes anchor a decision on `advisory`, or null for a spec-check HIGH (never reissued). */
const anchoringTaskId = (advisory: WaveAdvisory): string | null =>
  advisory.ref.kind === "finding" ? advisory.ref.taskId : null;

/**
 * The Tasks whose reviewed workspace a request needs observed: the Task of
 * each named Finding, including the source Task of a deferral routed to the
 * active Wave. The shell observes exactly these before the lock.
 */
export function dispositionWorkspaceTasks(graph: TaskGraph, entries: readonly DispositionEntry[]): readonly Task[] {
  const wave = graph.current_wave;
  if (wave === undefined) return freeze([]);
  const named = new Set(waveAdvisories(graph, wave)
    .filter(({ identity }) => entries.some((entry) => entry.identity === identity))
    .flatMap((advisory) => {
      const taskId = anchoringTaskId(advisory);
      return taskId === null ? [] : [taskId];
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

/** The Finding a decision on `advisory` anchors to: its own, or a routed deferral's source Finding. */
function anchoredFinding(advisory: WaveAdvisory): Pick<Finding, "file" | "line"> | null {
  return match(advisory.subject)
    .with({ kind: "finding" }, ({ finding }): Pick<Finding, "file" | "line"> | null => finding)
    .with({ kind: "legacy-claim" }, () => freeze({ file: null, line: null }))
    .with({ kind: "inbound" }, ({ inbound }) => (inbound.subject.kind === "finding" ? inbound.subject.finding : null))
    .with({ kind: "spec-check-high" }, () => null)
    .exhaustive();
}

/**
 * Append one record per entry whose standing decision differs, or refuse the
 * whole request: outside the execute phase; for an advisory the active Wave's
 * decision request would not issue (`waveAdvisories`: the set approval
 * counts); for a deferral whose target is not a pending Task of a later Wave
 * or `after-run`; for `fixed` on a deferral routed here (its source Task is
 * never reviewed again); for an invalid decision; or when an anchoring Task's
 * reviewed workspace was not observed over its current review scope. Allowed
 * while the Wave Gate is paused on its advisories and after it is abandoned.
 * Idempotent: a repeated request appends nothing.
 */
export function recordAdvisoryDispositions(
  graph: TaskGraph,
  entries: readonly DispositionEntry[],
  workspaces: readonly ReviewedWorkspaceObservation[],
): DomainResult<DispositionOutcome, DispositionRefusal> {
  const wave = graph.current_wave;
  if (graph.current_phase !== "execute" || wave === undefined) {
    return refuse("not-executing", `advisory dispositions are recorded in the execute phase; the phase is ${graph.current_phase}`);
  }
  const advisories = waveAdvisories(graph, wave);
  const standing = standingDispositions(graph.advisory_dispositions);
  const recorded: AdvisoryDisposition[] = [];
  const unchanged: string[] = [];
  for (const entry of entries) {
    const advisory = advisories.find(({ identity }) => identity === entry.identity);
    if (advisory === undefined) {
      return refuse("unknown-advisory", `${entry.identity} is not an advisory the active Wave ${wave}'s gate decides`);
    }
    if (advisory.subject.kind === "inbound" && entry.decision === "fixed") {
      return refuse("invalid-disposition", `${advisory.identity} was deferred to ${advisory.subject.inbound.targetTaskId}; ` +
        "its source Task is never reviewed again, so record it dismissed (naming what resolved it) or deferred again");
    }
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
    });
    if (!built.ok) return refuse("invalid-disposition", `${advisory.identity}: ${built.error}`);
    const previous = standing.get(advisory.identity);
    if (previous !== undefined && JSON.stringify(previous) === JSON.stringify(built.value)) {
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
  const finding = anchoredFinding(advisory);
  const taskId = anchoringTaskId(advisory);
  if (finding === null || taskId === null) return freeze({ ok: true as const, value: null });
  const task = graph.tasks.find(({ id }) => id === taskId);
  const unobserved = `${taskId}'s reviewed workspace was not observed over its current review scope`;
  const observation = workspaces.find((candidate) => candidate.taskId === taskId);
  if (task === undefined || observation === undefined) return refuse("workspace-unobserved", unobserved);
  const admitted = admitReviewedWorkspace(task.id, taskReviewScope(task), observation);
  if (!admitted.ok) return refuse("workspace-unobserved", `${unobserved}: ${admitted.error}`);
  const artifacts: readonly ReviewedArtifact[] = admitted.value.artifacts;
  return freeze({ ok: true as const, value: dispositionAnchor(finding, artifacts) });
}
