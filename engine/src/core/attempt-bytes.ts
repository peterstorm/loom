/**
 * Which bytes an Implementation Attempt's test runs must show (ADR-0127,
 * loom#323), judged against a run's Run Scope (`run-scope.ts`), and how
 * that scope is made: `liveAttemptScope` names what `helper run-tests`
 * captures, and `runScopeOf` turns its two captures into the Run Scope.
 *
 * - an attesting attempt changes nothing, so every run it counts must show
 *   the whole attempt baseline (`runShowsAttemptBaseline`);
 * - an implementing attempt's I6 red claims the code before this Task's
 *   implementation, so it must show each implementation file at the attempt
 *   baseline or at the Task's proof baseline (`runShowsPreImplementationBytes`).
 *
 * A run without a Run Scope (an agent's own command, a receipt printed by an
 * earlier engine) shows nothing, so wherever bytes are required it fails
 * closed. Pure.
 */

import { match } from "ts-pattern";
import { parseTaskBaselineField, snapshotEquals, type ArtifactBaseline, type DeclaredArtifactBaseline } from "./artifact-baseline";
import { nonEmpty } from "./orchestration-contract/identity";
import { entryFor, shownBytes, shows, type RunScope } from "./run-scope";

type DeclaredBaseline = ArtifactBaseline<"declared-artifact">;

/**
 * The Run Scope of one run from the snapshot taken just before the runner
 * started and the one taken just after it exited. Steady when the two agree
 * byte for byte. Otherwise moved: every artifact either names that is not in
 * both with the same bytes is moved, and the rest are held, with their bytes.
 */
export function runScopeOf(before: DeclaredBaseline, after: DeclaredBaseline): RunScope {
  const held = after.filter((entry) => {
    const prior = entryFor(before, entry.artifact);
    return prior !== undefined && snapshotEquals(prior.snapshot, entry.snapshot);
  });
  const heldPaths = new Set<string>(held.map(({ artifact }) => artifact));
  const moved = nonEmpty([...new Set([...before, ...after].map(({ artifact }) => artifact))].filter((path) => !heldPaths.has(path)));
  return moved === null
    ? Object.freeze({ kind: "steady", artifacts: Object.freeze([...after]) })
    : Object.freeze({ kind: "moved", artifacts: Object.freeze(moved), held: Object.freeze(held) });
}

/** Whether the run shows every artifact of `baseline` with exactly its baseline bytes. */
export function runShowsAttemptBaseline(scope: RunScope | undefined, baseline: DeclaredBaseline): boolean {
  const shown = shownBytes(scope);
  return shown !== null && baseline.every((entry) => shows(shown, entry));
}

/**
 * The bytes one attempt's runs are judged against, read from its Task:
 * - `attesting`: the attempt changes nothing, so every run must show the
 *   attempt baseline;
 * - `implementing`: an I6 red must show each implementation file at the
 *   attempt baseline or the proof baseline (`artifact_baseline`, the Task's
 *   first), the bytes an I6 retry restores;
 * - `unbound`: the Task carries no readable attempt baseline, so no run can
 *   show anything it needs. `attesting` says whether the Task is armed for
 *   attestation, whose runs then count for nothing at all.
 */
export type AttemptBytes =
  | Readonly<{ kind: "attesting"; attempt: DeclaredBaseline }>
  | Readonly<{ kind: "implementing"; attempt: DeclaredBaseline; proof: DeclaredBaseline | null }>
  | Readonly<{ kind: "unbound"; attesting: boolean; reason: string }>;

/** What `attemptBytesOf` reads of a Task. */
export type AttemptBytesSource = Readonly<{
  implementation_attestation?: true;
  attempt_artifact_baseline?: readonly DeclaredArtifactBaseline[];
  artifact_baseline?: readonly DeclaredArtifactBaseline[];
}>;

