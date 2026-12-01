/**
 * Thin Task-local completion observation shell.
 *
 * It executes no Task/project command. The only effects are parser-confined
 * repository path reads, exact file snapshots, and fixed-argv Git dirty-set
 * observation through the existing repository adapter.
 */

import { lstatSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import type { Task } from "../../types";
import {
  buildTaskLocalByteObservation,
  parseNewTestEvidence,
  unavailableTaskLocalByteObservation,
  type EngineSkeletonObservation,
  type NewTestEvidence,
  type TaskLocalByteObservation,
} from "../../core/implementation-application";
import type { ImplementationAttemptAuthority } from "../../core/implementation-completion";
import type { DeclaredArtifactBaseline } from "../../core/artifact-baseline";
import { attemptReopenBaseline } from "../../core/reopen-scope";
import { sha256Bytes } from "../../core/digest";
import { isEngineOwnedRuntimePath } from "../../core/engine-runtime-paths";
import type { DomainResult } from "../../core/orchestration-contract";
import type { SkeletonRecord } from "../../core/skeleton/types";
import { resolveBaseDirectory } from "../../utils/no-follow-fs";
import { readRepositoryLeafNoFollow, type RepositoryLeaf } from "../../orchestration/repository-leaf";
import { captureDeclaredArtifactBaseline } from "../../utils/declared-artifact-snapshot";
import { changedRepositoryArtifactsSince } from "../../utils/repository-change-baseline";
import { canonicalRepositoryPaths, partitionWriteEvidence } from "../../utils/repository-path";
import type {
  NewTestWaiverReason,
  VerificationRequirement,
} from "../../core/verification-policy";
import * as git from "../../utils/git";
import {
  JVM_TEST_ANNOTATIONS,
  runObservedNewTestFiles,
  testDefiningJvmAnnotations,
  type NewTestRunEvidence,
  type RunObservedTestFile,
} from "../../core/new-test-observation";

export type TaskLocalCompletionArgs = Readonly<{
  repositoryRoot: string;
  task: Task;
  authority: ImplementationAttemptAuthority;
  parserModifiedPaths: readonly string[];
  parserPathLabel: string;
  siblingOwnedPaths: readonly string[];
  authoritativeStatePath?: string;
  /** Every skeleton the engine recorded writing (AD-4): bytes still equal to
   *  a record's digest are subtracted from the Task's writes (FR-012).
   *  Required: `settleExactImplementation` passes the graph's records, and an
   *  empty list is the one way to say none are recorded. */
  engineSkeletons: readonly SkeletonRecord[];
}>;

type RequiredTaskBaselines = Readonly<{
  attempt: NonNullable<Task["attempt_artifact_baseline"]>;
  proof: NonNullable<Task["artifact_baseline"]>;
  repository: NonNullable<Task["attempt_repository_baseline"]>;
  /** A tests-only Task's reopen baseline (ADR-0093); null for every other Task. */
  reopen: readonly DeclaredArtifactBaseline[] | null;
}>;

/** Which baseline the attempt's settlement cannot read, named for the unavailable observation. */
type MissingTaskBaseline = Readonly<{
  kind: "attempt-artifact" | "first-artifact" | "attempt-repository" | "reopen";
  message: string;
}>;

const missing = (kind: MissingTaskBaseline["kind"], message: string): DomainResult<never, MissingTaskBaseline> =>
  Object.freeze({ ok: false as const, error: Object.freeze({ kind, message }) });

/** Every baseline the attempt's byte observation compares against, or the first one missing. */
function requireTaskBaselines(task: Task): DomainResult<RequiredTaskBaselines, MissingTaskBaseline> {
  if (task.attempt_artifact_baseline === undefined) {
    return missing("attempt-artifact", "active Implementation Attempt has no attempt_artifact_baseline");
  }
  if (task.artifact_baseline === undefined) {
    return missing("first-artifact", "Task has no first artifact_baseline for cumulative Proof");
  }
  if (task.attempt_repository_baseline === undefined) {
    return missing("attempt-repository", "active Implementation Attempt has no attempt_repository_baseline");
  }
  const reopen = attemptReopenBaseline(task);
  if (!reopen.ok) return missing("reopen", reopen.error.message);
  return Object.freeze({
    ok: true as const,
    value: Object.freeze({
      attempt: task.attempt_artifact_baseline,
      proof: task.artifact_baseline,
      repository: task.attempt_repository_baseline,
      reopen: reopen.value,
    }),
  });
}

/** The no-follow read of one repository leaf under the resolved root: the seam
 *  the engine-skeleton observation reads every recorded path through. */
export type RepositoryLeafReader = (realRoot: string, path: string) => DomainResult<RepositoryLeaf, string>;

export type TaskLocalCompletionPorts = Readonly<{
  observeHead: (repositoryRoot: string) => git.GitHeadObservation;
  readSkeletonLeaf: RepositoryLeafReader;
}>;

export const REAL_TASK_LOCAL_PORTS: TaskLocalCompletionPorts = Object.freeze({
  observeHead: git.observeExactHead,
  readSkeletonLeaf: readRepositoryLeafNoFollow,
});

function authorityHead(
  args: TaskLocalCompletionArgs,
  ports: TaskLocalCompletionPorts,
  phase: "before" | "after",
): void {
  const observed = ports.observeHead(args.repositoryRoot);
  if (!observed.ok) throw new Error(`Git HEAD ${phase} Task-local observation is unreadable: ${observed.error}`);
  if (observed.headSha !== args.authority.headSha) {
    throw new Error(
      `Git HEAD ${phase} Task-local observation ${observed.headSha} does not equal attempt authority ${args.authority.headSha}`,
    );
  }
}

/** Project the exact authoritative State File into repository-relative path
 *  authority. A State File outside this repository cannot appear in its Git
 *  change observation and therefore needs no exclusion. */
export function authoritativeStateRepositoryPath(
  repositoryRoot: string,
  authoritativeStatePath: string,
): string | null {
  const root = resolve(repositoryRoot);
  const absoluteStatePath = resolve(authoritativeStatePath);
  const fromRoot = relative(root, absoluteStatePath);
  if (fromRoot === "" || fromRoot === ".." || fromRoot.startsWith("../") ||
      fromRoot.startsWith("..\\") || isAbsolute(fromRoot)) return null;
  return canonicalRepositoryPaths(root, [absoluteStatePath], "authoritative State File")[0] ?? null;
}

/**
 * Pair each recorded engine skeleton with the raw-bytes digest its path holds
 * now, read without following any link. An absent path, or one holding no
 * regular file, has no digest; any other failure to read throws, and the
 * observation is then unavailable.
 */
export function observeEngineSkeletons(
  repositoryRoot: string,
  records: readonly SkeletonRecord[],
  readLeaf: RepositoryLeafReader,
): EngineSkeletonObservation {
  if (records.length === 0) return Object.freeze([]);
  const realRoot = resolveBaseDirectory(repositoryRoot);
  return Object.freeze(records.map((record) => {
    const leaf = readLeaf(realRoot, record.path);
    if (!leaf.ok) throw new Error(`engine skeleton ${record.path}: ${leaf.error}`);
    return Object.freeze({
      record,
      currentDigest: leaf.value.kind === "file" ? sha256Bytes(leaf.value.bytes) : null,
    });
  }));
}

function observeAvailableTaskScope(
  args: TaskLocalCompletionArgs,
  baselines: RequiredTaskBaselines,
  ports: TaskLocalCompletionPorts,
): TaskLocalByteObservation {
  authorityHead(args, ports, "before");
  let observed: TaskLocalByteObservation | undefined;
  let observationFailure: unknown;
  try {
    const parserModifiedPaths = canonicalRepositoryPaths(
      args.repositoryRoot,
      partitionWriteEvidence(args.repositoryRoot, args.parserModifiedPaths).repository,
      args.parserPathLabel,
    );
    const priorAttributedPaths = canonicalRepositoryPaths(
      args.repositoryRoot,
      args.task.files_modified ?? [],
      `${args.task.id}.files_modified`,
    );
    const siblingOwnedPaths = canonicalRepositoryPaths(
      args.repositoryRoot,
      args.siblingOwnedPaths,
      `${args.task.id} current-Wave sibling-owned paths`,
    );
    const currentAttemptScope = captureDeclaredArtifactBaseline(
      args.repositoryRoot,
      baselines.attempt.map(({ artifact }) => artifact),
    );
    const currentProofScope = captureDeclaredArtifactBaseline(
      args.repositoryRoot,
      baselines.proof.map(({ artifact }) => artifact),
    );
    const authoritativeStatePath = args.authoritativeStatePath === undefined
      ? null
      : authoritativeStateRepositoryPath(args.repositoryRoot, args.authoritativeStatePath);
    // Only the exact State File selected for this settlement, with the lock
    // and staging leaves its write boundary creates beside it, is engine-owned.
    // Ignored runtime artifacts never enter the Git-visible observation; every
    // other changed path remains byte-scope evidence regardless of namespace.
    const repositoryChangedPaths = changedRepositoryArtifactsSince(
      args.repositoryRoot,
      baselines.repository,
    ).filter((path) => !isEngineOwnedRuntimePath(path, authoritativeStatePath));
    const reopenScope = baselines.reopen === null
      ? {}
      : {
          reopenScope: {
            baseline: baselines.reopen,
            current: captureDeclaredArtifactBaseline(args.repositoryRoot, baselines.reopen.map(({ artifact }) => artifact)),
          },
        };
    observed = buildTaskLocalByteObservation({
      attemptBaseline: baselines.attempt,
      currentAttemptScope,
      proofBaseline: baselines.proof,
      currentProofScope,
      ...reopenScope,
      parserModifiedPaths,
      priorAttributedPaths,
      repositoryChangedPaths,
      siblingOwnedPaths,
      engineSkeletons: observeEngineSkeletons(args.repositoryRoot, args.engineSkeletons, ports.readSkeletonLeaf),
    });
  } catch (error) {
    observationFailure = error;
  }
  try {
    authorityHead(args, ports, "after");
  } catch (error) {
    // Both failures are facts about this settlement: the after-HEAD error
    // propagates and the inner observation failure rides as its cause —
    // discarding it leaves the unavailable return without the reason the
    // observation failed.
    if (observationFailure !== undefined && error instanceof Error) {
      error.cause = observationFailure;
      throw error;
    }
    throw error;
  }
  if (observationFailure !== undefined) throw observationFailure;
  if (observed === undefined) throw new Error("Task-local observation produced no facts");
  return observed;
}

export function observeTaskLocalCompletion(
  args: TaskLocalCompletionArgs,
  ports: TaskLocalCompletionPorts = REAL_TASK_LOCAL_PORTS,
): TaskLocalByteObservation {
  const baselines = requireTaskBaselines(args.task);
  if (!baselines.ok) {
    return unavailableTaskLocalByteObservation(`Task-local byte observation unavailable: ${baselines.error.message}`);
  }
  try {
    return observeAvailableTaskScope(args, baselines.value, ports);
  } catch (error) {
    return unavailableTaskLocalByteObservation(
      `Task-local byte observation unavailable: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

type NewTestRequirement = boolean | undefined | VerificationRequirement<NewTestWaiverReason>;

function waivedNewTestEvidence(requirement: NewTestRequirement): NewTestEvidence | null {
  let reason: NewTestWaiverReason | null = null;
  if (requirement === false) reason = "legacy-new-tests-required-false";
  else if (typeof requirement === "object" && requirement.kind === "waived") {
    reason = requirement.reason;
  }
  return reason === null
    ? null
    : parseNewTestEvidence(false, `verification_policy.new_tests waived: ${reason}`);
}

/**
 * What new-test observation knows besides the diff (ADR-0112): the created
 * test files a trusted run observed new testcases in, and the JVM
 * test-defining annotations the source-text rule reads.
 */
export type NewTestObservations = Readonly<{
  runObserved: readonly RunObservedTestFile[];
  jvmTestAnnotations: ReadonlySet<string>;
}>;

/** No run observed anything, and only the built-in JVM annotations are known. */
const SOURCE_TEXT_ONLY: NewTestObservations = Object.freeze({
  runObserved: Object.freeze([]),
  jvmTestAnnotations: JVM_TEST_ANNOTATIONS,
});

const sourceTextDetails = (tests: git.TestCount): string => [
  tests.java > 0 ? `java: ${tests.java} test-defining annotations` : "",
  tests.ts > 0 ? `ts: ${tests.ts} it/test` : "",
  tests.python > 0 ? `python: ${tests.python} test functions` : "",
  tests.rust > 0 ? `rust: ${tests.rust} test attributes` : "",
].filter(Boolean).join("; ");

const presentParts = (...parts: readonly (string | null)[]): string =>
  parts.filter((part): part is string => part !== null).join("; ");

const runObservedDetails = (observed: readonly RunObservedTestFile[]): string =>
  `${observed.reduce((sum, { ran }) => sum + ran, 0)} new testcases ran and passed in a trusted run ` +
  `(${observed.map(({ file, ran }) => `${file}: ${ran}`).join("; ")})`;

/** Pure new-test evidence classification from already-collected diff bytes
 *  and what the run observed.
 *
 *  New tests are observed when a trusted run ran testcases of a file the Task
 *  created (`observations.runObserved`), or the diff adds a test declaration
 *  (`countNewTests` over `observations.jvmTestAnnotations`); either way the
 *  diff must add an assertion, so empty stubs are refused.
 *
 *  The zero arms distinguish "no test declarations" from "test evidence could
 *  not be projected": files with unattributable Git patch paths (malformed or
 *  undecodable, including C-quoted non-UTF-8 names) contribute nothing to any
 *  count, so their absence is named instead of being published as a false
 *  claim about what the modified files contain. The zero-unattributable
 *  messages are byte-identical to the pre-attribution prose. */
export function analyzeNewTests(
  diff: string,
  requirement: NewTestRequirement,
  observations: NewTestObservations = SOURCE_TEXT_ONLY,
): NewTestEvidence {
  const waiver = waivedNewTestEvidence(requirement);
  if (waiver !== null) return waiver;

  const tests = git.countNewTests(diff, observations.jvmTestAnnotations);
  const unattributable = git.countUnattributableDiffFiles(diff);
  const fromRun = observations.runObserved.length > 0 ? runObservedDetails(observations.runObserved) : null;
  const observed = fromRun !== null || tests.total > 0;
  const assertions = observed ? git.countAssertions(diff) : 0;
  if (observed && assertions > 0) {
    if (fromRun === null) {
      return parseNewTestEvidence(true, `${tests.total} new test methods, ${assertions} assertions (${sourceTextDetails(tests)})`);
    }
    const fromSource = tests.total > 0 ? `${tests.total} new test methods (${sourceTextDetails(tests)})` : null;
    return parseNewTestEvidence(true, `${presentParts(fromRun, fromSource)}, ${assertions} assertions`);
  }
  if (observed) {
    const stubs = presentParts(fromRun, tests.total > 0 ? `${tests.total} test methods` : null);
    return parseNewTestEvidence(
      false,
      unattributable > 0
        ? `${stubs} but 0 assertions (empty stubs?); additionally, ${unattributable} modified file(s) had unattributable Git patch paths and their added lines are excluded from every count`
        : `${stubs} but 0 assertions (empty stubs?)`,
    );
  }
  return parseNewTestEvidence(
    false,
    unattributable > 0
      ? `new-test evidence could not be projected for ${unattributable} modified file(s) with unattributable Git patch paths; test declarations in them are neither confirmed nor denied`
      : "no test declarations found in modified files",
  );
}

export type FilePresenceResult =
  | Readonly<{ ok: true; kind: "absent" | "file" | "directory" }>
  | Readonly<{ ok: false; error: string }>;

export type NewTestObservationError =
  | Readonly<{
      kind: "git-observation-failed";
      operation:
        | "is-tracked" | "diff-since" | "diff-worktree" | "diff-index" | "diff-untracked" | "list-untracked"
        | "list-test-annotations";
      message: string;
    }>
  | Readonly<{
      kind: "filesystem-observation-failed";
      operation: "inspect-file";
      path: string;
      message: string;
    }>;

export type NewTestObservationResult<T> =
  | Readonly<{ ok: true; value: T }>
  | Readonly<{ ok: false; error: NewTestObservationError }>;

const observationOk = <T>(value: T): NewTestObservationResult<T> => Object.freeze({ ok: true, value });
const observationError = <T>(error: NewTestObservationError): NewTestObservationResult<T> =>
  Object.freeze({ ok: false, error });

export function describeNewTestObservationError(error: NewTestObservationError): string {
  const path = error.kind === "filesystem-observation-failed" ? ` ${error.path}` : "";
  return `${error.operation}${path}: ${error.message}`;
}

/** Narrow injectable filesystem/Git shell used by focused tests. */
export type DiffDeps = Readonly<{
  isTracked: (file: string) => git.GitTrackedResult;
  diffFiles: (files: string[]) => git.GitDiffResult;
  diffFilesStaged: (files: string[]) => git.GitDiffResult;
  diffFilesSince: (revision: string, files: string[]) => git.GitDiffResult;
  diffUntracked: (file: string) => git.GitDiffResult;
  inspectFilePresence: (path: string) => FilePresenceResult;
  untrackedLeaves: (path: string) => git.GitPathListResult;
  /** The repository's Java sources declaring annotation types, read only
   *  when the built-in test annotations leave new tests unobserved. */
  jvmAnnotationSources: () => git.GitAnnotationSourcesResult;
}>;

function inspectFilePresence(path: string): FilePresenceResult {
  try {
    return { ok: true, kind: lstatSync(path).isDirectory() ? "directory" : "file" };
  } catch (error) {
    const code = error instanceof Error && "code" in error ? error.code : undefined;
    return code === "ENOENT"
      ? { ok: true, kind: "absent" }
      : { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

const REAL_DIFF_DEPS: DiffDeps = {
  isTracked: git.isTracked,
  diffFiles: git.diffFiles,
  diffFilesStaged: git.diffFilesStaged,
  diffFilesSince: git.diffFilesSince,
  diffUntracked: git.diffUntracked,
  inspectFilePresence,
  untrackedLeaves: git.untrackedLeaves,
  jvmAnnotationSources: git.jvmAnnotationSources,
};

/** File presence rooted at the caller's repository. `inspectFilePresence`
 *  resolves repository-relative paths against `process.cwd()`, which for a
 *  settlement judging a spawn's linked worktree from a runtime process rooted
 *  elsewhere classifies a worktree-only file as absent and silently drops its
 *  bytes — the same misalignment the rooted Git arms exist to prevent. The
 *  repository-relative vocabulary (`canonicalRepositoryPaths`) is preserved:
 *  an absolute path resolves to itself, a relative one joins `root`. */
function inspectFilePresenceAt(root: string, path: string): FilePresenceResult {
  return inspectFilePresence(resolve(root, path));
}

/** Root-explicit diff deps: the same hardened Git boundary as
 *  `REAL_DIFF_DEPS`, rooted at the caller's repository instead of the cached
 *  runtime root. A settlement judging a spawn's linked worktree must observe
 *  the repository the work happened in — the cached root answers for whichever
 *  cwd the runtime process reports, which misaligns every diff and tracking
 *  answer against files that live in another worktree. */
export function realDiffDepsAt(root: string): DiffDeps {
  return {
    isTracked: (file) => git.isTrackedAt(root, file),
    diffFiles: (files) => git.diffFilesAt(root, files),
    diffFilesStaged: (files) => git.diffFilesStagedAt(root, files),
    diffFilesSince: (revision, files) => git.diffFilesSinceAt(root, revision, files),
    diffUntracked: (file) => git.diffUntrackedAt(root, file),
    inspectFilePresence: (path) => inspectFilePresenceAt(root, path),
    untrackedLeaves: (path) => git.untrackedLeavesAt(root, path),
    jvmAnnotationSources: () => git.jvmAnnotationSourcesAt(root),
  };
}

type DiffArm = Readonly<{
  operation: "diff-since" | "diff-worktree" | "diff-index" | "diff-untracked";
  diff: string;
}>;

/** Every diff arm of the attributed paths: since the start SHA (when one is
 *  known), worktree against index, index against HEAD, and each untracked
 *  file against /dev/null. */
function collectDiffArms(
  filesModified: readonly string[],
  deps: DiffDeps,
  startSha: string | undefined,
): NewTestObservationResult<readonly DiffArm[]> {
  if (filesModified.length === 0) return observationOk([]);
  const tracked: string[] = [];
  const untracked = new Set<string>();
  for (const file of filesModified) {
    const tracking = deps.isTracked(file);
    if (!tracking.ok) {
      return observationError({ kind: "git-observation-failed", operation: "is-tracked", message: tracking.error });
    }
    const presence = deps.inspectFilePresence(file);
    if (!presence.ok) {
      return observationError({
        kind: "filesystem-observation-failed",
        operation: "inspect-file",
        path: file,
        message: presence.error,
      });
    }
    if (tracking.tracked) tracked.push(file);
    // A directory artifact is a valid pathspec for the tracked arms, but its new
    // files exist only as untracked leaves: `--no-index` cannot diff a directory.
    if (presence.kind === "directory") {
      const leaves = deps.untrackedLeaves(file);
      if (!leaves.ok) {
        return observationError({ kind: "git-observation-failed", operation: "list-untracked", message: leaves.error });
      }
      for (const leaf of leaves.paths) untracked.add(leaf);
    } else if (!tracking.tracked && presence.kind === "file") {
      untracked.add(file);
    }
  }
  const diffs = [
    {
      operation: "diff-since" as const,
      result: startSha === undefined ? { ok: true as const, diff: "" } : deps.diffFilesSince(startSha, tracked),
    },
    { operation: "diff-worktree" as const, result: deps.diffFiles(tracked) },
    { operation: "diff-index" as const, result: deps.diffFilesStaged(tracked) },
    ...[...untracked].map((file) => ({ operation: "diff-untracked" as const, result: deps.diffUntracked(file) })),
  ];
  const failed = diffs.find(({ result }) => !result.ok);
  if (failed !== undefined && !failed.result.ok) {
    return observationError({
      kind: "git-observation-failed",
      operation: failed.operation,
      message: failed.result.error,
    });
  }
  return observationOk(diffs.map(({ operation, result }) => ({ operation, diff: result.ok ? result.diff : "" })));
}

const joinedDiff = (arms: readonly DiffArm[]): string => arms.map(({ diff }) => diff).join("\n");

export function collectDiff(
  filesModified: readonly string[],
  deps: DiffDeps = REAL_DIFF_DEPS,
  startSha?: string,
): NewTestObservationResult<string> {
  const arms = collectDiffArms(filesModified, deps, startSha);
  return arms.ok ? observationOk(joinedDiff(arms.value)) : arms;
}

/**
 * The files the Task created: absent at its baseline, so every testcase in
 * them is new. The baseline is the start SHA when the Task has one (the
 * since arm), else HEAD (the index arm); an untracked file is absent from both.
 */
function createdFilesOf(arms: readonly DiffArm[], startSha: string | undefined): readonly string[] {
  const baselineArm = startSha === undefined ? "diff-index" : "diff-since";
  const created = arms
    .filter(({ operation }) => operation === baselineArm || operation === "diff-untracked")
    .flatMap(({ diff }) => git.createdDiffFiles(diff));
  return [...new Set(created)];
}

/** Whether an added Java test line applies an annotation the built-in set does
 *  not name: only then can the repository's meta-annotations change the count. */
const appliesUnknownJvmAnnotation = (diff: string): boolean =>
  [...git.addedJvmAnnotationNames(diff)].some((name) => !JVM_TEST_ANNOTATIONS.has(name));

/**
 * Shared Claude/Pi shell operation; waiver arms avoid unnecessary Git I/O.
 *
 * `runs` is the attempt epoch's ledger (ADR-0112): when present, a trusted run
 * of a created test file observes its new testcases whatever declared them.
 * Absent (stored-evidence reconciliation reads no ledger, and an unreadable
 * one observes nothing), only source text decides. The repository's
 * annotation declarations are read only when new tests are still unobserved
 * and an added Java test line applies an annotation the built-in set does
 * not name; failing to read them is an observation failure, never a verdict.
 */
export function collectNewTestEvidence(
  filesModified: readonly string[],
  requirement: NewTestRequirement,
  startSha?: string,
  deps: DiffDeps = REAL_DIFF_DEPS,
  runs: NewTestRunEvidence | null = null,
): NewTestObservationResult<NewTestEvidence> {
  const waiver = waivedNewTestEvidence(requirement);
  if (waiver !== null) return observationOk(waiver);
  const arms = collectDiffArms(filesModified, deps, startSha);
  if (!arms.ok) return arms;
  const diff = joinedDiff(arms.value);
  const runObserved = runs === null
    ? []
    : runObservedNewTestFiles(runs.events, createdFilesOf(arms.value, startSha), runs.repositoryRoot, runs.policy);
  const builtIn = analyzeNewTests(diff, requirement, { runObserved, jvmTestAnnotations: JVM_TEST_ANNOTATIONS });
  if (builtIn.written || !appliesUnknownJvmAnnotation(diff)) return observationOk(builtIn);
  const sources = deps.jvmAnnotationSources();
  if (!sources.ok) {
    return observationError({ kind: "git-observation-failed", operation: "list-test-annotations", message: sources.error });
  }
  return observationOk(analyzeNewTests(diff, requirement, {
    runObserved,
    jvmTestAnnotations: testDefiningJvmAnnotations(sources.sources),
  }));
}
