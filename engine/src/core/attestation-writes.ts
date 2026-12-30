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
 * of its scope is refused (`attestedBashRefusal`). The scope is
 * `attemptScope`, the one set the Run Scope capture observes too. Which paths
 * a command may write is the subagent authority guard's own protected-path
 * judgment (`decideProtectedPathWrite`), so there is one shell classifier,
 * not two. The guard is fast feedback; the Run Scope a test run records
 * (`run-scope.ts`) is the authority, since a guard cannot see every write
 * (an interpreter, a script).
 *
 * Pure.
 */

import type { Task } from "../types";
import { attemptScope } from "./attempt-bytes";
import { restorableFilesOf, type RestorableFiles } from "./i6-restore-scope";
import { failure, nonEmpty, success, type DomainResult, type NonEmpty } from "./orchestration-contract/identity";
import { TOO_MUCH_ADVICE } from "./shell-match-views";
import { decideProtectedPathWrite, type ProtectedPathContext } from "./subagent-authority";

/** What the rule reads of a Task: its mode, the paths its attempt is judged on, and what its brief's restore may name. */
export type AttestationTask =
  Pick<Task, "id" | "agent" | "implementation_attestation" | "file_list" | "files_modified" | "attempt_artifact_baseline" | "start_sha">;

/** The TaskGraph's Tasks as the shell observed them, with where it read them, or why it could not. */
export type ObservedTasks =
  | Readonly<{ ok: true; tasks: readonly AttestationTask[]; graphPath: string }>
  | Readonly<{ ok: false; reason: string }>;

/**
 * The paths an attesting attempt holds still, repository-relative: `held`,
 * never empty, or `empty`, its own state, for a Task that holds no file. The
 * Bash guard refuses every command of an empty scope but a bare engine
 * helper, so an attesting attempt is never silently unguarded.
 */
export type AttestedScope =
  | Readonly<{ kind: "held"; paths: NonEmpty<string> }>
  | Readonly<{ kind: "empty" }>;

declare const ABSOLUTE_SCOPE_PATH: unique symbol;
/** A scope path placed under the project root: absolute. Minted only by `placeAttestedScope`. */
export type AbsoluteScopePath = string & { readonly [ABSOLUTE_SCOPE_PATH]: true };

/** An attested scope by absolute path, in every spelling the shell might use. */
export type PlacedAttestedScope =
  | Readonly<{ kind: "held"; paths: NonEmpty<AbsoluteScopePath> }>
  | Readonly<{ kind: "empty" }>;

const EMPTY_SCOPE = Object.freeze({ kind: "empty" as const });

/**
 * Whether the implementation attempt of one Task may write:
 * - `implementing`: an ordinary attempt. It writes files, but no Git state of
 *   its project (ADR-0221), so it carries the TaskGraph it was read from, whose
 *   project that is, and what the one restore call of its brief may name;
 * - `attesting`: armed for attestation, so it may not. It carries the
 *   attempt's scope (`attestedScopeOf`) and the TaskGraph it was read from,
 *   whose project root places that scope for the Bash guard;
 * - `unobservable`: the TaskGraph could not be read or does not hold the Task,
 *   with the cause. The guard fails closed on this.
 */
export type TaskWriteMode =
  | Readonly<{ kind: "implementing"; restorable: RestorableFiles; taskGraphPath: string }>
  | Readonly<{ kind: "attesting"; scope: AttestedScope; taskGraphPath: string }>
  | Readonly<{ kind: "unobservable"; reason: string }>;

/** The paths an attesting attempt holds still: its `attemptScope`, the one set the Run Scope capture observes too. */
export function attestedScopeOf(task: AttestationTask): AttestedScope {
  const paths = nonEmpty(attemptScope(task));
  return paths === null ? EMPTY_SCOPE : Object.freeze({ kind: "held", paths });
}

/**
 * `scope` placed under the project root `root`: each path joined to it, then
 * every spelling `spellings` gives of that, each once, absolute ones only.
 * Refused when `root` is not absolute, since a relative path protects nothing.
 */
export function placeAttestedScope(
  scope: AttestedScope,
  root: string,
  spellings: (path: string) => readonly string[],
): DomainResult<PlacedAttestedScope, string> {
  if (!isAbsoluteScopePath(root)) return failure(`the project root ${root} is not an absolute path`);
  if (scope.kind === "empty") return success(EMPTY_SCOPE);
  const base = root.endsWith("/") ? root.slice(0, -1) : root;
  const spelled = scope.paths
    .map((path) => `${base}/${path}`)
    .flatMap((path) => [path, ...spellings(path)])
    .filter(isAbsoluteScopePath);
  const paths = nonEmpty([...new Set(spelled)]);
  // Every scope path joined to an absolute root is absolute, so a held scope places at least one path.
  return paths === null
    ? failure(`no absolute path places the scope under ${root}`)
    : success(Object.freeze({ kind: "held", paths }));
}