export function attemptBytesOf(task: AttemptBytesSource): AttemptBytes {
  const attesting = task.implementation_attestation === true;
  const attempt = parseTaskBaselineField(task, "attempt_artifact_baseline", "attempt_artifact_baseline");
  if (attempt === undefined) return Object.freeze({ kind: "unbound", attesting, reason: "the Task records no attempt baseline" });
  if (!attempt.ok) return Object.freeze({ kind: "unbound", attesting, reason: `the attempt baseline is malformed: ${attempt.errors.join("; ")}` });
  if (attesting) return Object.freeze({ kind: "attesting", attempt: attempt.value });
  const proof = parseTaskBaselineField(task, "artifact_baseline", "artifact_baseline");
  return Object.freeze({ kind: "implementing", attempt: attempt.value, proof: proof?.ok === true ? proof.value : null });
}

/**
 * Whether a run may count as evidence for an attempt at all: an attesting
 * attempt's run only when it shows the whole attempt baseline, and none when
 * the attesting Task's baseline cannot be read; an implementing attempt's
 * run always (its I6 red is bound separately, by
 * `runShowsPreImplementationBytes`).
 */
export function runCountsForAttempt(scope: RunScope | undefined, bytes: AttemptBytes): boolean {
  return match(bytes)
    .with({ kind: "attesting" }, ({ attempt }) => runShowsAttemptBaseline(scope, attempt))
    .with({ kind: "implementing" }, () => true)
    .with({ kind: "unbound" }, ({ attesting }) => !attesting)
    .exhaustive();
}

/**
 * Whether an I6 red ran over the code before this Task's implementation:
 * each implementation file holds its attempt-baseline bytes or its
 * proof-baseline bytes. A file the Task creates is missing in both, so its
 * absence is exactly that file's pre-implementation state (FR-007a). A run
 * after an implementation file was deleted, moved away or rewritten shows
 * neither, whatever was put back afterwards.
 */
export function runShowsPreImplementationBytes(
  scope: RunScope | undefined,
  bytes: AttemptBytes,
  implementationFiles: readonly string[],
): boolean {
  const shown = shownBytes(scope);
  if (shown === null || bytes.kind === "unbound") return false;
  const proof = bytes.kind === "implementing" ? bytes.proof : null;
  return implementationFiles.every((file) =>
    [entryFor(bytes.attempt, file), entryFor(proof, file)].some((entry) => entry !== undefined && shows(shown, entry)));
}

/** What `liveAttemptScope` and `attestedScopeDrift` read of a Task. */
export type LiveAttemptTask = Readonly<{
  id: string;
  implementation_attestation?: true;
  attempt_artifact_baseline?: readonly DeclaredArtifactBaseline[];
}>;

/** Every artifact any live attempt is judged on (each Task's attempt baseline), each once, in first-seen order. */
export function liveAttemptScope(tasks: readonly LiveAttemptTask[]): readonly string[] {
  return Object.freeze([...new Set(tasks.flatMap((task) => (task.attempt_artifact_baseline ?? []).map(({ artifact }) => artifact)))]);
}

/** One attesting Task a run does not count for, and the artifacts that kept it from counting. */
export type AttestedScopeDrift = Readonly<{ taskId: string; artifacts: readonly string[] }>;

/**
 * The attesting Tasks this run is no evidence for: each whose attempt
 * baseline the run does not show, with every baseline artifact the run does
 * not show at its baseline bytes (all of them, for an unobserved scope).
 */
export function attestedScopeDrift(tasks: readonly LiveAttemptTask[], scope: RunScope): readonly AttestedScopeDrift[] {
  const shown = shownBytes(scope);
  return Object.freeze(tasks.flatMap((task): readonly AttestedScopeDrift[] => {
    const bytes = attemptBytesOf(task);
    if (bytes.kind !== "attesting" || runShowsAttemptBaseline(scope, bytes.attempt)) return [];
    const artifacts = bytes.attempt
      .filter((entry) => shown === null || !shows(shown, entry))
      .map(({ artifact }) => artifact);
    return [Object.freeze({ taskId: task.id, artifacts: Object.freeze(artifacts) })];
  }));
}
