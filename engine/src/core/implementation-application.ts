import { match } from "ts-pattern";
import {
  NEW_TEST_EVIDENCE_NOT_WRITTEN,
  storedNewTestEvidence,
  type NewTestEvidence,
  type Task,
  type TaskGraph,
  type TaskTestResult,
} from "../types";
import { nonEmptyOf, type NonEmpty } from "./orchestration-contract";
export { parseNewTestEvidence, type NewTestEvidence } from "../types";
import {
  DECLARED_ARTIFACT_BASELINE,
  attributedChangedArtifacts,
  changedDeclaredArtifacts,
  type DeclaredArtifactBaseline,
} from "./artifact-baseline";
import { artifactCovers } from "./path-coverage";
import {
  parseCanonicalArtifactBaseline,
  observedByteScope,
  parseImplementationObservation,
  settleImplementationAttempt,
  unavailableByteScope,
  type ImplementationAttemptAuthority,
  type ImplementationCompletionError,
  type ImplementationCompletionFailure,
  type IgnoredDelivery,
  type ImplementationCompletionTransition,
  type ImplementationInfrastructureFailure,
  type IsoInstant,
  type TaskByteScopeOutcome,
} from "./implementation-completion";
import { compareStrings } from "./ordering";
import { fail, type ParseResult } from "./parse-result";
import { isRecord } from "./plain-record";
import { changedBeyondComments, type CommentScopeFile } from "./reopen-scope";
import { parseCommentFingerprint, type CommentFingerprint } from "./reviewed-file";
import { samePlanPath } from "./plan-path-match";
import { environmentFault, type AttemptFault, type EnvironmentFault } from "./attempt-fault";
import { ENVIRONMENT_BLOCK_CAP, type EnvironmentBlockStanding } from "./environment-block-cap";
import {
  derivePendingTaskProof,
  frozenRedThenGreenEra,
  redThenGreenScope,
  taskRedThenGreenEra,
  testFileTaskFiles,
  testFileTaskOfProof,
  type ContractTaskObservation,
  type ProofEvaluationPolicy,
  type RedThenGreenScope,
} from "./proof-obligations";
import { collectProblemReports, type CollectedReports } from "./problem-report-collection";
import type { LedgerObservation, RedThenGreenObservation } from "./red-then-green-types";
import type { ChangedFileLint } from "./changed-file-lint";
import type { TestFilesPassObservation } from "./test-files-pass";
import type { DistillBaselineObservation } from "./distill-baseline";
import type { GreenBaselineObservation } from "./green-baseline";
import { invalidateTaskReview } from "./review-output";
import { parseReviewPath, type ReviewPath } from "./review-packet";
import { isUntouchedSkeleton } from "./skeleton/outcomes";
import type { SkeletonRecord } from "./skeleton/types";
import { declaredTaskFiles, proofArtifactChanges, taskArtifactScope } from "./task-artifact-expectation";
import type { FrozenTestFiles } from "./test-file-classification";
import type { FrozenVerificationManifest } from "./verification-manifest";
import { taskVerificationPolicy } from "./verification-policy";
import { newWaveGate, reconcileWaveBlock } from "./wave-gate-model";

const freeze = <const T extends object>(value: T): Readonly<T> => Object.freeze(value);
const frozenArray = <T>(values: readonly T[]): readonly T[] => Object.freeze([...values]);

declare const TASK_LOCAL_BYTE_OBSERVATION: unique symbol;

/**
 * One attempt's byte observation. Only `buildTaskLocalByteObservation` and
 * `unavailableTaskLocalByteObservation` mint it, and the brand carries the
 * relations between its fields that they hold by construction:
 * - `unresolvedRepositoryPaths` are among the paths `byteScope` names as
 *   written outside the scope, so an `accepted` scope carries none;
 * - an `observation-unavailable` scope invalidates
 *   (`taskBytesChangedOrUnobservable` and `invalidationBytesChanged` are true);
 * - `invalidationBytesChanged` is `taskBytesChangedOrUnobservable` or any
 *   unresolved repository path.
 */
export type TaskLocalByteObservation = TaskLocalByteObservationFields & Readonly<{ [TASK_LOCAL_BYTE_OBSERVATION]: true }>;

type TaskLocalByteObservationFields = Readonly<{
  /** The attempt's bytes against its allowed scope, as the oracle settles them. */
  byteScope: TaskByteScopeOutcome;
  /** Parser-proven paths whose bytes changed during this exact attempt. */
  attributedAttemptChangedPaths: readonly ReviewPath[];
  /** EVERY task-scope path whose bytes changed vs the attempt baseline —
   *  transcript attribution OR NOT. This is the attestation oracle: a
   *  verify-only child must leave these empty, and an unreported write is
   *  drift, never an attested pass. */
  attemptScopeChangedPaths: readonly ReviewPath[];
  /** Cumulative Task paths retained for audit/lint scope: prior attributions,
   *  this attempt's parser-proven changes, and every declared artifact whose
   *  bytes differ from the first Task baseline. */
  cumulativeModifiedPaths: readonly ReviewPath[];
  /** Declared paths whose bytes differ from the first Task baseline. */
  cumulativeProofArtifactChanges: readonly ReviewPath[];
  /** Declared paths whose bytes differ from a tests-only or refactor
   *  reopening's baseline (ADR-0093, ADR-0151): the delta those Proofs judge.
   *  Empty for a Task with neither scope. */
  reopenScopeChangedPaths: readonly ReviewPath[];
  /** A comments-only scope's implementation files whose bytes differ from
   *  their Review Basis fingerprint beyond comments (ADR-0149): what a
   *  comments-only Proof judges. Empty for a Task with no such scope. */
  commentScopeBeyondComments: readonly ReviewPath[];
  /** Task-scope bytes changed, or exact observation was unavailable. */
  taskBytesChangedOrUnobservable: boolean;
  /** Unowned foreign paths still different from the retained repository boundary. */
  unresolvedRepositoryPaths: readonly ReviewPath[];
  /** Task-local changes, unobservable exact bytes, or unresolved unowned foreign bytes invalidate. */
  invalidationBytesChanged: boolean;
}>;

