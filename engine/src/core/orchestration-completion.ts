/**
 * Orchestration Completion: when a TaskGraph's work is finished, the name its
 * archived copy takes, and the refusal an unfinished graph gets.
 *
 * A finished orchestration must leave the live graph path, because every Loom
 * guard (direct-edit block, spawn gates, state guard) keys on that path's
 * existence. Leaving it in place keeps the guards on after the last Wave Gate,
 * so post-gate review-and-fix in the same checkout is impossible (G4 slice 2
 * re-pilot, N3). Completion is judged here, purely; the shell archives the
 * exact bytes and removes the live graph under the TaskGraph lock.
 */

import { standingDispositions } from "./advisory-disposition";
import { AFTER_RUN_TARGET } from "./advisory-disposition-wire";
import type { AdvisoryDisposition } from "./advisory-disposition-shape";
import { advisoryPlace } from "./advisory-lines";
import { runRetroRecorded } from "./retro-record";
import type { TaskGraph } from "../types";

/** One condition a finished orchestration still lacks; rendered to text only at the edge. */
export type CompletionShortfall =
  | Readonly<{ kind: "no-tasks" }>
  | Readonly<{ kind: "task-not-completed"; taskId: string; status: string }>
  | Readonly<{ kind: "wave-gate-active"; runId: string }>
  /** No run-scope retro is recorded, written or skipped (ADR-0083). */
  | Readonly<{ kind: "retro-missing" }>;

export type OrchestrationCompletion =
  | Readonly<{ kind: "complete" }>
  | Readonly<{ kind: "incomplete"; shortfalls: readonly [CompletionShortfall, ...CompletionShortfall[]] }>;

/** The operator's sentence for one shortfall. */
export function describeCompletionShortfall(shortfall: CompletionShortfall): string {
  switch (shortfall.kind) {
    case "no-tasks":
      return "the TaskGraph has no Tasks";
    case "task-not-completed":
      return `Task ${shortfall.taskId} is ${shortfall.status}, not completed`;
    case "wave-gate-active":
      return `Wave Gate run ${shortfall.runId} is still registered as active`;
    case "retro-missing":
      return "the run has no retrospective: run /retro (it records the retro with helper record-retro --file <path>), " +
        "or skip it deliberately with helper record-retro --skip --reason <text>";
    default: {
      const unreachable: never = shortfall;
      return unreachable;
    }
  }
}

/**
 * Complete when the graph has Tasks, every Task is `completed` (a Wave Gate
 * committed it), no Wave Gate run is registered as active, and a run-scope
 * retro is recorded, written or deliberately skipped (ADR-0083). Every unmet
 * condition is named.
 */
export function judgeOrchestrationCompletion(
  graph: Pick<TaskGraph, "tasks" | "active_wave_gate" | "retro_records">,
): OrchestrationCompletion {
  const [first, ...rest]: readonly CompletionShortfall[] = [
    ...(graph.tasks.length === 0 ? [{ kind: "no-tasks" as const }] : []),
    ...graph.tasks
      .filter((task) => task.status !== "completed")
      .map((task) => ({ kind: "task-not-completed" as const, taskId: task.id, status: task.status })),
    ...(graph.active_wave_gate === undefined
      ? []
      : [{ kind: "wave-gate-active" as const, runId: graph.active_wave_gate.runId }]),
    ...(runRetroRecorded(graph.retro_records) ? [] : [{ kind: "retro-missing" as const }]),
  ];
  if (first === undefined) return Object.freeze({ kind: "complete" });
  return Object.freeze({ kind: "incomplete", shortfalls: Object.freeze([first, ...rest] as const) });
}

/** The operator-facing refusal for an unfinished graph: every shortfall, then the
 *  two ways forward. */
export function renderCompletionRefusal(
  graphLeaf: string,
  shortfalls: readonly [CompletionShortfall, ...CompletionShortfall[]],
): string {
  return [
    `complete-orchestration: refusing — the orchestration is not finished (${graphLeaf} left in place):`,
    ...shortfalls.map((shortfall) => `  - ${describeCompletionShortfall(shortfall)}`),
    "Finish the remaining Waves, or abort deliberately with `helper cleanup-state`.",
  ].join("\n");
}

/**
 * The archive leaf for a completed graph, beside the live one:
 * `completed_task_graph-<issue|no-issue>-<UTC yyyymmddThhmmssZ>.json`.
 * The issue keeps archives of different orchestrations apart; the stamp keeps
 * repeated runs of one issue apart.
 */
export function completedGraphArchiveLeaf(graph: Pick<TaskGraph, "github_issue">, nowMs: number): string {
  const stamp = new Date(nowMs).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
  const issue = graph.github_issue === undefined ? "no-issue" : `issue-${graph.github_issue}`;
  return `completed_task_graph-${issue}-${stamp}.json`;
}

