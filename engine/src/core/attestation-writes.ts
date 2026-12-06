/**
 * Attestation is enforced, not instructed (ADR-0085, loom#199 Cause 6).
 *
 * A Task armed for attestation (`implementation_attestation`, `helper
 * orchestration attest`) has an implementation that is already judged: its
 * next attempt verifies and changes nothing. That used to be an instruction in
 * the brief. Agents edited anyway, and each edit surfaced only afterwards as
 * terminal drift. The edit guard now asks this module whether the calling
 * implementation Agent's Task may write, and refuses the write of an attesting
 * Task. Drift detection stays as the backstop.
 *
 * Its Bash calls are held by the same decision (ADR-0127, loom#323): an
 * attesting attempt's command that may write, move, delete or restore a file
 * of its scope is refused (`attestedBashRefusal`). Which paths a command may
 * write is the subagent authority guard's own judgment
 * (`decideSubagentAuthority`), asked again with the attempt's scope as the
 * protected paths, so there is one shell classifier, not two. The guard is
 * fast feedback; the Run Scope a test run records (`run-scope.ts`) is the
 * authority, since a guard cannot see every write (an interpreter, a script).
 *
 * Pure.
 */

import type { Task } from "../types";
import { decideSubagentAuthority, type SubagentAuthorityContext } from "./subagent-authority";

/** What the rule reads of a Task: its mode, and the paths its attempt is judged on. */
export type AttestationTask = Pick<Task, "id" | "implementation_attestation" | "file_list" | "files_modified" | "attempt_artifact_baseline">;

/** The TaskGraph's Tasks as the shell observed them, with where it read them, or why it could not. */
export type ObservedTasks =
  | Readonly<{ ok: true; tasks: readonly AttestationTask[]; graphPath: string }>
  | Readonly<{ ok: false; reason: string }>;

/**
 * Whether the implementation attempt of one Task may write:
 * - `implementing`: an ordinary attempt;
 * - `attesting`: armed for attestation, so it may not. It carries the
 *   attempt's scope (repository-relative, `attestedScopeOf`) and the TaskGraph
 *   it was read from, whose project root places that scope for the Bash guard;
 * - `unobservable`: the TaskGraph could not be read or does not hold the Task,
 *   with the cause. The guard fails closed on this.
 */
export type TaskWriteMode =
  | Readonly<{ kind: "implementing" }>
  | Readonly<{ kind: "attesting"; scope: readonly string[]; taskGraphPath: string }>
  | Readonly<{ kind: "unobservable"; reason: string }>;

const IMPLEMENTING: TaskWriteMode = Object.freeze({ kind: "implementing" });

/**
 * The paths an attesting attempt holds still: its declared files, the files
 * its earlier attempts modified (the Task-local Byte Scope) and every
 * artifact its attempt baseline captured, each once, in first-seen order.
 */
export function attestedScopeOf(task: AttestationTask): readonly string[] {
  return Object.freeze([...new Set([
    ...(task.file_list ?? []),
    ...(task.files_modified ?? []),
    ...(task.attempt_artifact_baseline ?? []).map(({ artifact }) => artifact),
  ])]);
}

/** The write mode of Task `taskId` in the observed TaskGraph. */
export function taskWriteMode(observed: ObservedTasks, taskId: string): TaskWriteMode {
  if (!observed.ok) return Object.freeze({ kind: "unobservable", reason: observed.reason });
  const task = observed.tasks.find(({ id }) => id === taskId);
  if (task === undefined) return Object.freeze({ kind: "unobservable", reason: `the TaskGraph holds no Task ${taskId}` });
  return task.implementation_attestation === true
    ? Object.freeze({ kind: "attesting", scope: attestedScopeOf(task), taskGraphPath: observed.graphPath })
    : IMPLEMENTING;
}

/** What every attestation refusal tells the Agent to do instead. */
const ATTESTATION_REMEDY =
  "No red run is owed, and the previous attempt's failure kinds are not this attempt's to satisfy: leave every file of " +
  "the Task as it was when this attempt began, run its tests over those bytes, and report what you find. If the code " +
  "is wrong, say so in your result instead of editing; the orchestrator reopens the Task for a real attempt.";

/** The refusal an attesting attempt's write meets, naming its Task. */
export const attestationWriteRefusal = (taskId: string): string =>
  `BLOCKED: ${taskId} is in attestation mode. Its implementation is already judged, so this attempt verifies and ` +
  `changes nothing, by a file tool or a shell command. ${ATTESTATION_REMEDY}`;

/**
 * The refusal of an attesting attempt's Bash command that may write, move,
 * delete or restore a file of its scope, or null when it may run.
 *
 * `scope` is the attempt's scope by absolute path, in every spelling the
 * shell might use. The paths a command may write are judged by
 * `decideSubagentAuthority` itself, over `context` with the scope as its only
 * protected paths: what it refuses there (a write, a move, a deletion, a
 * restore of a scope file or a directory above one, an unparseable command
 * naming one) is refused here. The bare engine test run, recognised by the
 * recorder's own rule (`isEngineTestRunCommand`), names the Task's test files
 * and reads them; it passes. Every other rule of the authority guard is the
 * authority pass's to apply, before this one.
 */
export function attestedBashRefusal(
  taskId: string,
  command: string,
  context: SubagentAuthorityContext,
  scope: readonly string[],
  isEngineTestRun: boolean,
): string | null {
  if (isEngineTestRun || scope.length === 0) return null;
  const decision = decideSubagentAuthority(command, {
    ...context,
    protectedDirectories: scope,
    runs: Object.freeze({ kind: "known", directories: [] }),
  });
  if (decision.kind === "allow") return null;
  const { refusal } = decision;
  const named = refusal.rule === "authority-path-write" || refusal.rule === "unreadable-script" ? ` (${refusal.path})` : "";
  return `BLOCKED: ${taskId} is in attestation mode, and \`${refusal.segment}\` may write, move, delete or restore ` +
    `a file of its scope${named}. An attesting attempt changes nothing, through Bash as through Edit and Write, not even ` +
    `for a moment: a test run over bytes this attempt put there is refused as evidence. ${ATTESTATION_REMEDY}`;
}

/** The refusal when the calling attempt's Task cannot be observed, with the cause, naming what is refused. */
export const unobservableWriteModeRefusal = (taskId: string, reason: string, refused = "the edit"): string =>
  `BLOCKED: cannot check whether ${taskId} is in attestation mode (${reason}); refusing ${refused}. ` +
  "Report this to the orchestrator: a corrupt or missing TaskGraph does not fix itself by retrying.";
