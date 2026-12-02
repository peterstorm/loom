/**
 * Which reserved spawn slots came back without their result.
 *
 * A reservation is the authoritative expected batch. Pi may return a shorter or
 * reordered results array after a child disappears, so every gate-owned slot
 * has to be reconciled against what actually arrived. Matching is positional:
 * reordered entries are missing or mismatched at their reserved slots, never
 * re-associated by identity. Otherwise stale review or spec-check evidence
 * stays authoritative and the wave gate reads it as green.
 *
 * Pure by construction: no state manager, no filesystem, no stderr. The shell
 * owns result I/O and delegates only positional reconciliation to this module.
 */

import { REVIEW_SUB_AGENTS } from "../engine/src/core/agent-catalog-projections";
import { stripNamespace } from "../engine/src/utils/strip-namespace";
import { type TaskExecutionSpawn } from "../engine/src/core/validate-task-execution";
import type { ImplementationAttemptAuthority } from "../engine/src/core/implementation-completion";
import { extractTaskId } from "../engine/src/utils/extract-task-id";
import {
  parsePiSubagentResults,
  renderPiLauncherSignal,
  type PiLauncherSignal,
  type PiSubagentResultEntry,
} from "./subagent-result-batch";

/**
 * The reservation fields the classification actually reads.
 *
 * `kind` is the current closed lifecycle union, not a bare `string`: this
 * prevents misspelled construction values. The classifier deliberately groups
 * every existing non-`standalone` arm; adding a lifecycle arm therefore requires
 * explicit review of that grouping rather than relying on exhaustiveness here.
 */
export type ReservedResultItem = Readonly<{
  agentType: string;
  taskId: string | null;
  kind: TaskExecutionSpawn["kind"];
}>;

export type PiImplementationAuthorityAlignment =
  | Readonly<{ ok: true; authoritiesBySlot: readonly (ImplementationAttemptAuthority | null)[] }>
  | Readonly<{ ok: false; error: string }>;

/**
 * Align the implementation-only ordered registration result back onto the
 * complete Pi spawn roster. Non-implementation slots deliberately carry null;
 * an implementation slot may never fall back to prompt/result inference.
 */
export function alignPiImplementationAuthorities(
  items: readonly Readonly<{ agent: string; task: string }>[],
  spawns: readonly TaskExecutionSpawn[],
  authorities: readonly ImplementationAttemptAuthority[],
): PiImplementationAuthorityAlignment {
  if (items.length !== spawns.length) {
    return { ok: false, error: "Pi spawn roster and execution classification lengths differ" };
  }
  const aligned: (ImplementationAttemptAuthority | null)[] = [];
  let authorityIndex = 0;
  for (const [index, spawn] of spawns.entries()) {
    if (spawn.kind !== "implementation") {
      aligned.push(null);
      continue;
    }
    const authority = authorities[authorityIndex++];
    const promptTaskId = extractTaskId(items[index]?.task ?? "");
    if (authority === undefined) {
      return { ok: false, error: `implementation spawn slot ${index + 1} has no returned attempt authority` };
    }
    if (promptTaskId === null || authority.taskId !== promptTaskId) {
      return {
        ok: false,
        error: `implementation spawn slot ${index + 1} Task binding does not match returned authority ${authority.taskId}`,
      };
    }
    aligned.push(authority);
  }
  if (authorityIndex !== authorities.length) {
    return { ok: false, error: "registration returned surplus implementation attempt authorities" };
  }
  return { ok: true, authoritiesBySlot: Object.freeze(aligned) };
}

/** One expected slot and the batch position its result should have occupied. */
export type MissingReservedResult<T extends ReservedResultItem> = Readonly<{
  item: T;
  index: number;
}>;

/**
 * The three categories are disjoint by construction, because
 * `orchestrationRunBound` selects between them: a run-bound batch reconciles
 * every slot as a run result, and only a NON-run-bound batch has gate-owned
 * review/spec-check evidence to invalidate.
 */
export type MissingReservedResults<T extends ReservedResultItem> = Readonly<{
  reviews: readonly MissingReservedResult<T>[];
  specChecks: readonly MissingReservedResult<T>[];
  runResults: readonly MissingReservedResult<T>[];
}>;

/**
 * Whether the parsed result at this batch position proves the reserved slot
 * arrived. Agent identity is always exact; a Task-bound reviewer must also name
 * the reserved Task. Wrong-Task review evidence is an absence for this slot so
 * the shell durably reconciles its missing evidence instead of stranding it.
 */
function returnedResultMatchesReservation(
  entries: readonly PiSubagentResultEntry[],
  index: number,
  item: ReservedResultItem,
): boolean {
  const entry = entries[index];
  if (entry?.ok !== true || stripNamespace(entry.result.agent) !== item.agentType) return false;
  return !REVIEW_SUB_AGENTS.has(item.agentType) || item.taskId === null || extractTaskId(entry.result.task) === item.taskId;
}