export type TaskLocalObservationInput = Readonly<{
  attemptBaseline: unknown;
  currentAttemptScope: unknown;
  proofBaseline: unknown;
  currentProofScope: unknown;
  parserModifiedPaths: readonly unknown[];
  priorAttributedPaths: readonly unknown[];
  repositoryChangedPaths: readonly unknown[];
  siblingOwnedPaths: readonly unknown[];
  /** A tests-only or refactor Task's reopen baseline beside the current
   *  snapshot of its artifacts (ADR-0093, ADR-0151); absent for every other Task. The two travel
   *  together, so neither can be supplied without the other. */
  reopenScope?: Readonly<{ baseline: unknown; current: unknown }>;
  /** A comments-only Task's scope files beside the comment fingerprint the
   *  shell read of each one now, as `{path: fingerprint}` (ADR-0149); absent
   *  for every other Task. A file the shell did not fingerprint counts as
   *  changed beyond comments. */
  commentScope?: Readonly<{ files: readonly CommentScopeFile[]; current: unknown }>;
  /** Every skeleton the engine recorded writing, each beside what its path
   *  holds now (FR-012): bytes still equal to the record's are the engine's,
   *  never the implementer's. Required, so no caller can skip the
   *  subtraction by omission; a caller with nothing recorded passes
   *  `NO_ENGINE_SKELETONS`. */
  engineSkeletons: EngineSkeletonObservation;
}>;

/** One skeleton the engine recorded writing, paired with the raw-bytes digest
 *  its path holds now — `null` when the path holds no regular file. */
export type ObservedEngineSkeleton = Readonly<{
  record: SkeletonRecord;
  currentDigest: string | null;
}>;

/** Every engine skeleton record, each with its current digest. The record and
 *  its digest travel together, so neither can be supplied without the other. */
export type EngineSkeletonObservation = readonly ObservedEngineSkeleton[];

/** The observation for a graph that records no engine skeleton: it subtracts nothing. */
export const NO_ENGINE_SKELETONS: EngineSkeletonObservation = Object.freeze([]);

function parsePaths(raw: readonly unknown[], path: string):
  | Readonly<{ ok: true; value: readonly ReviewPath[] }>
  | Readonly<{ ok: false; errors: readonly string[] }> {
  const values: ReviewPath[] = [];
  const errors: string[] = [];
  raw.forEach((value, index) => {
    const parsed = parseReviewPath(value, `${path}[${index}]`);
    if (parsed.ok) values.push(parsed.value);
    else errors.push(...parsed.errors);
  });
  return errors.length === 0
    ? freeze({ ok: true, value: frozenArray([...new Set(values)].sort(compareStrings)) })
    : freeze({ ok: false, errors: frozenArray(errors) });
}

function compareExactBaselines(
  baseline: unknown,
  current: unknown,
  path: string,
): Readonly<{
  ok: true;
  baseline: readonly DeclaredArtifactBaseline[];
  current: readonly DeclaredArtifactBaseline[];
  changed: readonly ReviewPath[];
}> | Readonly<{ ok: false; errors: readonly string[] }> {
  // Both Task-local scopes (attempt and proof) are captured as declared-artifact
  // snapshots, so both sides parse under that one digest scheme.
  const parsedBaseline = parseCanonicalArtifactBaseline(baseline, `${path}.baseline`, DECLARED_ARTIFACT_BASELINE);
  const parsedCurrent = parseCanonicalArtifactBaseline(current, `${path}.current`, DECLARED_ARTIFACT_BASELINE);
  if (!parsedBaseline.ok || !parsedCurrent.ok) {
    return freeze({
      ok: false,
      errors: frozenArray([
        ...(parsedBaseline.ok ? [] : parsedBaseline.error.errors),
        ...(parsedCurrent.ok ? [] : parsedCurrent.error.errors),
      ]),
    });
  }
  const compared = changedDeclaredArtifacts(parsedBaseline.value, parsedCurrent.value);
  return compared.ok
    ? freeze({
        ok: true,
        baseline: parsedBaseline.value,
        current: parsedCurrent.value,
        changed: frozenArray(compared.value as readonly ReviewPath[]),
      })
    : freeze({ ok: false, errors: frozenArray(compared.errors) });
}


/** The current declared-artifact digest of `path`, or null when it holds no
 *  file bytes: it is missing, or it is a symlink (ADR-0141), whose target-text
 *  digest can never be the engine's skeleton bytes. */
const currentDigestOf = (scope: readonly DeclaredArtifactBaseline[], path: string): string | null => {
  const snapshot = scope.find(({ artifact }) => artifact === path)?.snapshot;
  return snapshot?.kind === "sha256" ? snapshot.digest : null;
};

/**
 * `paths` without those still holding engine-written skeleton bytes (FR-012).
 * Whether bytes are still the engine's is the one untouched-skeleton judgment
 * (`isUntouchedSkeleton`, INV-4) against the engine's record, read through the
 * plan-path rule: a path the engine never wrote, or one with no current
 * digest, never is. `digestNow` names which observation of the path's current
 * bytes this subtraction judges.
 */
function withoutEngineSkeletonBytes(
  paths: readonly ReviewPath[],
  skeletons: EngineSkeletonObservation,
  digestNow: (observed: ObservedEngineSkeleton, path: ReviewPath) => string | null,
): readonly ReviewPath[] {
  return frozenArray(paths.filter((path) => {
    const observed = skeletons.find(({ record }) => samePlanPath(record.path, path));
    return observed === undefined || !isUntouchedSkeleton(observed.record, digestNow(observed, path), null);
  }));
}

/**
 * Build the attempt's byte observation and its byte-scope outcome from already-observed snapshots.
 * Repository movement is classified against locked Wave ownership. It never
 * grants attribution: allowed paths stay Task-local, sibling paths are inert,
 * and every remaining changed path is semantic out-of-scope evidence.
 */