const isAbsoluteScopePath = (path: string): path is AbsoluteScopePath => path.startsWith("/");

/**
 * An attesting attempt's Bash command: a bare engine helper that reads the
 * scope and writes nothing in it, or any other shell text. The helpers are the
 * engine test run (`isEngineTestRunCommand`) and the Problem Report
 * (`isProblemReportCommand`, ADR-0178), which names a file without opening it.
 */
export type AttestedBashCommand =
  | Readonly<{ kind: "engine-helper" }>
  | Readonly<{ kind: "shell"; text: string }>;

/** The write mode of Task `taskId` in the observed TaskGraph. */
export function taskWriteMode(observed: ObservedTasks, taskId: string): TaskWriteMode {
  if (!observed.ok) return Object.freeze({ kind: "unobservable", reason: observed.reason });
  const task = observed.tasks.find(({ id }) => id === taskId);
  if (task === undefined) return Object.freeze({ kind: "unobservable", reason: `the TaskGraph holds no Task ${taskId}` });
  return task.implementation_attestation === true
    ? Object.freeze({ kind: "attesting", scope: attestedScopeOf(task), taskGraphPath: observed.graphPath })
    : Object.freeze({ kind: "implementing", restorable: restorableFilesOf(task, observed.tasks), taskGraphPath: observed.graphPath });
}

/** What every attestation refusal tells the Agent to do instead. */
const ATTESTATION_REMEDY =
  "No red run is owed, and the previous attempt's failure kinds are not this attempt's to satisfy: leave every file of " +
  "the Task as it was when this attempt began, run its tests over those bytes, and report what you find. If the code " +
  "is wrong, report it with the brief's `helper report-problem` command and say so in your result instead of editing; the orchestrator reopens the Task for a real attempt.";

/** The refusal an attesting attempt's write meets, naming its Task. */
export const attestationWriteRefusal = (taskId: string): string =>
  `BLOCKED: ${taskId} is in attestation mode. Its implementation is already judged, so this attempt verifies and ` +
  `changes nothing, by a file tool or a shell command. ${ATTESTATION_REMEDY}`;

/**
 * The refusal of an attesting attempt's Bash command that may write, move,
 * delete or restore a file of its scope, or null when it may run.
 *
 * The bare engine test run names the Task's test files and reads them, and the
 * bare Problem Report opens none; both pass. Any other command over a held
 * scope is judged by the subagent authority guard's protected-path judgment
 * (`decideProtectedPathWrite`), which fails closed on a command it cannot read
 * as leaving the scope alone.
 * An empty scope holds no file to judge a command against, so every other
 * command is refused, saying so. The authority guard's own rules are the
 * authority pass's to apply, before this one.
 */
export function attestedBashRefusal(
  taskId: string,
  command: AttestedBashCommand,
  context: ProtectedPathContext,
  scope: PlacedAttestedScope,
): string | null {
  if (command.kind === "engine-helper") return null;
  if (scope.kind === "empty") {
    return `BLOCKED: ${taskId} is in attestation mode, but its attempt holds no file (no declared file, no earlier ` +
      "modified file and no attempt-baseline artifact), so no command can be judged against its bytes: only the bare " +
      "engine test run (`helper run-tests`) and the bare problem report (`helper report-problem`) run. Report this to the orchestrator: an attesting Task with no file has " +
      "nothing to attest.";
  }
  const write = decideProtectedPathWrite(command.text, context, scope.paths);
  if (write === null) return null;
  if (write.kind === "too-much") {
    return `BLOCKED: ${taskId} is in attestation mode, and \`${write.segment}\` can expand in more ways than the guard reads, ` +
      `so the guard cannot tell whether it leaves the files of its scope alone. ${TOO_MUCH_ADVICE}`;
  }
  const named = write.path === null ? "" : ` (${write.path})`;
  return `BLOCKED: ${taskId} is in attestation mode, and \`${write.segment}\` may write, move, delete or restore ` +
    `a file of its scope${named}. An attesting attempt changes nothing, through Bash as through Edit and Write, not even ` +
    `for a moment: a test run over bytes this attempt put there is refused as evidence. ${ATTESTATION_REMEDY}`;
}

/** The refusal when the calling attempt's Task cannot be observed, with the cause, naming what is refused. */
export const unobservableWriteModeRefusal = (taskId: string, reason: string, refused = "the edit"): string =>
  `BLOCKED: cannot check whether ${taskId} is in attestation mode (${reason}); refusing ${refused}. ` +
  "Report this to the orchestrator: a corrupt or missing TaskGraph does not fix itself by retrying.";
