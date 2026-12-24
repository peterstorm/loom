/**
 * Thin Task-local completion observation shell.
 *
 * It executes no Task/project command. The only effects are parser-confined
 * repository path reads, exact file snapshots, and fixed-argv Git dirty-set
 * observation through the existing repository adapter.
 */

import { lstatSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import type { Task } from "../../types";
import {
  buildTaskLocalByteObservation,
  unavailableTaskLocalByteObservation,
  type EngineSkeletonObservation,
  type NewTestEvidence,
  type TaskLocalByteObservation,
} from "../../core/implementation-application";
import type { ImplementationAttemptAuthority } from "../../core/implementation-completion";
import { environmentFault } from "../../core/attempt-fault";
import type { DeclaredArtifactBaseline } from "../../core/artifact-baseline";
import { attemptReopenBaseline, isCommentsOnlyScope } from "../../core/reopen-scope";
import { readCommentFingerprint } from "./comment-scope-observation";
import { sha256Bytes } from "../../core/digest";
import { parseGitSha } from "../../core/git-sha";
import { isEngineOwnedRuntimePath } from "../../core/engine-runtime-paths";
import type { DomainResult } from "../../core/orchestration-contract";
import type { SkeletonRecord } from "../../core/skeleton/types";
import type { ResolvedBaseDirectory } from "../../utils/no-follow-fs";
import { readRepositoryLeafNoFollow, type RepositoryLeaf } from "../../orchestration/repository-leaf";
import { captureDeclaredArtifactBaseline } from "../../utils/declared-artifact-snapshot";
import { changedRepositoryArtifactsSince } from "../../utils/repository-change-baseline";
import { canonicalRepositoryPaths, partitionWriteEvidence } from "../../utils/repository-path";
import { resolveCanonicalGitRepositoryRoot } from "../../utils/workspace-digest";
import * as git from "../../utils/git";
import {
  decideNewTestEvidence,
  waivedNewTestEvidence,
  type JvmAnnotationSourcesRead,
  type NewTestRequirement,
  type NewTestRunEvidence,
} from "../../core/new-test-observation";
import { createdDiffFiles, modifiedDiffFiles, type CreatedFile, type ModifiedFile } from "../../core/new-test-source-text";

// Callers outside the shell import the pure verdict from here.
export { analyzeNewTests } from "../../core/new-test-observation";

export type TaskLocalCompletionArgs = Readonly<{
  /** Resolved once (ADR-0116): transcript write evidence, the Task's own
   *  files and its siblings' are compared with it through the one
   *  supplied-path entry point (`canonicalRepositoryPaths`). */
  repositoryRoot: ResolvedBaseDirectory;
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
 *  the engine-skeleton observation reads every recorded path through, and a
 *  comments-only scope's implementation files are fingerprinted through (ADR-0149). */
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
 *  authority. An attempt's worktree is judged against a baseline of the main
 *  tree, which may list the State File there, so one outside the judged tree is
 *  named by its place in its own. One in no Git tree cannot appear in a Git
 *  change observation and needs no exclusion. */
export function authoritativeStateRepositoryPath(
  repositoryRoot: ResolvedBaseDirectory,
  authoritativeStatePath: string,
): string | null {
  const absoluteStatePath = resolve(authoritativeStatePath);
  const holding = holdsPath(repositoryRoot, absoluteStatePath) ? repositoryRoot : repositoryRootAround(absoluteStatePath);
  return holding === null ? null
    : canonicalRepositoryPaths(holding, [absoluteStatePath], "authoritative State File")[0] ?? null;
}

function holdsPath(root: ResolvedBaseDirectory, absolutePath: string): boolean {
  const fromRoot = relative(root, absolutePath);
  return !(fromRoot === "" || fromRoot === ".." || fromRoot.startsWith("../") ||
    fromRoot.startsWith("..\\") || isAbsolute(fromRoot));
}

function repositoryRootAround(absolutePath: string): ResolvedBaseDirectory | null {
  const root = resolveCanonicalGitRepositoryRoot(dirname(absolutePath));
  return root.ok ? root.value : null;
}

/**
 * Pair each recorded engine skeleton with the raw-bytes digest its path holds
 * now, read without following any link. An absent path, or one holding no
 * regular file, has no digest; any other failure to read throws, and the
 * observation is then unavailable.
 */
export function observeEngineSkeletons(
  repositoryRoot: ResolvedBaseDirectory,
  records: readonly SkeletonRecord[],
  readLeaf: RepositoryLeafReader,
): EngineSkeletonObservation {
  if (records.length === 0) return Object.freeze([]);
  return Object.freeze(records.map((record) => {
    const leaf = readLeaf(repositoryRoot, record.path);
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
    const parserWrites = partitionWriteEvidence(args.repositoryRoot, args.parserModifiedPaths, args.parserPathLabel);
    if (!parserWrites.ok) throw new Error(parserWrites.error.errors.join("; "));
    const parserModifiedPaths = canonicalRepositoryPaths(
      args.repositoryRoot,
      parserWrites.value.repository,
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
    // A comments-only Task's implementation files, fingerprinted now beside
    // the Review Basis fingerprints its scope carries (ADR-0149).
    const scope = args.task.reopen_scope;
    const commentScope = scope === undefined || !isCommentsOnlyScope(scope)
      ? {}
      : {
          commentScope: {
            files: scope.implementationFiles,
            current: Object.fromEntries(scope.implementationFiles.map(({ path }) =>
              [path, readCommentFingerprint(args.repositoryRoot, path, ports.readSkeletonLeaf)])),
          },
        };
    observed = buildTaskLocalByteObservation({
      attemptBaseline: baselines.attempt,
      currentAttemptScope,
      proofBaseline: baselines.proof,
      currentProofScope,
      ...reopenScope,
      ...commentScope,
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
    return unavailableTaskLocalByteObservation(environmentFault(
      "byte-observation-unavailable",
      `Task-local byte observation unavailable: ${baselines.error.message}`,
    ));
  }
  try {
    return observeAvailableTaskScope(args, baselines.value, ports);
  } catch (error) {
    return unavailableTaskLocalByteObservation(environmentFault(
      "byte-observation-unavailable",
      `Task-local byte observation unavailable: ${error instanceof Error ? error.message : String(error)}`,
    ));
  }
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
  jvmAnnotationSources: () => JvmAnnotationSourcesRead;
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
function createdFilesOf(arms: readonly DiffArm[], startSha: string | undefined): readonly CreatedFile[] {
  const baselineArm = startSha === undefined ? "diff-index" : "diff-since";
  const created = arms
    .filter(({ operation }) => operation === baselineArm || operation === "diff-untracked")
    .flatMap(({ diff }) => createdDiffFiles(diff));
  return [...new Set(created)];
}

/**
 * The files the Task changed in place: present on both sides of a tracked
 * arm and not created against its baseline. A run may compare each with its
 * baseline bytes (ADR-0118).
 */
function modifiedFilesOf(arms: readonly DiffArm[], created: readonly CreatedFile[]): readonly ModifiedFile[] {
  const createdPaths = new Set<string>(created);
  const modified = arms
    .filter(({ operation }) => operation !== "diff-untracked")
    .flatMap(({ diff }) => modifiedDiffFiles(diff))
    .filter((file) => !createdPaths.has(file));
  return [...new Set(modified)];
}

/**
 * Shared Claude/Pi shell operation: collects the Task's diff and hands it to
 * `decideNewTestEvidence` with the repository's annotation declarations as a
 * supplier it calls only when it needs them. Waiver arms avoid unnecessary
 * Git I/O.
 *
 * `runs` is the attempt epoch's ledger (ADR-0112). Absent (stored-evidence
 * reconciliation reads no ledger, and an unreadable one observes nothing),
 * only source text decides. Failing to list the annotation declarations is
 * the `list-test-annotations` observation failure, never a verdict.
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
  const createdFiles = createdFilesOf(arms.value, startSha);
  const decided = decideNewTestEvidence(
    {
      diff: joinedDiff(arms.value),
      requirement,
      createdFiles,
      modifiedFiles: modifiedFilesOf(arms.value, createdFiles),
      baselineRevision: parseGitSha(startSha),
      runs,
    },
    deps.jvmAnnotationSources,
  );
  return decided.ok
    ? observationOk(decided.value)
    : observationError({ kind: "git-observation-failed", operation: "list-test-annotations", message: decided.error.message });
}