export function buildTaskLocalByteObservation(
  input: TaskLocalObservationInput,
): TaskLocalByteObservation {
  const attempt = compareExactBaselines(
    input.attemptBaseline,
    input.currentAttemptScope,
    "attemptScope",
  );
  const proof = compareExactBaselines(
    input.proofBaseline,
    input.currentProofScope,
    "proofScope",
  );
  const parserPaths = parsePaths(input.parserModifiedPaths, "parserModifiedPaths");
  const priorPaths = parsePaths(input.priorAttributedPaths, "priorAttributedPaths");
  const repositoryPaths = parsePaths(input.repositoryChangedPaths, "repositoryChangedPaths");
  const siblingPaths = parsePaths(input.siblingOwnedPaths, "siblingOwnedPaths");
  // A tests-only or refactor Task's delta since its reopening (ADR-0093,
  // ADR-0151). Engine skeleton
  // bytes are not subtracted: the reopened Task's skeletons were replaced by
  // its first implementation, so bytes back at a skeleton are a production
  // change since the reopening, not the engine's.
  const reopen = input.reopenScope === undefined
    ? NO_REOPEN_SCOPE
    : compareExactBaselines(input.reopenScope.baseline, input.reopenScope.current, "reopenScope");
  const comments = input.commentScope === undefined
    ? NO_COMMENT_SCOPE
    : commentScopeBeyondComments(input.commentScope.files, input.commentScope.current);
  const errors = [
    ...(attempt.ok ? [] : attempt.errors),
    ...(proof.ok ? [] : proof.errors),
    ...(reopen.ok ? [] : reopen.errors),
    ...(comments.ok ? [] : comments.errors),
    ...(parserPaths.ok ? [] : parserPaths.errors),
    ...(priorPaths.ok ? [] : priorPaths.errors),
    ...(repositoryPaths.ok ? [] : repositoryPaths.errors),
    ...(siblingPaths.ok ? [] : siblingPaths.errors),
  ];
  if (errors.length > 0 || !attempt.ok || !proof.ok || !reopen.ok || !comments.ok || !parserPaths.ok || !priorPaths.ok ||
      !repositoryPaths.ok || !siblingPaths.ok) {
    return unavailableTaskLocalByteObservation(
      environmentFault("byte-observation-unavailable", errors.join("; ")),
      priorPaths.ok ? priorPaths.value : frozenArray([]),
    );
  }

  // Engine-written skeleton bytes are subtracted (FR-012): a declared
  // artifact still holding them never counts as the Task's production, and a
  // repository path still holding them (another Task's contract stub) never
  // counts as an out-of-scope write. A declared artifact's current bytes are
  // the proof-scope snapshot's; a repository path's are the skeleton
  // observation's own read.
  const proofChanged = withoutEngineSkeletonBytes(
    proof.changed,
    input.engineSkeletons,
    (_observed, path) => currentDigestOf(proof.current, path),
  );
  const repositoryChanged = withoutEngineSkeletonBytes(
    repositoryPaths.value,
    input.engineSkeletons,
    ({ currentDigest }) => currentDigest,
  );
  const allowed = attempt.baseline.map(({ artifact }) => artifact);
  const covered = (artifacts: readonly string[], path: string) =>
    artifacts.some((artifact) => artifactCovers(artifact, path));
  // Parser authority is strict independently of repository ownership: a raw
  // transcript path outside this Task's registered scope always fails. A
  // directory artifact covers every path below it.
  const rawOutside = parserPaths.value.filter((path) => !covered(allowed, path));
  const unresolvedRepositoryPaths = frozenArray(repositoryChanged.filter((path) =>
    !covered(allowed, path) && !covered(siblingPaths.value, path)
  ));
  // Attribution is per declared artifact: a write below a directory artifact
  // attributes the directory, never the raw leaf path.
  const attributedAttempt = attributedChangedArtifacts(attempt.changed, parserPaths.value);
  const priorAllowedPaths = priorPaths.value.filter((path) => covered(allowed, path));
  // A declared artifact that differs from the first Task baseline is this
  // Task's own production: declared artifacts are Wave-exclusive and that
  // baseline predates every attempt. Crediting it keeps an earlier attempt's
  // bytes when their attribution was lost to an infrastructure-blocked
  // settlement, so a verify-only retry is not failed for work already done.
  const cumulative = frozenArray(
    [...new Set([...priorAllowedPaths, ...attributedAttempt, ...proofChanged])].sort(compareStrings),
  );
  return mintTaskLocalByteObservation({
    byteScope: observedByteScope([...rawOutside, ...unresolvedRepositoryPaths]),
    attributedAttemptChangedPaths: frozenArray(attributedAttempt),
    attemptScopeChangedPaths: attempt.changed,
    cumulativeModifiedPaths: cumulative,
    cumulativeProofArtifactChanges: proofChanged,
    reopenScopeChangedPaths: reopen.changed,
    commentScopeBeyondComments: comments.value,
    taskBytesChangedOrUnobservable: attempt.changed.length > 0,
    unresolvedRepositoryPaths,
    invalidationBytesChanged: attempt.changed.length > 0 || unresolvedRepositoryPaths.length > 0,
  });
}

/** The brand's one minting point, reached only from the two constructors that hold its relations. */
const mintTaskLocalByteObservation = (fields: TaskLocalByteObservationFields): TaskLocalByteObservation =>
  freeze(fields) as TaskLocalByteObservation;

/** The comparison of a Task with no tests-only or refactor scope: nothing changed since a reopening it never had. */
const NO_REOPEN_SCOPE: Readonly<{ ok: true; changed: readonly ReviewPath[] }> = freeze({ ok: true, changed: frozenArray([]) });

/** The comparison of a Task with no comments-only scope: no file it could change beyond comments. */
const NO_COMMENT_SCOPE: ParseResult<readonly ReviewPath[]> = freeze({ ok: true, value: frozenArray([]) });