/** A file `complete-orchestration` publishes beside the archived graph, under the same lock. */
export type CompletionCompanion = Readonly<{ leaf: string; text: string }>;

/** What retiring a finished graph publishes: the archive leaf of its exact bytes, then its companions. */
export type CompletionArchive = Readonly<{ archiveLeaf: string; companions: readonly CompletionCompanion[] }>;

/** A deferral that outlives the run: one deferred past it, or one written as free text before typed targets (ADR-0131). */
export type LeftoverDeferral = Readonly<{ identity: string; target: string; wave: number; reason: string; claim: string }>;

/**
 * The claim a standing deferral still names, or null when its source Finding
 * is no longer active on its Task (a reviewer resolved it), so nothing is left
 * to export. A spec-check HIGH names its claim always: no Task Finding backs it.
 */
function leftoverClaim(graph: Pick<TaskGraph, "tasks">, record: AdvisoryDisposition): string | null {
  const ref = record.schemaVersion === 1
    ? { kind: "finding" as const, taskId: record.taskId, findingId: record.findingId }
    : record.advisory;
  if (ref.kind === "spec-check-high") return ref.claim;
  const task = graph.tasks.find(({ id }) => id === ref.taskId);
  const finding = task?.findings?.find(({ id }) => id === ref.findingId);
  if (finding !== undefined) return `${advisoryPlace(finding.file, finding.line)}: ${finding.claim}`;
  const legacy = /^legacy-advisory-(\d+)$/.exec(ref.findingId);
  return task?.findings === undefined && legacy !== null ? task?.advisory_findings?.[Number(legacy[1]) - 1] ?? null : null;
}

/**
 * The standing deferrals a finished run leaves behind (ADR-0131): those
 * deferred past the run, and version 1 deferrals whose target was free text.
 * A deferred Finding is left over while it is still active on its Task; a
 * spec-check HIGH always is. A deferral to a Task was carried by that Task's
 * brief, reviewers and Wave decision, so it is not left over.
 */
export function leftoverDeferrals(graph: Pick<TaskGraph, "tasks" | "advisory_dispositions">): readonly LeftoverDeferral[] {
  return Object.freeze([...standingDispositions(graph.advisory_dispositions).entries()].flatMap(([identity, record]) => {
    if (record.decision !== "deferred") return [];
    if (record.schemaVersion === 2 && record.target.kind !== AFTER_RUN_TARGET) return [];
    const target = record.schemaVersion === 1 ? record.target ?? "no target named" : AFTER_RUN_TARGET;
    const claim = leftoverClaim(graph, record);
    return claim === null ? [] : [Object.freeze({ identity, target, wave: record.wave, reason: record.reason, claim })];
  }));
}

/** The leftover deferrals as Markdown, grouped by target in first-seen order. */
export function renderLeftoverDeferrals(issue: number | undefined, deferrals: readonly LeftoverDeferral[]): string {
  const targets = [...new Set(deferrals.map(({ target }) => target))];
  return [
    `# Deferred advisories left by ${issue === undefined ? "this orchestration" : `issue #${issue}`}`,
    "",
    "Advisories the operator deferred past the run (ADR-0131), still active when it completed. Each needs a home:",
    "a follow-up issue, a later orchestration, or a recorded dismissal.",
    ...targets.flatMap((target) => [
      "",
      `## ${target === AFTER_RUN_TARGET ? "After the run" : `Free-text target: ${target}`}`,
      "",
      ...deferrals.filter((deferral) => deferral.target === target).flatMap(({ identity, wave, reason, claim }) => [
        `- **${identity}** (deferred in Wave ${wave}) ${claim}`,
        `  - Deferred because: ${reason}`,
      ]),
    ]),
    "",
  ].join("\n");
}

/**
 * What retiring `graph` publishes at `nowMs`: its archive, and, when any
 * deferral outlives the run, `deferred_advisories-<issue>-<stamp>.md` beside it.
 */
export function completionArchive(graph: Pick<TaskGraph, "github_issue" | "tasks" | "advisory_dispositions">, nowMs: number): CompletionArchive {
  const archiveLeaf = completedGraphArchiveLeaf(graph, nowMs);
  const leftover = leftoverDeferrals(graph);
  const companions = leftover.length === 0 ? [] : [Object.freeze({
    leaf: archiveLeaf.replace(/^completed_task_graph-/, "deferred_advisories-").replace(/\.json$/, ".md"),
    text: renderLeftoverDeferrals(graph.github_issue, leftover),
  })];
  return Object.freeze({ archiveLeaf, companions: Object.freeze(companions) });
}
