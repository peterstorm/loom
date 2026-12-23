/**
 * Which bytes an Implementation Attempt's test runs must show (ADR-0127,
 * loom#323), judged against a run's Run Scope (`run-scope.ts`), and which
 * bytes an attempt is judged on at all: `attemptScope` is that one set, the
 * attesting Bash guard holds it still and `liveAttemptScope` names what
 * `helper run-tests` captures from it.
 *
 * - an attesting attempt changes nothing, so every run it counts must show
 *   the whole attempt baseline (`runShowsAttemptBaseline`);
 * - an implementing attempt's I6 red claims the code before this Task's
 *   implementation, so it must show each implementation file at the attempt
 *   baseline or at the Task's proof baseline (`runShowsPreImplementationBytes`).
 *
 * A run whose scope was not observed shows nothing, so wherever bytes are
 * required it fails closed. Pure.
 */

import { match } from "ts-pattern";
import { parseTaskBaselineField, type ArtifactBaseline, type DeclaredArtifactBaseline } from "./artifact-baseline";
import { nonEmpty, type NonEmpty } from "./orchestration-contract/identity";
import { entryFor, observedBytes, shownBytes, shows, type RunScope } from "./run-scope";

type DeclaredBaseline = ArtifactBaseline<"declared-artifact">;

/** Whether the run shows every artifact of `baseline` with exactly its baseline bytes. */
export function runShowsAttemptBaseline(scope: RunScope, baseline: DeclaredBaseline): boolean {
  const shown = shownBytes(scope);
  return shown !== null && baseline.every((entry) => shows(shown, entry));
}

/** A Task baseline field as read: recorded, never recorded, or recorded but unreadable, with why. */
export type BaselineRead =
  | Readonly<{ kind: "recorded"; baseline: DeclaredBaseline }>
  | Readonly<{ kind: "absent" }>
  | Readonly<{ kind: "malformed"; reason: string }>;

/** A baseline field that holds no baseline: never recorded, or unreadable. */
export type BaselineDefect = Exclude<BaselineRead, Readonly<{ kind: "recorded" }>>;

/**
 * The bytes one attempt's runs are judged against, read from its Task, one
 * variant per role and binding:
 * - `attesting`: the attempt changes nothing, so every run must show the
 *   attempt baseline;
 * - `attesting-unbound`: armed for attestation with no readable attempt
 *   baseline, so none of its runs can count;
 * - `implementing`: an I6 red must show each implementation file at the
 *   attempt baseline or, when it is recorded, the proof baseline
 *   (`artifact_baseline`, the Task's first), the bytes an I6 retry restores.
 *   A malformed proof baseline keeps why, and binds the red to the attempt
 *   baseline alone;
 * - `implementing-unbound`: no readable attempt baseline, so no run shows
 *   the red it needs; every other run still counts.
 */
export type AttemptBytes =
  | Readonly<{ kind: "attesting"; attempt: DeclaredBaseline }>
  | Readonly<{ kind: "attesting-unbound"; attempt: BaselineDefect }>
  | Readonly<{ kind: "implementing"; attempt: DeclaredBaseline; proof: BaselineRead }>
  | Readonly<{ kind: "implementing-unbound"; attempt: BaselineDefect }>;

/** What `attemptBytesOf` reads of a Task. */
export type AttemptBytesSource = Readonly<{
  implementation_attestation?: true;
  attempt_artifact_baseline?: readonly DeclaredArtifactBaseline[];
  artifact_baseline?: readonly DeclaredArtifactBaseline[];
}>;

const ABSENT: BaselineDefect = Object.freeze({ kind: "absent" });

/** One declared-artifact baseline field of a Task, as read. */
function readBaseline(
  task: Pick<AttemptBytesSource, "attempt_artifact_baseline" | "artifact_baseline">,
  field: "attempt_artifact_baseline" | "artifact_baseline",
  label: string,
): BaselineRead {
  const parsed = parseTaskBaselineField(task, field, field);
  if (parsed === undefined) return ABSENT;
  return parsed.ok
    ? Object.freeze({ kind: "recorded", baseline: parsed.value })
    : Object.freeze({ kind: "malformed", reason: `the ${label} baseline is malformed: ${parsed.errors.join("; ")}` });
}

/**
 * The Task's proof baseline (`artifact_baseline`, its first) as read: the
 * bytes an implementing attempt's I6 red may show beside its attempt
 * baseline, and so the state the I6 repair returns the Task's own files to.
 */
export const proofBaselineOf = (task: Pick<AttemptBytesSource, "artifact_baseline">): BaselineRead =>
  readBaseline(task, "artifact_baseline", "proof");