/**
 * A comments-only scope's files that changed beyond comments since their
 * Review Basis (ADR-0149), from the fingerprints the shell read now: a
 * `{path: fingerprint}` record whose every entry must parse, so a malformed
 * read is an unavailable observation, never a pass.
 */
function commentScopeBeyondComments(files: readonly CommentScopeFile[], raw: unknown): ParseResult<readonly ReviewPath[]> {
  if (!isRecord(raw)) return fail(["commentScope.current must be an object of path to fingerprint"]);
  const current = new Map<string, CommentFingerprint>();
  const errors: string[] = [];
  for (const [path, value] of Object.entries(raw)) {
    const fingerprint = parseCommentFingerprint(value, `commentScope.current[${JSON.stringify(path)}]`);
    if (fingerprint.ok) current.set(path, fingerprint.value);
    else errors.push(...fingerprint.errors);
  }
  if (errors.length > 0) return fail(errors);
  return parsePaths(changedBeyondComments(files, current), "commentScope.files");
}

/** The byte observation of an attempt the environment `fault` kept from being observed. */
export function unavailableTaskLocalByteObservation(
  fault: EnvironmentFault,
  cumulativeModifiedPaths: readonly ReviewPath[] = frozenArray([]),
): TaskLocalByteObservation {
  return mintTaskLocalByteObservation({
    byteScope: unavailableByteScope(fault),
    attributedAttemptChangedPaths: frozenArray([]),
    attemptScopeChangedPaths: frozenArray([]),
    cumulativeModifiedPaths: frozenArray(cumulativeModifiedPaths),
    cumulativeProofArtifactChanges: frozenArray([]),
    reopenScopeChangedPaths: frozenArray([]),
    commentScopeBeyondComments: frozenArray([]),
    taskBytesChangedOrUnobservable: true,
    unresolvedRepositoryPaths: frozenArray([]),
    invalidationBytesChanged: true,
  });
}

function tasksAreImplementationComplete(tasks: readonly Task[]): boolean {
  return tasks.every((task) => task.status === "implemented" || task.status === "completed");
}

/** Wave completion projection shared by both harness shells. */
export function isWaveComplete(state: TaskGraph, wave: number): boolean {
  return tasksAreImplementationComplete(state.tasks.filter((task) => task.wave === wave));
}


export type IncomingImplementationEvidence = Readonly<{
  taskCompleted: boolean;
  /** The attempt's test result and its evidence; absent when the transport
   *  observed none (a Pi transcript without a structured verdict), which the
   *  regression proof judges as `test-result-missing`. */
  testResult?: TaskTestResult;
  testEvidence?: string;
  /** One parsed ADT when the transport carried one; absent reads as the
   *  canonical not-written observation (type-design-analyzer-1). */
  newTests?: NewTestEvidence;
  /** The I6 judgment over the attempt epoch, present exactly when the Task
   *  owes `red-then-green` and the settlement shell judged its ledger. */
  redThenGreen?: RedThenGreenObservation;
  /** The test-files-pass judgment over the attempt epoch (ADR-0106), present
   *  exactly when the Task's Proof owes `test-files-pass` and the settlement
   *  shell judged its ledger. */
  testFilesPass?: TestFilesPassObservation;
  /** The green-baseline judgment over the attempt epoch (ADR-0151), present
   *  exactly when the Task's Proof is a refactor scope's and the settlement
   *  shell judged its ledger. */
  greenBaseline?: GreenBaselineObservation;
  /** The distill-baseline judgment over the attempt epoch (ADR-0177), present
   *  exactly when the Task is a Distill Task and the settlement shell judged
   *  its ledger. */
  distillBaseline?: DistillBaselineObservation;
  /** The settlement shell's one observation of the Task against the
   *  Acceptance Contracts: its conformance verdict (AD-5) and the frozen
   *  paths of the contracts it writes that hold a regular file (ADR-0104).
   *  Required, so a settlement path cannot skip the contract check by
   *  omitting it; the observer itself yields the empty observation for a
   *  Task that owes no conformance and writes no contract. */
  contractTask: ContractTaskObservation;
  /** What full-tier lint says of the files the Task changed (ADR-0164). Required for the same reason. */
  changedFileLint: ChangedFileLint;
  /** Present exactly when the settlement shell wrote a Distill Task's
   *  snapshot back before the byte observation this evidence travels with
   *  (ADR-0068 §5): the failure kinds the attempt's own bytes would have
   *  settled with. `behaviour-preserved` then records the `restored` basis. */
  restoredAfter?: NonEmpty<string>;
}>;

/**
 * Whether a Task owes I6 (`red-then-green`), answered once for settlement,
 * reconcile and the brief.
 *
 * The frozen Proof is authoritative: population froze the one duty rule's
 * answer (`redThenGreenOwing`) into its obligations, and the State File load
 * refuses a Task whose stored obligations disagree with that rule (INV-6), so
 * a loaded Task's obligations already carry its duty; this only reads them.
 * The Red-Then-Green Status asks the rule for a not-owed duty's exemption. The graph era
 * (`frozenRedThenGreenEra`) only supplies the classification an owed Proof is
 * judged by. Their one possible disagreement is its own named arm, never a
 * silent "not owed":
 * - `owed` carries the frozen test-file classification the judge and the
 *   brief split the Task's `file_list` with (INV-2);
 * - `classification-unfrozen`: the Proof owes I6 but the manifest froze no
 *   classification to judge it by — an infrastructure fault, never a retry.
 */
export type RedThenGreenDuty =
  | Readonly<{ kind: "not-owed" }>
  | Readonly<{ kind: "owed"; testFiles: FrozenTestFiles }>
  | Readonly<{ kind: "classification-unfrozen"; reason: string }>;

const NOT_OWED: RedThenGreenDuty = freeze({ kind: "not-owed" });