/**
 * What a reserved review/spec-check slot that never returned MEANS when no
 * TaskGraph was active at spawn.
 *
 * The persistence arm in `subagent-stop.ts` cannot run without a State File, and
 * that used to silence the entire reporting path: a reviewer that died without
 * returning produced no diagnostic at all, for exactly the unorchestrated
 * batches that have no other reporting route. Nothing can be recorded, so the
 * fact gets reported instead — recorded evidence and reported evidence are the
 * two outcomes, and neither one is silence.
 */
export function unrecordableMissingEvidenceDiagnostic(args: Readonly<{
  sessionId: string;
  reviews: number;
  specChecks: number;
}>): string {
  return `${args.reviews} reserved review result(s) and ${args.specChecks} reserved spec-check result(s) ` +
    `for session ${args.sessionId} never arrived and cannot be recorded as evidence_capture_failed: ` +
    "no TaskGraph was active at spawn";
}

const NO_REFUSED_SLOTS: ReadonlySet<number> = new Set();

/**
 * Every reserved slot whose result is absent or does not answer for it, by
 * category. A slot the batch's own dispatch guard refused before launch
 * (`dispatchRefusedSlots`, loom#226) is never one of them: the parent knows
 * why it has no result, and its attempt and request stay retriable.
 */
export function classifyMissingReservedResults<T extends ReservedResultItem>(
  items: readonly T[],
  rawResults: readonly unknown[],
  orchestrationRunBound: boolean,
  dispatchRefusedSlots: ReadonlySet<number> = NO_REFUSED_SLOTS,
): MissingReservedResults<T> {
  const entries = parsePiSubagentResults(rawResults);
  const missing = (predicate: (item: T) => boolean): readonly MissingReservedResult<T>[] =>
    Object.freeze(items.flatMap((item, index) =>
      !dispatchRefusedSlots.has(index) && predicate(item) && !returnedResultMatchesReservation(entries, index, item)
        ? [Object.freeze({ item, index })]
        : []));

  if (orchestrationRunBound) {
    // A run-bound batch owns its evidence through the Run Directory, so no
    // task-graph review or spec-check record is attributed here.
    return Object.freeze({
      reviews: Object.freeze([]),
      specChecks: Object.freeze([]),
      runResults: missing(() => true),
    });
  }
  return Object.freeze({
    reviews: missing((item) =>
      item.kind !== "standalone" && item.taskId !== null && REVIEW_SUB_AGENTS.has(item.agentType)),
    specChecks: missing((item) =>
      item.kind !== "standalone" && item.agentType === "spec-check-invoker"),
    runResults: Object.freeze([]),
  });
}

/** The two diagnostics one absent or unusable request-bound result raises:
 *  the processing error the parent reads, and the capture rejection the Run
 *  Directory records. */
export type MissingRunResultDiagnostics = Readonly<{ result: string; capture: string }>;

const TERMINAL_MISSING_CLAUSE = "no typed pre-prompt outcome exists; terminal capture rejection";

/**
 * The missing/mismatched branch's diagnostics, carrying what the launcher left
 * at the slot (loom#226): its cause line, stop reason and exit code, or that it
 * left nothing. The #27 fix carried the same signals on the agent-failed
 * branch; without them every infrastructure kill reads as an agent contract
 * failure.
 */
export function missingRunResultDiagnostics(
  index: number,
  agentType: string,
  signal: PiLauncherSignal,
): MissingRunResultDiagnostics {
  const launcher = renderPiLauncherSignal(signal);
  const slot = `request-bound result ${index + 1} for ${agentType}`;
  return Object.freeze({
    result: `${slot} was absent or unusable (${launcher}); ${TERMINAL_MISSING_CLAUSE}`,
    capture: `${slot} was missing or mismatched (${launcher}); ${TERMINAL_MISSING_CLAUSE}`,
  });
}

/**
 * Every reserved slot of a batch rejected as absent or unusable at once is a
 * shared-infrastructure signature, invisible from inside any one slot's
 * rejection: name it once, at batch level, with each distinct launcher cause.
 * `null` below two slots, or when any reserved slot was not rejected this way:
 * one slot is not a pattern, and a surviving sibling refutes it.
 */
export function allRunResultsRejectedNote(
  rejected: readonly PiLauncherSignal[],
  reservedSlots: number,
): string | null {
  if (reservedSlots < 2 || rejected.length !== reservedSlots) return null;
  const causes = [...new Set(rejected.map(renderPiLauncherSignal))];
  return `all ${reservedSlots} request-bound results in this batch were absent or unusable (${causes.join(" | ")}) — ` +
    "every slot rejected at once is a shared-infrastructure signature (a plugin checkout that moved mid-batch, " +
    `the launcher, the model endpoint), not ${reservedSlots} independent agent faults; ` +
    "read the launcher cause before dispatching again, and after a checkout move /reload and resume";
}