export function attemptBytesOf(task: AttemptBytesSource): AttemptBytes {
  const attempt = readBaseline(task, "attempt_artifact_baseline", "attempt");
  if (task.implementation_attestation === true) {
    return attempt.kind === "recorded"
      ? Object.freeze({ kind: "attesting", attempt: attempt.baseline })
      : Object.freeze({ kind: "attesting-unbound", attempt });
  }
  return attempt.kind === "recorded"
    ? Object.freeze({ kind: "implementing", attempt: attempt.baseline, proof: proofBaselineOf(task) })
    : Object.freeze({ kind: "implementing-unbound", attempt });
}

/**
 * Whether a run may count as evidence for an attempt at all: an attesting
 * attempt's run only when it shows the whole attempt baseline, and none when
 * the attesting Task's baseline cannot be read; an implementing attempt's
 * run always (its I6 red is bound separately, by
 * `runShowsPreImplementationBytes`).
 */
export function runCountsForAttempt(scope: RunScope, bytes: AttemptBytes): boolean {
  return match(bytes)
    .with({ kind: "attesting" }, ({ attempt }) => runShowsAttemptBaseline(scope, attempt))
    .with({ kind: "attesting-unbound" }, () => false)
    .with({ kind: "implementing" }, { kind: "implementing-unbound" }, () => true)
    .exhaustive();
}

/** The baselines an I6 red may show an implementation file at: the attempt's, and the proof's when it is recorded. */
const preImplementationBaselines = (bytes: AttemptBytes): readonly DeclaredBaseline[] =>
  match(bytes)
    .returnType<readonly DeclaredBaseline[]>()
    .with({ kind: "attesting" }, ({ attempt }) => [attempt])
    .with({ kind: "implementing" }, ({ attempt, proof }) => proof.kind === "recorded" ? [attempt, proof.baseline] : [attempt])
    .with({ kind: "attesting-unbound" }, { kind: "implementing-unbound" }, () => [])
    .exhaustive();

/**
 * What one run shows of one implementation file, measured against the
 * pre-implementation baselines (ADR-0127, ADR-0154):
 * - `pre-implementation`: its bytes are those of some baseline;
 * - `written`: its bytes were observed, every baseline records the file, and
 *   none holds those bytes;
 * - `not-shown`: the run holds no bytes for it (it moved while the runner
 *   ran, or the scope never named it), or a baseline records no entry for it.
 */
type ImplementationFileBytes = "pre-implementation" | "written" | "not-shown";

/**
 * The one per-file reading both byte rules derive from, or null when the run
 * shows no bytes at all: its scope was unobserved, or the attempt is unbound.
 */
function preImplementationReading(scope: RunScope, bytes: AttemptBytes): ((file: string) => ImplementationFileBytes) | null {
  const shown = shownBytes(scope);
  const baselines = preImplementationBaselines(bytes);
  if (shown === null || baselines.length === 0) return null;
  return (file) => {
    if (entryFor(shown, file) === undefined) return "not-shown";
    const entries = baselines.map((baseline) => entryFor(baseline, file));
    if (entries.some((entry) => entry !== undefined && shows(shown, entry))) return "pre-implementation";
    return entries.every((entry) => entry !== undefined) ? "written" : "not-shown";
  };
}

/**
 * Whether an I6 red ran over the code before this Task's implementation:
 * each implementation file holds its attempt-baseline bytes or its
 * proof-baseline bytes. A file the Task creates is missing in both, so its
 * absence is exactly that file's pre-implementation state (FR-007a). A run
 * after an implementation file was deleted, moved away or rewritten shows
 * neither, whatever was put back afterwards. An unbound attempt shows none.
 */
export function runShowsPreImplementationBytes(
  scope: RunScope,
  bytes: AttemptBytes,
  implementationFiles: readonly string[],
): boolean {
  const reading = preImplementationReading(scope, bytes);
  return reading !== null && implementationFiles.every((file) => reading(file) === "pre-implementation");
}

/**
 * The first implementation file this run shows written (loom#397): its bytes
 * were observed and match the entry of no pre-implementation baseline (the
 * attempt's, nor the proof's when recorded). The run therefore ran after a
 * write to it, whatever made the write: an Edit, a script, `sed -i`, a
 * formatter. The bytes are their own witness, so a write the ledger never
 * saw still counts.
 *
 * It fails closed toward "no witness": an unobserved scope, a file that moved
 * during the run, an unbound attempt, or a baseline that records no entry
 * for the file shows no write, and the judge then has only the ledger's
 * FileWrite facts. Null when no implementation file is shown written.
 */
export function implementationFileShownWritten(
  scope: RunScope,
  bytes: AttemptBytes,
  implementationFiles: readonly string[],
): string | null {
  const reading = preImplementationReading(scope, bytes);
  return reading === null ? null : implementationFiles.find((file) => reading(file) === "written") ?? null;
}