export function redThenGreenDuty(
  task: Task,
  manifest: FrozenVerificationManifest | undefined,
): RedThenGreenDuty {
  if (!task.proof.obligations.some(({ kind }) => kind === "red-then-green")) return NOT_OWED;
  const era = frozenRedThenGreenEra(manifest);
  // The frozen Proof has decided the duty; the era supplies the classification
  // it is judged by, and a pre-I6 era is the `classification-unfrozen` disagreement.
  return era.kind === "owed-if-new-tests"
    ? freeze({ kind: "owed", testFiles: era.testFiles })
    : freeze({
        kind: "classification-unfrozen",
        reason: `${task.id} owes red-then-green but its TaskGraph freezes no test-file classification`,
      });
}

export type NormalizedImplementationEvidence = Readonly<{
  testResult?: TaskTestResult;
  testEvidence?: string;
  cumulativeModifiedPaths: readonly ReviewPath[];
  newTests: NewTestEvidence;
}>;

/** A trusted stored verdict survives an incoming result that is untrusted or
 *  absent (no test result observed): neither may replace it. It survives only
 *  while `revalidation_required` is not set, and a trusted-pass only while the
 *  Task's bytes are unchanged and observable; a trusted-fail survives either way. */
function shouldPreserveTrustedEvidence(
  task: Task,
  incoming: TaskTestResult | undefined,
  bytesChangedOrUnobservable: boolean,
): boolean {
  return task.revalidation_required !== true && (incoming === undefined || incoming.verdict === "untrusted") && (
    task.test_result?.verdict === "trusted-fail" ||
    (task.test_result?.verdict === "trusted-pass" && !bytesChangedOrUnobservable)
  );
}

/** One preservation rule shared by Claude and Pi, without provenance relabeling.
 *  The result is the Task's test evidence after this attempt. An untrusted or
 *  absent incoming result leaves a trusted stored verdict in place
 *  (`shouldPreserveTrustedEvidence`); otherwise the incoming fields stand, and
 *  an absent one means the settled Task records none, so an earlier untrusted
 *  result is never carried past an attempt that observed none. */
export function normalizeImplementationEvidence(
  task: Task,
  incoming: IncomingImplementationEvidence,
  bytes: TaskLocalByteObservation,
): NormalizedImplementationEvidence {
  const preserveTrusted = shouldPreserveTrustedEvidence(
    task,
    incoming.testResult,
    bytes.taskBytesChangedOrUnobservable,
  );
  return freeze({
    ...(preserveTrusted
      ? { testResult: task.test_result, testEvidence: task.test_evidence }
      : {
          ...(incoming.testResult === undefined ? {} : { testResult: incoming.testResult }),
          ...(incoming.testEvidence === undefined ? {} : { testEvidence: incoming.testEvidence }),
        }),
    cumulativeModifiedPaths: bytes.cumulativeModifiedPaths,
    newTests: incoming.newTests ?? NEW_TEST_EVIDENCE_NOT_WRITTEN,
  });
}

export type ImplementationTransitionFacts = Readonly<{
  bytes: TaskLocalByteObservation;
  normalizedEvidence?: NormalizedImplementationEvidence;
}>;

export type ImplementationTransitionApplication =
  | Readonly<{ kind: "applied"; state: TaskGraph; transition: Exclude<ImplementationCompletionTransition, { kind: "ignored" }> }>
  | Readonly<{ kind: "ignored"; state: TaskGraph; reason: IgnoredDelivery }>;

/** How many offending paths a settlement names before it counts the rest. */
export const NAMED_SCOPE_VIOLATION_PATHS = 10;

/** One semantic failure as an operator reads it. A byte-scope violation names
 *  the paths written outside the Task's declared files, so the cause can be
 *  fixed without re-deriving it from the attempt's byte observation. */
function describeCompletionFailure(failure: ImplementationCompletionFailure): string {
  return match(failure)
    .with({ kind: "proof-obligation-failure" }, ({ failure: obligation }) => obligation.kind)
    .with({ kind: "task-byte-scope-violation" }, ({ kind, paths }) => {
      const named = paths.slice(0, NAMED_SCOPE_VIOLATION_PATHS).join(", ");
      const unnamed = paths.length - NAMED_SCOPE_VIOLATION_PATHS;
      return `${kind} (outside the declared files: ${named}${unnamed > 0 ? ` and ${unnamed} more` : ""})`;
    })
    .exhaustive();
}

/** How many characters of one infrastructure failure's reason a description names. */
export const INFRASTRUCTURE_REASON_LIMIT = 1_000;

const boundedReason = (reason: string): string =>
  reason.length <= INFRASTRUCTURE_REASON_LIMIT ? reason : `${reason.slice(0, INFRASTRUCTURE_REASON_LIMIT)}…`;

/** One fault as an operator reads it: its kind and its own detail. */
const describeFault = (fault: AttemptFault): string => `${fault.kind}: ${boundedReason(fault.detail)}`;

/** Infrastructure failures as an operator reads them: each kind with the
 *  environment fault behind it, so a blocked settlement says why without a
 *  debugger. A fault that repeats an earlier one (the default byte-scope
 *  observation restates the observation's fault) is named once. */
function describeInfrastructureFailures(failures: readonly ImplementationInfrastructureFailure[]): string {
  const named = new Set<string>();
  return failures.map((failure) => {
    const fault = describeFault(failure.fault);
    if (named.has(fault)) return failure.kind;
    named.add(fault);
    return `${failure.kind} (${fault})`;
  }).join(", ");
}

/**
 * Where an environment block leaves its semantic attempt against the
 * Environment Block Cap (ADR-0130): how many blocks are counted, or that the
 * cap is reached and the lineage escalated at this receipt.
 */
