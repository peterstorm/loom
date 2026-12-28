/**
 * Which byte comparison a Task's Proof uses over its declared artifacts, and
 * which observed changes that comparison judges. Population, the State File
 * load boundary, settlement and reconcile all ask here, so a Task's stored
 * obligations and the evidence they are evaluated against cannot disagree.
 * Pure.
 */
import { taskRolePolicy } from "./distill-task";
import { declaredDeletions } from "./declared-deletions";
import { mayChangeFiles } from "./may-change-files";
import type { NonEmpty } from "./orchestration-contract";
import type { ArtifactScopeInput, DeclaredArtifactExpectation, TaskFileScope } from "./proof-obligations";
import { reopenProofScope, type ReopenScope } from "./reopen-scope";

/** What the choice reads of a Task; a raw State File record qualifies before it is proven. */
export type ArtifactExpectationSource = Readonly<{ agent?: unknown; implementation_attestation?: unknown }>;

/**
 * A Task's `DeclaredArtifactExpectation`: `preserved` for a Distill Task
 * (ADR-0068), `attested` for a Task in attestation mode, `changed` otherwise.
 *
 * A Distill Task in attestation mode is illegal. The State File load boundary
 * refuses it and `armImplementationAttestation` never produces it, so the
 * order of the two tests is unobservable on a loaded Task.
 */
export function taskArtifactExpectation(task: ArtifactExpectationSource): DeclaredArtifactExpectation {
  if (taskRolePolicy(task).declaredArtifacts === "preserved") return "preserved";
  return task.implementation_attestation === true ? "attested" : "changed";
}

/** What `declaredTaskFiles` reads of a Task: its id, files, Declared Deletions and the expectation's fields. */
export type DeclaredTaskFilesSource = ArtifactExpectationSource &
  Readonly<{ id: string; file_list?: readonly string[]; deleted_files?: readonly string[] }>;

/**
 * A Task as the Test-File Task rule (`testFileTaskFiles`) reads it: its
 * `file_list`, its Declared Deletions and its `taskArtifactExpectation`, so
 * the duty rule and the Proof derivation ask one rule of the same facts.
 */
export const declaredTaskFiles = (task: DeclaredTaskFilesSource): TaskFileScope => Object.freeze({
  id: task.id,
  fileList: task.file_list ?? [],
  deleted: declaredDeletions(task),
  expectation: taskArtifactExpectation(task),
});

/** What `taskArtifactScope` reads: the expectation's fields, a parsed reopen scope and the May-Change Files. */
export type ArtifactScopeSource = ArtifactExpectationSource &
  Readonly<{ reopen_scope?: ReopenScope; may_change_files?: readonly string[] }>;

/**
 * What a Task's declared artifacts owe, as the Proof derivation takes it: a
 * tests-only reopening's scope (ADR-0093), a comments-only one's (ADR-0149)
 * or a refactor one's (ADR-0151) while one is in force; else a
 * Test-File Task's test files (ADR-0144); else its
 * `DeclaredArtifactExpectation`, with its May-Change Files (ADR-0174) when
 * that is `changed`. Every derivation of a Task's obligations
 * spreads this, so none can derive a tests-only Task's Proof as a full
 * re-implementation's. Task Reopening and the State File refuse a tests-only
 * scope on a Distill Task or an attesting one.
 *
 * `testFileTask` is the Test-File Task answer: `testFileTaskFiles` where a
 * Proof is derived (population, `add-task`, re-scope, revalidation, the State
 * File's check), `testFileTaskOfProof` where a frozen Proof is judged
 * (settlement, reconcile). It is never re-guarded here: `testFileTaskFiles`
 * already answers null for any Task whose expectation is not `changed`, the
 * answer the duty rule gives too, and a frozen Proof records only what that
 * rule derived.
 */
export function taskArtifactScope(task: ArtifactScopeSource, testFileTask: NonEmpty<string> | null): ArtifactScopeInput {
  const scope = task.reopen_scope;
  if (scope !== undefined) return { proofScope: reopenProofScope(scope) };
  if (testFileTask !== null) return { proofScope: { kind: "test-file-task", testFiles: testFileTask } };
  const declaredArtifactExpectation = taskArtifactExpectation(task);
  const mayChange = mayChangeFiles(task);
  return declaredArtifactExpectation === "changed" && mayChange.length > 0
    ? { declaredArtifactExpectation, mayChange }
    : { declaredArtifactExpectation };
}

/** The observations of changed declared artifacts a settlement holds. */
export type ObservedArtifactChanges<Path extends string> = Readonly<{
  /** Every declared path whose bytes differ from the attempt baseline, reported or not. */
  attemptScope: readonly Path[];
  /** Declared paths whose bytes differ from the first Task baseline. */
  cumulative: readonly Path[];
  /** Declared paths whose bytes differ from a tests-only or refactor reopening's baseline; empty without one. */
  sinceReopen: readonly Path[];
  /** A comments-only scope's implementation files that changed since the Review Basis beyond their comments; empty without one. */
  beyondComments: readonly Path[];
}>;

/**
 * The changed paths a Proof under `scope` is evaluated against.
 *
 * - `changed` reads the cumulative delta against the first Task baseline, so
 *   an earlier attempt's production still counts on a verify-only retry.
 * - `attested` reads the attempt's own raw delta: the work predates the
 *   attempt, and an unreported write must surface as drift.
 * - `preserved` reads the attempt's own raw delta too. `behaviour-preserved`
 *   asks what THIS attempt changed: the cumulative delta is the siblings'
 *   implementation, which would make every distill pass owe tests for code it
 *   never touched, and a transcript-attributed set would let an unreported
 *   write settle as `unchanged`.
 * - a tests-only scope (ADR-0093) reads the raw delta against the reopening's
 *   baseline: the cumulative delta holds the original implementation, which
 *   would read as a production write, and the attempt's own delta would let a
 *   retry hide its predecessor's production write.
 * - a Test-File Task (ADR-0144) reads the cumulative delta, as `changed` does:
 *   it has no earlier implementation to miscount, and an earlier attempt's
 *   test change still counts on a verify-only retry.
 * - a comments-only scope (ADR-0149) reads its implementation files that
 *   changed beyond their comments since the Review Basis: what its one scope
 *   obligation judges. A comment change, a documentation change and a test
 *   change are not in it, and a retry is measured from the same basis.
 * - a refactor scope (ADR-0151) reads the raw delta against the reopening's
 *   baseline, as a tests-only scope does: its `implementation-changed`
 *   obligation asks what changed since the reopening, on every attempt.
 */
export function proofArtifactChanges<Path extends string>(
  scope: ArtifactScopeInput,
  changes: ObservedArtifactChanges<Path>,
): readonly Path[] {
  const judgedBy = scope.proofScope === undefined ? scope.declaredArtifactExpectation : scope.proofScope.kind;
  switch (judgedBy) {
    case "tests-only":
    case "refactor":
      return changes.sinceReopen;
    case "comments-only":
      return changes.beyondComments;
    case "test-file-task":
    case "changed":
      return changes.cumulative;
    case "attested":
    case "preserved":
      return changes.attemptScope;
    default: {
      const unreachable: never = judgedBy;
      return unreachable;
    }
  }
}