/** What `attemptScope` reads of a Task. */
export type AttemptScopeSource = Readonly<{
  file_list?: readonly string[];
  files_modified?: readonly string[];
  attempt_artifact_baseline?: readonly DeclaredArtifactBaseline[];
}>;

/**
 * The paths one attempt is judged on: its declared files, the files its
 * earlier attempts modified (the Task-local Byte Scope) and every artifact
 * its attempt baseline captured, each once, in first-seen order. The one
 * definition both the attesting Bash guard (which holds them still) and the
 * Run Scope capture (which observes them around a run) read, so neither can
 * protect a byte the other does not judge.
 */
export function attemptScope(task: AttemptScopeSource): readonly string[] {
  return Object.freeze([...new Set([
    ...(task.file_list ?? []),
    ...(task.files_modified ?? []),
    ...(task.attempt_artifact_baseline ?? []).map(({ artifact }) => artifact),
  ])]);
}

/** What `liveAttemptScope`, `attestedScopeDrift` and `implementationBaselineDefects` read of a Task. */
export type LiveAttemptTask = Readonly<{ id: string }> & AttemptBytesSource & AttemptScopeSource;

/**
 * Every path any attempt is judged on: the `attemptScope` of each Task that
 * holds an attempt baseline (one an attempt has begun on), each path once,
 * in first-seen order.
 */
export function liveAttemptScope(tasks: readonly LiveAttemptTask[]): readonly string[] {
  return Object.freeze([...new Set(tasks.flatMap((task) => task.attempt_artifact_baseline === undefined ? [] : attemptScope(task)))]);
}

/**
 * Why a run counts for one attesting Task's attempt not at all:
 * - `differs`: the run does not show these baseline artifacts at their
 *   baseline bytes (one or more, by construction);
 * - `unobserved`: the run's scope was not observed, with why, so it shows no
 *   bytes at all;
 * - `unbound`: the Task's attempt baseline is recorded but cannot be read,
 *   with why. An attesting Task that records none has no attempt begun, so
 *   no run is its evidence and none is named: admission still counts none.
 */
export type AttestedScopeDrift =
  | Readonly<{ kind: "differs"; taskId: string; artifacts: NonEmpty<string> }>
  | Readonly<{ kind: "unobserved"; taskId: string; reason: string }>
  | Readonly<{ kind: "unbound"; taskId: string; reason: string }>;

/** The attesting Tasks this run is no evidence for, each with why. */
export function attestedScopeDrift(tasks: readonly LiveAttemptTask[], scope: RunScope): readonly AttestedScopeDrift[] {
  return Object.freeze(tasks.flatMap((task): readonly AttestedScopeDrift[] => {
    const bytes = attemptBytesOf(task);
    if (bytes.kind === "attesting-unbound") {
      return bytes.attempt.kind === "malformed" ? [Object.freeze({ kind: "unbound", taskId: task.id, reason: bytes.attempt.reason })] : [];
    }
    if (bytes.kind !== "attesting") return [];
    if (scope.kind === "unobserved") return [Object.freeze({ kind: "unobserved", taskId: task.id, reason: scope.reason })];
    const shown = observedBytes(scope);
    const differing = nonEmpty(bytes.attempt.filter((entry) => !shows(shown, entry)).map(({ artifact }): string => artifact));
    return differing === null ? [] : [Object.freeze({ kind: "differs", taskId: task.id, artifacts: differing })];
  }));
}

/** An implementing Task whose attempt or proof baseline is recorded but cannot be read, with why. */
export type ImplementationBaselineDefect = Readonly<{ taskId: string; baseline: "attempt" | "proof"; reason: string }>;

/**
 * The implementing Tasks whose recorded baselines cannot be read: an I6 red
 * then counts only over the attempt baseline (a malformed proof baseline),
 * or never (a malformed attempt baseline). A baseline never recorded is not
 * a defect: a Task no attempt has begun on records none.
 */
export function implementationBaselineDefects(tasks: readonly LiveAttemptTask[]): readonly ImplementationBaselineDefect[] {
  return Object.freeze(tasks.flatMap((task): readonly ImplementationBaselineDefect[] => {
    const bytes = attemptBytesOf(task);
    if (bytes.kind === "implementing-unbound" && bytes.attempt.kind === "malformed") {
      return [Object.freeze({ taskId: task.id, baseline: "attempt", reason: bytes.attempt.reason })];
    }
    if (bytes.kind === "implementing" && bytes.proof.kind === "malformed") {
      return [Object.freeze({ taskId: task.id, baseline: "proof", reason: bytes.proof.reason })];
    }
    return [];
  }));
}