export function describeEnvironmentBlocks(
  standing: EnvironmentBlockStanding,
  semanticAttempt: 1 | 2,
  receiptId: string,
): string {
  return match(standing)
    .with({ kind: "below-cap" }, ({ blocks }) =>
      `environment block ${blocks} of ${ENVIRONMENT_BLOCK_CAP} on semantic attempt ${semanticAttempt}`)
    .with({ kind: "cap-reached" }, () =>
      `environment block ${ENVIRONMENT_BLOCK_CAP} of ${ENVIRONMENT_BLOCK_CAP} on semantic attempt ${semanticAttempt}: ` +
      `the Environment Block Cap is reached and the Task is escalated at terminal receipt ${receiptId}`)
    .exhaustive();
}

/** A settled transition as an operator reads it: its kind and, for a failed
 *  or blocked attempt, each failure; a byte-scope violation names the
 *  offending paths, an agent fault its detail, and an infrastructure failure
 *  its environment fault and where the attempt stands against the cap. Both
 *  harnesses print it and the Task's `failure_reason` stores it. */
export function describeSettlement(transition: Exclude<ImplementationCompletionTransition, { kind: "ignored" }>): string {
  return match(transition)
    .with({ kind: "implemented" }, ({ kind }) => kind)
    .with({ kind: "infrastructure-blocked" }, ({ kind, failures, environmentBlocks, receipt }) =>
      `${kind}: ${describeInfrastructureFailures(failures)}; ` +
      describeEnvironmentBlocks(environmentBlocks, receipt.semanticAttempt, receipt.receiptId))
    .with({ basis: "judged" }, ({ kind, failures }) => `${kind}: ${failures.map(describeCompletionFailure).join(", ")}`)
    .with({ basis: "agent-fault" }, ({ kind, fault }) => `${kind}: agent-fault (${describeFault(fault)})`)
    .exhaustive();
}

/**
 * What blocked a settlement, read from the settlement itself: the detail of
 * each distinct environment fault behind an `infrastructure-blocked`
 * transition's failures, or null for any other application. A harness that
 * logs why an attempt was blocked derives it here, never from a copy.
 */
export function environmentBlockDetail(application: ImplementationSettlementApplicationResult): string | null {
  if (application.kind !== "applied" || application.transition.kind !== "infrastructure-blocked") return null;
  return [...new Set(application.transition.failures.map(({ fault }) => fault.detail))].join("; ");
}

function clearAttempt(task: Task): Task {
  return {
    ...task,
    active_implementation_attempt: undefined,
    active_implementation_context: undefined,
    attempt_artifact_baseline: undefined,
    attempt_repository_baseline: undefined,
    reserved_at: undefined,
  };
}

/** The settled Task's evidence fields. Test evidence is written even when
 *  absent, so an attempt that observed none clears its predecessor's. */
function evidenceFields(evidence: NormalizedImplementationEvidence) {
  return {
    test_result: evidence.testResult,
    test_evidence: evidence.testEvidence,
    files_modified: evidence.cumulativeModifiedPaths,
    ...storedNewTestEvidence(evidence.newTests),
  };
}

/**
 * Each attempt owns the repository boundary frozen at its own spawn, so every
 * settlement retires it with its unresolved-foreign diagnostics. A retry or an
 * infrastructure-blocked settlement then re-arms an attempt that freezes a
 * FRESH boundary instead of inheriting a stale snapshot that turns every
 * unrelated repository movement between attempts into out-of-scope evidence
 * for THIS task (the wave-3 cross-task retry jam). Foreign or sibling paths
 * observed DURING an attempt still invalidate its review — only the
 * inter-attempt carry is gone, which is why Task no longer has an
 * unresolved-path field at all.
 */
const RETIRED_ATTEMPT_BOUNDARY = Object.freeze({
  repository_baseline: undefined,
});

/**
 * The Task once its scoped lineage settled terminally (ADR-0093, ADR-0149,
 * ADR-0151): no scope, and, after an escalation, a fresh pending Proof derived
 * from the Task's policy, era and files, so it owes I6 unless the Task is a
 * Test-File Task, and `remediate` dispatches a full re-implementation instead
 * of a third scoped attempt. A Test-File Task instead gets its Test-File Task Proof
 * (ADR-0144), which is not a reopening's: it names no reopening and owes no
 * `implementation-files-unchanged`. The escalation receipt keeps what failed.
 */
function withoutReopenScope(task: Task, scope: RedThenGreenScope): Task {
  if (task.reopen_scope === undefined) return task;
  const { reopen_scope: _ended, reopen_baseline: _endedBaseline, ...rest } = task;
  if (task.status !== "pending") return rest;
  return {
    ...rest,
    status: "pending",
    proof: derivePendingTaskProof({
      verificationPolicy: taskVerificationPolicy(task),
      declaredArtifacts: task.file_list ?? [],
      ...taskArtifactScope(rest, testFileTaskFiles(scope, declaredTaskFiles(rest))),
      redThenGreen: taskRedThenGreenEra(scope, task.id),
    }),
    revalidation_required: true,
  };
}

function transitionedTask(
  task: Task,
  transition: Exclude<ImplementationCompletionTransition, { kind: "ignored" }>,
  facts: ImplementationTransitionFacts,
  scope: RedThenGreenScope,
): Task {
  const settled = settledTask(task, transition, facts);
  // A reopen scope lasts for the reopened lineage: a retry or an
  // infrastructure block keeps it, so attempt 2 is judged under the same
  // scope and measured from the same baseline.
  return transition.kind === "implemented" || transition.kind === "escalation-required"
    ? withoutReopenScope(settled, scope)
    : settled;
}

function settledTask(
  task: Task,
  transition: Exclude<ImplementationCompletionTransition, { kind: "ignored" }>,
  facts: ImplementationTransitionFacts,
): Task {
  const history = [...(task.implementation_attempt_history ?? []), transition.receipt];
  const common = {
    ...clearAttempt(task),
    ...RETIRED_ATTEMPT_BOUNDARY,
    implementation_attempt_history: history,
  };
  if (transition.kind === "implemented") {
    if (facts.normalizedEvidence === undefined) throw new Error("implemented transition requires normalized evidence");
    return {
      ...common,
      status: "implemented",
      proof: transition.proof,
      revalidation_required: undefined,
      failure_reason: undefined,
      retry_count: undefined,
      ...evidenceFields(facts.normalizedEvidence),
    };
  }
  if (transition.kind === "retry-required" || transition.kind === "escalation-required") {
    const consumed = {
      ...common,
      status: "pending" as const,
      failure_reason: describeSettlement(transition),
      retry_count: transition.kind === "retry-required" ? 1 : 2,
    };
    // An agent fault judged nothing (ADR-0130): the stored Proof and evidence
    // stand, and the unobserved bytes owe revalidation, as after a block.
    if (transition.basis === "agent-fault") return { ...consumed, proof: task.proof, revalidation_required: true };
    if (facts.normalizedEvidence === undefined) throw new Error(`${transition.kind} transition requires normalized evidence`);
    const pending = { ...consumed, ...evidenceFields(facts.normalizedEvidence) };
    return transition.proof.state === "satisfied"
      ? { ...pending, proof: transition.proof, revalidation_required: true }
      : { ...pending, proof: transition.proof, revalidation_required: undefined };
  }
  return {
    ...common,
    status: "pending",
    proof: task.proof,
    revalidation_required: true,
    failure_reason: describeSettlement(transition),
  };
}

/** Apply exactly one Oracle transition; only the matching live authority is released. */
export function applyImplementationCompletionTransition(
  state: TaskGraph,
  authority: ImplementationAttemptAuthority,
  transition: ImplementationCompletionTransition,
  facts: ImplementationTransitionFacts,
): ImplementationTransitionApplication {
  if (transition.kind === "ignored") return freeze({ kind: "ignored", state, reason: transition.reason });
  if (transition.receipt.taskId !== authority.taskId ||
      transition.receipt.reservationId !== authority.reservationId ||
      transition.receipt.authorityDigest !== authority.authorityDigest ||
      transition.receipt.semanticAttempt !== authority.semanticAttempt) {
    return freeze({ kind: "ignored", state, reason: "stale" });
  }
  const target = state.tasks.find((task) => task.id === authority.taskId);
  if (target?.implementation_attempt_history?.some((receipt) => receipt.authorityDigest === authority.authorityDigest)) {
    return freeze({ kind: "ignored", state, reason: "duplicate" });
  }
  if (target?.active_implementation_attempt?.authorityDigest !== authority.authorityDigest) {
    return freeze({ kind: "ignored", state, reason: "stale" });
  }
  const scope = redThenGreenScope(state.verification_manifest, state.acceptance_contracts ?? []);
  let nextTask = transitionedTask(target, transition, facts, scope);
  if (facts.bytes.invalidationBytesChanged) nextTask = invalidateTaskReview(nextTask);
  const tasks = state.tasks.map((task) => task.id === target.id ? nextTask : task);
  const specCheckCleared = facts.bytes.invalidationBytesChanged && state.spec_check?.wave === target.wave;
  const existingGate = state.wave_gates[String(target.wave)] ?? newWaveGate();
  const implComplete = tasksAreImplementationComplete(
    tasks.filter((task) => task.wave === target.wave),
  );
  const specCheck = specCheckCleared ? undefined : state.spec_check;
  const updatedGates = {
    ...state.wave_gates,
    [String(target.wave)]: {
      ...existingGate,
      impl_complete: implComplete,
      ...(facts.bytes.invalidationBytesChanged
        ? { tests_passed: null, reviews_complete: false }
        : {}),
    },
  };
  const nextState: TaskGraph = {
    ...state,
    tasks,
    executing_tasks: (state.executing_tasks ?? []).filter((taskId) => taskId !== target.id),
    ...(specCheckCleared ? { spec_check: undefined } : {}),
    wave_gates: reconcileWaveBlock(updatedGates, tasks, specCheck, target.wave),
  };
  return freeze({ kind: "applied", state: nextState, transition });
}

export type ImplementationSettlementApplicationResult =
  | ImplementationTransitionApplication
  | Readonly<{ kind: "error"; state: TaskGraph; error: ImplementationCompletionError }>;

function invalidObservationResult(
  state: TaskGraph,
  errors: readonly string[],
): ImplementationSettlementApplicationResult {
  const [head = "implementation observation is invalid", ...tail] = errors;
  return freeze({
    kind: "error",
    state,
    error: freeze({
      kind: "invalid-task",
      errors: nonEmptyOf(head, ...tail),
    }),
  });
}

function settleAndApply(
  state: TaskGraph,
  authority: ImplementationAttemptAuthority,
  observation: unknown,
  bytes: TaskLocalByteObservation,
  normalizedEvidence?: NormalizedImplementationEvidence,
): ImplementationSettlementApplicationResult {
  const task = state.tasks.find((candidate) => candidate.id === authority.taskId);
  if (task === undefined) return freeze({ kind: "ignored", state, reason: "stale" });
  const current = task.active_implementation_attempt ?? authority;
  const settled = settleImplementationAttempt(task, current, authority, observation, bytes.byteScope);
  if (!settled.ok) return freeze({ kind: "error", state, error: settled.error });
  return applyImplementationCompletionTransition(
    state,
    authority,
    settled.value,
    freeze({ bytes, ...(normalizedEvidence === undefined ? {} : { normalizedEvidence }) }),
  );
}

/** Pure shared Claude/Pi positive and semantic-failure settlement path. */
export function settleObservedImplementation(
  state: TaskGraph,
  authority: ImplementationAttemptAuthority,
  observedAt: IsoInstant,
  incoming: IncomingImplementationEvidence,
  proofEvaluationPolicy: ProofEvaluationPolicy,
  bytes: TaskLocalByteObservation,
): ImplementationSettlementApplicationResult {
  const task = state.tasks.find((candidate) => candidate.id === authority.taskId);
  if (task === undefined) return freeze({ kind: "ignored", state, reason: "stale" });
  const normalized = normalizeImplementationEvidence(task, incoming, bytes);
  const observation = parseImplementationObservation({
    schemaVersion: 1,
    kind: "implementation-observed",
    observedAt,
    evidence: {
      taskCompleted: incoming.taskCompleted,
      ...(normalized.testResult === undefined ? {} : { testResult: normalized.testResult }),
      // Which observation the Proof judges follows the Task's expectation
      // (`proofArtifactChanges`). Attestation and a Distill Task read the raw
      // attempt-scope byte delta, never the transcript-attributed set: an
      // unreported write must surface as drift on the attested obligations,
      // or as a change `behaviour-preserved` owes tests for, not as a clean
      // verification. A Distill Task never reads the cumulative delta, which
      // is its siblings' implementation and not what this attempt changed.
      // A tests-only or refactor Task reads the raw delta since its reopening
      // (ADR-0093, ADR-0151); a comments-only one its files changed beyond
      // comments (ADR-0149).
      filesModified: proofArtifactChanges(taskArtifactScope(task, testFileTaskOfProof(task.proof.obligations)), {
        attemptScope: bytes.attemptScopeChangedPaths,
        cumulative: bytes.cumulativeProofArtifactChanges,
        sinceReopen: bytes.reopenScopeChangedPaths,
        beyondComments: bytes.commentScopeBeyondComments,
      }),
      newTestsWritten: normalized.newTests.written,
      newTestEvidence: normalized.newTests.evidence,
      ...(incoming.redThenGreen === undefined ? {} : { redThenGreen: incoming.redThenGreen }),
      ...(incoming.testFilesPass === undefined ? {} : { testFilesPass: incoming.testFilesPass }),
      ...(incoming.greenBaseline === undefined ? {} : { greenBaseline: incoming.greenBaseline }),
      ...(incoming.distillBaseline === undefined ? {} : { distillBaseline: incoming.distillBaseline }),
      contractTask: incoming.contractTask,
      changedFileLint: incoming.changedFileLint,
      ...(incoming.restoredAfter === undefined ? {} : { restoredAfter: incoming.restoredAfter }),
    },
    proofEvaluationPolicy,
  });
  return observation.ok
    ? settleAndApply(state, authority, observation.value, bytes, normalized)
    : invalidObservationResult(state, observation.error.errors);
}

/** An agent fault ended the attempt before its bytes were read: they owe revalidation, unobserved. */
const BYTES_UNREAD_AFTER_AGENT_FAULT = environmentFault(
  "byte-observation-unavailable",
  "not observed: the agent's own fault ended the attempt first",
);

function settleUnobservedAttempt(
  state: TaskGraph,
  authority: ImplementationAttemptAuthority,
  observation: unknown,
  bytes: TaskLocalByteObservation,
): ImplementationSettlementApplicationResult {
  const parsed = parseImplementationObservation(observation);
  return parsed.ok
    ? settleAndApply(state, authority, parsed.value, bytes)
    : invalidObservationResult(state, parsed.error.errors);
}

type Applied = Extract<ImplementationSettlementApplicationResult, { kind: "applied" }>;

/**
 * A settlement with its attempt's Problem Reports collected (ADR-0178), and
 * what became of them. A harness reports only this one, so no settlement
 * message can be printed for an attempt whose ledger nobody looked at.
 */
export type ReportedSettlementApplication =
  | (Applied & Readonly<{ reports: CollectedReports }>)
  | Exclude<ImplementationSettlementApplicationResult, Applied>;

/** `application` with the attempt's Problem Reports collected from its `ledger`. One that settled nothing collects nothing. */
export function withProblemReports(
  application: ImplementationSettlementApplicationResult,
  authority: ImplementationAttemptAuthority,
  ledger: LedgerObservation,
): ReportedSettlementApplication {
  if (application.kind !== "applied") return application;
  const { graph, reports } = collectProblemReports(application.state, authority, ledger);
  return freeze({ ...application, state: graph, reports });
}

/**
 * Pure shared settlement of an attempt that cannot be settled on observed
 * evidence (ADR-0130), by who caused it. An environment fault is an
 * `infrastructure-blocked` settlement on the same fault's unavailable byte
 * observation (`settleEnvironmentBlock`). An agent fault is a semantic failure
 * that consumes the attempt; its bytes are never read.
 *
 * It takes the attempt's `ledger` for its Problem Reports alone: an attempt
 * that could not be judged still says what it found.
 */
export function settleAttemptFault(
  state: TaskGraph,
  authority: ImplementationAttemptAuthority,
  observedAt: IsoInstant,
  fault: AttemptFault,
  ledger: LedgerObservation,
): ReportedSettlementApplication {
  const application = fault.party === "agent"
    ? settleUnobservedAttempt(
        state,
        authority,
        { schemaVersion: 1, kind: "implementation-agent-fault", observedAt, fault },
        unavailableTaskLocalByteObservation(BYTES_UNREAD_AFTER_AGENT_FAULT),
      )
    : settleEnvironmentBlock(state, authority, observedAt, fault, unavailableTaskLocalByteObservation(fault));
  return withProblemReports(application, authority, ledger);
}

/**
 * Pure shared settlement of an environment block (ADR-0130) with the byte
 * observation the shell made before it found what it could not observe: the
 * reservation is released and receipted as `infrastructure-blocked`, no
 * semantic attempt is consumed, and the block counts toward the Environment
 * Block Cap. Only an environment fault carries bytes: an agent fault ended
 * the attempt before any were read, so it settles through `settleAttemptFault`.
 */
export function settleEnvironmentBlock(
  state: TaskGraph,
  authority: ImplementationAttemptAuthority,
  observedAt: IsoInstant,
  fault: EnvironmentFault,
  bytes: TaskLocalByteObservation,
): ImplementationSettlementApplicationResult {
  return settleUnobservedAttempt(
    state,
    authority,
    { schemaVersion: 1, kind: "implementation-observation-unavailable", observedAt, failure: { kind: "observation-unavailable", fault } },
    bytes,
  );
}
