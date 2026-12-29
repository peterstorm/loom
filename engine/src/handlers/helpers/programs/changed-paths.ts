/**
 * Changed-path authority for standalone review scope: fixed-argv Git probes
 * (bounded retries on transient empty output, see `observeGitProbe`) that
 * derive the canonical unstaged/staged/committed path sets, the paths this
 * change created, and the added-line count a frozen scope classifies with.
 * Imperative shell — every classification rule lives in core/scope-classification.
 * Every probe reaches Git through the `GitSpawn` port: each exported entry
 * point defaults it to the policy-bound `spawnGit` and passes it explicitly
 * to each probe it runs, and tests pass a scripted fake returning
 * `GitSpawnOutcome` values.
 */
import { devNull } from 'node:os';
import { GIT_PROBE_OUTPUT_LIMIT, spawnGit, type GitSpawn } from '../../../utils/git-execution-policy';
import {
  describeGitOutcome,
  gitCleanNegative,
  gitExitedWith,
  gitStderrText,
  gitStdoutText,
  type GitExit,
} from '../../../utils/git-spawn-outcome';
import { observeGitProbe, type GitProbeObservation, type GitProbeStep } from '../../../utils/git-probe';
import type { FileRead } from '../../../utils/file-absence';
import { remembered } from '../../../core/remembered';
import { followLinks } from '../../../core/tree-links';
import { sha256Bytes } from '../../../core/digest';
import type { FileBytes } from '../../../core/fix-review';
import { parseCommitListing } from '../../../core/fix-round-convergence';
import type { GitSha } from '../../../core/git-sha';
import type { StandaloneReviewKind, StandaloneReviewMetadata } from '../../../core/standalone-review-scope';
import { classifyScope, leaveOutOrchestrationRecords, parseNumstatAdditions, reviewablePath } from '../../../core/scope-classification';

/**
 * The caller decision a confirmed-empty Git observation is handed to. The
 * canonical transient rationale lives at `observeGitProbe` (utils/git-probe):
 * the darwin verification campaign observed transient status-0/empty-stdout
 * success for HEAD/root probes, and the bounded retries discharge exactly
 * that. A still-empty answer is never ingested silently into review scope
 * authority — it reaches one of these two explicit decisions:
 *
 * - "refuse" — the output cannot legitimately be empty (a HEAD revision, or
 *   any `--branch` status probe, which always emits branch header lines);
 *   throw loudly with attribution instead of freezing fabricated authority.
 * - "legitimate" — emptiness is a real answer of this probe (a path listing
 *   with no entries, tracked numstat with no content delta); pass the empty
 *   value through after the retry budget was spent.
 */
type GitEmptyDecision = "refuse" | "legitimate";
type CandidateReference = Readonly<{ kind: "missing" }> | Readonly<{ kind: "present"; revision: string }>;
type MergeBaseCandidate = Readonly<{ kind: "no-base" }> | Readonly<{ kind: "base"; revision: string }>;

/** stdout budgets: a scope path listing or text answer, and one baseline blob.
 *  Every other probe answers a ref, a base, a numstat row or one `ls-tree`
 *  entry and keeps `GIT_PROBE_OUTPUT_LIMIT`. */
const SCOPE_LISTING_LIMIT = 16 * 1024 * 1024;
const BASELINE_BLOB_LIMIT = 64 * 1024 * 1024;

/** Shared refusal for a Git exit the probe's protocol does not accept: Git's
 *  own diagnostic when it wrote one, otherwise the caller's exact fallback
 *  label with the rendered exit, so a silent failure still names its status. */
function exitRefusal(exit: GitExit, fallback: string): Readonly<{ ok: false; error: Error }> {
  const diagnostic = gitStderrText(exit);
  return { ok: false as const, error: new Error(diagnostic || `${fallback} (${describeGitOutcome(exit)})`) };
}

/** Fatal UTF-8 decode of one NUL-delimited Git path listing: a chunk whose
 *  bytes are not valid UTF-8 refuses with attribution instead of entering
 *  scope authority as a U+FFFD-mangled path that can never match the real
 *  worktree file (the same contract workspace-digest parseListedPaths
 *  enforces for its listings). Bytes travel through a latin1 round-trip so
 *  the NUL separators split on byte boundaries before any decoding. */
function decodeListedPaths(stdout: Buffer): GitProbeStep<readonly string[], Error> {
  const chunks = stdout.toString("binary").split("\0");
  const paths: string[] = [];
  for (const [index, binary] of chunks.entries()) {
    if (binary === "") continue;
    try {
      paths.push(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(binary, "binary")));
    } catch (cause) {
      return { ok: false as const, error: new Error(`git path ${index} is not UTF-8: ${cause instanceof Error ? cause.message : String(cause)}`) };
    }
  }
  return { ok: true as const, value: Object.freeze(paths.sort()) };
}

/** The one scope-authority refusal for a confirmed-empty Git observation,
 *  stated once so every scope probe's attribution stays byte-identical and
 *  cannot drift apart under lockstep edits. */
function scopeEmptyRefusal(subject: string): Error {
  return new Error(`git ${subject} returned empty output after bounded retries; review scope authority cannot be fabricated from an empty observation`);
}

type ConfirmedEmptyObservation<T> = Extract<GitProbeObservation<T, Error>, { kind: "confirmed-empty" }>;

/** One shared post-observation resolution for the module's Git probes: a
 *  failed observation throws with the probe's own attribution, a confirmed
 *  empty reaches the caller's explicit per-site decision, and an observed
 *  value passes through. The transient-empty rationale lives at
 *  `observeGitProbe`; this helper only states the shared resolution tail
 *  once — each call site keeps its true per-site policy (empty decision,
 *  value decode) visible as parameters. */
function resolveObservation<T, R>(
  observed: GitProbeObservation<T, Error>,
  confirmedEmpty: (observation: ConfirmedEmptyObservation<T>) => R,
  observedValue: (value: T) => R,
): R {
  if (observed.kind === "failed") throw observed.error;
  if (observed.kind === "confirmed-empty") return confirmedEmpty(observed);
  return observedValue(observed.value);
}

const decoded = <T>(value: T): GitProbeStep<T, Error> => ({ ok: true as const, value });

/** Every probe runs under the shared `git-execution-policy` (production's
 *  `spawnGit`), so review scope is derived under the same ignore rules and
 *  config as every other observer.
 *
 *  One shape for every spawn→probe wrap: the shared spawn-failure refusal is
 *  stated once, and each probe passes only its own output budget, accepted
 *  exits and refusal labels — the real per-site differences (the no-index
 *  probe's status-1 acceptance, message labels) stay visible as parameters.
 *  Only an `exited` outcome reaches `classify`; a child that never started,
 *  faulted, timed out, outgrew its budget or was signalled refuses here with
 *  its rendered outcome. */
function spawnProbe<T>(
  spawn: GitSpawn,
  args: readonly string[],
  maxBuffer: number,
  classify: (exit: GitExit) => GitProbeStep<T, Error>,
): () => GitProbeStep<T, Error> {
  return () => {
    const outcome = spawn(args, { maxBuffer });
    if (outcome.kind !== "exited") {
      return { ok: false as const, error: new Error(`git ${args[0]} ${describeGitOutcome(outcome)}`) };
    }
    return classify(outcome);
  };
}

/** `spawnProbe` for the probes whose protocol accepts only status 0: every
 *  other exit refuses through `exitRefusal` with `failure` as its fallback
 *  label, and `decode` reads the accepted exit. */
function zeroExitProbe<T>(
  spawn: GitSpawn,
  args: readonly string[],
  maxBuffer: number,
  failure: string,
  decode: (exit: GitExit<0>) => GitProbeStep<T, Error>,
): () => GitProbeStep<T, Error> {
  return spawnProbe(spawn, args, maxBuffer, (exit) => gitExitedWith(exit, [0]) ? decode(exit) : exitRefusal(exit, failure));
}

function pathsProbe(spawn: GitSpawn, args: readonly string[], empty: GitEmptyDecision): readonly string[] {
  const frozenPaths = (listed: readonly string[]): readonly string[] => Object.freeze([...listed]);
  return resolveObservation(
    observeGitProbe(
      zeroExitProbe(spawn, args, SCOPE_LISTING_LIMIT, `git ${args[0]} failed`, (exit) => decodeListedPaths(exit.stdout)),
      (listed) => listed.length === 0,
    ),
    (confirmed) => {
      if (empty === "refuse") throw scopeEmptyRefusal(args.join(" "));
      return frozenPaths(confirmed.third);
    },
    frozenPaths,
  );
}

function textProbe(spawn: GitSpawn, args: readonly string[], empty: GitEmptyDecision): string {
  return resolveObservation(
    observeGitProbe(
      zeroExitProbe(spawn, args, SCOPE_LISTING_LIMIT, `git ${args[0]} failed`, (exit) => decoded(gitStdoutText(exit).trim())),
      (value) => value === "",
    ),
    (confirmed) => {
      if (empty === "refuse") throw scopeEmptyRefusal(args.join(" "));
      return confirmed.third;
    },
    (value) => value,
  );
}

function candidateReferenceProbe(spawn: GitSpawn, candidate: string): CandidateReference {
  return resolveObservation(
    observeGitProbe(
      spawnProbe<CandidateReference>(spawn, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${candidate}^{commit}`],
        GIT_PROBE_OUTPUT_LIMIT, (exit) => {
          if (gitCleanNegative(exit)) return decoded({ kind: "missing" });
          if (!gitExitedWith(exit, [0])) return exitRefusal(exit, `git cannot observe candidate ${candidate}`);
          return decoded({ kind: "present", revision: gitStdoutText(exit).trim() });
        }),
      (value) => value.kind === "present" && value.revision === "",
    ),
    () => { throw scopeEmptyRefusal(`candidate ${candidate}`); },
    (value) => value,
  );
}

function candidateMergeBaseProbe(spawn: GitSpawn, candidate: string, head: string): MergeBaseCandidate {
  return resolveObservation(
    observeGitProbe(
      spawnProbe<MergeBaseCandidate>(spawn, ["merge-base", candidate, head], GIT_PROBE_OUTPUT_LIMIT, (exit) => {
        if (gitCleanNegative(exit)) return decoded({ kind: "no-base" });
        if (!gitExitedWith(exit, [0])) return exitRefusal(exit, `git merge-base failed for ${candidate}`);
        return decoded({ kind: "base", revision: gitStdoutText(exit).trim() });
      }),
      (value) => value.kind === "base" && value.revision === "",
    ),
    () => { throw scopeEmptyRefusal(`merge-base ${candidate} ${head}`); },
    (value) => value,
  );
}

function trackedAdditionsProbe(spawn: GitSpawn, baseline: string, tracked: readonly string[]): number {
  if (tracked.length === 0) return 0;
  return resolveObservation(
    observeGitProbe(
      zeroExitProbe(spawn, ["diff", "--numstat", baseline, "--", ...tracked], GIT_PROBE_OUTPUT_LIMIT, "git diff --numstat failed",
        (exit) => decoded(gitStdoutText(exit))),
      (output) => output === "",
    ),
    // Explicit caller decision: numstat legitimately produces no lines when
    // there is no content delta to count, so confirmed-empty means zero
    // additions — never a fabricated count reaching reviewer selection.
    (confirmed) => parseNumstatAdditions(confirmed.third),
    parseNumstatAdditions,
  );
}

function untrackedAdditionsProbe(spawn: GitSpawn, untracked: readonly string[]): number {
  return untracked.reduce((sum, path) => sum + resolveObservation(
    observeGitProbe(
      // No-index numstat exits 1 whenever the file differs from /dev/null, so
      // its protocol accepts 0 and 1 — and only with a silent stderr.
      spawnProbe(spawn, ["diff", "--no-index", "--numstat", "--", devNull, path], GIT_PROBE_OUTPUT_LIMIT, (exit) =>
        gitExitedWith(exit, [0, 1]) && gitStderrText(exit) === ""
          ? decoded(gitStdoutText(exit))
          : exitRefusal(exit, `cannot measure untracked additions for ${path}`)),
      (output) => output === "",
    ),
    // No-index numstat emits a row even for an empty file. An empty success
    // after bounded retries cannot authorize zero additions, because that
    // could suppress an automatically required reviewer. This refusal is a
    // measurement invariant, not scope authority, so it stays site-local.
    () => { throw new Error(`cannot measure untracked additions for ${path}: empty output after bounded retries`); },
    parseNumstatAdditions,
  ), 0);
}

/** The exact path's one `ls-tree -z` entry in `revision`, or null when it lists nothing. */
function treeEntryProbe(spawn: GitSpawn, revision: string, path: string): string | null {
  return resolveObservation(
    observeGitProbe(
      zeroExitProbe(spawn, ["ls-tree", "-z", "--full-tree", revision, "--", path], GIT_PROBE_OUTPUT_LIMIT,
        `git ls-tree failed for ${revision}:${path}`, (exit) => decoded(gitStdoutText(exit))),
      (entry) => entry === "",
    ),
    () => null,
    (entry: string | null) => entry,
  );
}

/** One blob's bytes; `object` is the `<revision>:<path>` it was listed for. */
function blobBytesProbe(spawn: GitSpawn, blobId: string, object: string): Uint8Array {
  return resolveObservation(
    observeGitProbe(
      zeroExitProbe(spawn, ["cat-file", "blob", blobId], BASELINE_BLOB_LIMIT, `git cat-file blob failed for ${object}`,
        (exit) => decoded(new Uint8Array(exit.stdout))),
      (bytes) => bytes.length === 0,
    ),
    // An empty file is a real blob: confirmed-empty bytes are its content.
    (confirmed) => confirmed.third,
    (bytes) => bytes,
  );
}

/**
 * One fixed-argv Git probe for text authority, retried twice on status-0
 * empty stdout. The `empty` argument is the caller's confirmed-empty decision
 * (see `GitEmptyDecision`) and is required at every call site so the policy
 * for text authority is visible where the value is consumed, never defaulted.
 */
export function gitText(args: readonly string[], empty: GitEmptyDecision, spawn: GitSpawn = spawnGit): string {
  return textProbe(spawn, args, empty);
}

/**
 * The changed paths a derived review scope is the union of: reviewable paths
 * (`reviewablePath`) that are not Orchestration Records
 * (`leaveOutOrchestrationRecords`). A review reads the code a run produced, not
 * the run's own specs, plans and retros (ADR-0135); `--files` may still name
 * one. A Run records these lists and re-derives its scope from them, so a
 * recorded Run keeps the scope it was registered with.
 */
export type CanonicalChangedPaths = Readonly<{
  /** Tracked files whose worktree content differs from the index, plus untracked non-ignored files. */
  unstaged: readonly string[];
  staged: readonly string[];
  committed: readonly string[];
  base_revision: string | null;
  head_revision: string;
}>;

export type DerivedChangedPaths = Readonly<{
  authority: CanonicalChangedPaths;
  /**
   * Kept separately so diff statistics can add new files exactly once.
   * Orchestration Records stay in it and in `created`, so an explicit scope
   * that names one measures and classifies it like any other path.
   */
  untracked: readonly string[];
  /**
   * Paths that did not exist before this change: untracked files plus files
   * added (not modified) in the index or on the branch since the base
   * revision. This is what makes `newStructure` mean "new", not "deep".
   */
  created: ReadonlySet<string>;
  /** The changed Orchestration Records `authority` leaves out, sorted, so a refusal can name them. */
  orchestrationRecords: readonly string[];
}>;

/** A HEAD revision can never legitimately be empty: a confirmed-empty answer
 *  after the bounded retry refuses instead of freezing `head_revision: ""`. */
const headRevision = (spawn: GitSpawn): string => textProbe(spawn, ["rev-parse", "HEAD"], "refuse");

/** The names a main branch goes by, in the order they are tried. */
export const MAIN_REFERENCES = ["origin/main", "origin/master", "main", "master"] as const;

/** Where `head` left the main branch: its merge base with the first main ref the repository has, or null without one. */
export function branchPoint(head: string, spawn: GitSpawn = spawnGit): string | null {
  for (const candidate of MAIN_REFERENCES) {
    // A missing ref is distinct from an error: real temporary repositories
    // often have no origin/main, and merge-base reports that absence as 128.
    if (candidateReferenceProbe(spawn, candidate).kind === "missing") continue;
    const observed = candidateMergeBaseProbe(spawn, candidate, head);
    if (observed.kind === "base") return observed.revision;
  }
  return null;
}

/** The commits `head` reaches and `base` does not, or every commit `head` reaches without a base. Newest first: no commit follows its parent. */
export function commitsSince(base: string | null, head: string, spawn: GitSpawn = spawnGit): ReadonlySet<GitSha> {
  const listed = parseCommitListing(textProbe(spawn, ["rev-list", "--topo-order", base === null ? head : `${base}..${head}`], "legitimate"));
  if (!listed.ok) throw new Error(`git rev-list: ${listed.error.detail}`);
  return listed.value;
}

export function deriveChangedPaths(spawn: GitSpawn = spawnGit): DerivedChangedPaths {
  const head = headRevision(spawn);
  return changedPathsBetween(branchPoint(head, spawn), head, spawn);
}

/**
 * What changed after `reviewed`, a commit in HEAD's history, for a Fix Review
 * (loom#425). A merge of the main branch also brings in files the branch never
 * touched. Those that HEAD holds exactly as main does are left out: main's own
 * reviews read them. One the branch had changed by `reviewed` stays in: there
 * the merge took main's version over the branch's, which undid that change.
 */
export function deriveChangedPathsAfter(reviewed: string, spawn: GitSpawn = spawnGit): DerivedChangedPaths {
  const head = headRevision(spawn);
  const shared = candidateMergeBaseProbe(spawn, reviewed, head);
  if (shared.kind === "no-base" || shared.revision !== reviewed) {
    throw new Error(`the reviewed head ${reviewed} is not in HEAD's history (${head}); the branch was rewritten or is another one, so run a full review`);
  }
  const changed = changedPathsBetween(reviewed, head, spawn);
  const [before, after] = [branchPoint(reviewed, spawn), branchPoint(head, spawn)];
  if (before === null || after === null || before === after) return changed;
  const names = (from: string, to: string) => pathsProbe(spawn, ["diff", "--name-only", "-z", from, to, "--"], "legitimate");
  const branchTouched = new Set([...names(before, reviewed), ...names(after, head)]);
  const mainOnly = new Set(names(before, after).filter((path) => !branchTouched.has(path)));
  return Object.freeze({ ...changed,
    authority: Object.freeze({ ...changed.authority, committed: changed.authority.committed.filter((path) => !mainOnly.has(path)) }) });
}

function changedPathsBetween(base: string | null, head: string, spawn: GitSpawn): DerivedChangedPaths {
  const untracked = pathsProbe(spawn, ["ls-files", "--others", "--exclude-standard", "-z", "--"], "legitimate").filter(reviewablePath);
  const trackedUnstaged = pathsProbe(spawn, ["diff", "--name-only", "-z", "--"], "legitimate").filter(reviewablePath);
  const stagedAdded = pathsProbe(spawn, ["diff", "--cached", "--name-only", "--diff-filter=A", "-z", "--"], "legitimate").filter(reviewablePath);
  const committedAdded = base === null
    ? []
    : pathsProbe(spawn, ["diff", "--name-only", "--diff-filter=A", "-z", `${base}...${head}`, "--"], "legitimate").filter(reviewablePath);
  const unstaged = [...new Set([...trackedUnstaged, ...untracked])].sort();
  const staged = pathsProbe(spawn, ["diff", "--cached", "--name-only", "-z", "--"], "legitimate").filter(reviewablePath);
  const committed = base === null ? [] : pathsProbe(spawn, ["diff", "--name-only", "-z", `${base}...${head}`, "--"], "legitimate").filter(reviewablePath);
  const partition = leaveOutOrchestrationRecords({ unstaged, staged, committed });
  return Object.freeze({
    authority: Object.freeze({ ...partition.lists, base_revision: base, head_revision: head }),
    untracked,
    created: Object.freeze(new Set([...untracked, ...stagedAdded, ...committedAdded])),
    orchestrationRecords: partition.records,
  });
}

/** The revision a scope's changes are measured against: the merge base, or HEAD without one. */
export function reviewBaseline(changed: DerivedChangedPaths): string {
  return changed.authority.base_revision ?? changed.authority.head_revision;
}

/** One `ls-tree -z` entry: `<mode> <type> <object>\t<path>\0`. */
const TREE_ENTRY = /^([0-7]{6}) ([a-z]+) ([0-9a-f]+)\t([^\0]*)\0$/;
/** The mode of a symlink, which Git keeps as a blob of its target. */
const LINK_MODE = "120000";

/**
 * The exact bytes of `path` in `revision`, or null when the revision has no
 * file there (the file is new in this change, or took a directory's place). The read-coverage frozen diff
 * (ADR-0022) takes its base side from here. Absence is the plumbing answer an
 * `ls-tree` of the exact path gives by listing nothing — never a match on
 * Git's localized stderr text. Every other outcome (an invalid revision, a
 * path that names a submodule, an unreadable object) throws with
 * attribution, so an unreadable base can never become an "added file" diff.
 * Both probes go through the module's `spawnProbe`/`observeGitProbe` seam.
 */
export function baselineBlob(revision: string, path: string, spawn: GitSpawn = spawnGit): Uint8Array | null {
  const object = `${revision}:${path}`;
  const listing = treeEntryProbe(spawn, revision, path);
  if (listing === null) return null;
  const [, , type, blobId, listedPath] = TREE_ENTRY.exec(listing) ?? [];
  if (type === undefined || blobId === undefined || listedPath !== path) {
    throw new Error(`git ls-tree listed an unexpected entry for ${object}`);
  }
  if (type === "tree") return null;
  if (type !== "blob") throw new Error(`${object} is a ${type}, not a file`);
  return blobBytesProbe(spawn, blobId, object);
}

/** Every blob of `revision` by its path, and which of them are symlinks. A submodule is none. */
function blobsOf(revision: string, spawn: GitSpawn): ReadonlyMap<string, Readonly<{ id: string; isLink: boolean }>> {
  const listed = resolveObservation(
    observeGitProbe(
      zeroExitProbe(spawn, ["ls-tree", "-r", "-z", "--full-tree", revision], BASELINE_BLOB_LIMIT, `git ls-tree failed for ${revision}`,
        (exit) => decodeListedPaths(exit.stdout)),
      (entries) => entries.length === 0,
    ),
    (confirmed) => confirmed.third,
    (entries) => entries,
  );
  return new Map(listed.flatMap((entry) => {
    const [, mode, type, id, path] = TREE_ENTRY.exec(`${entry}\0`) ?? [];
    return type === "blob" && id !== undefined && path !== undefined ? [[path, { id, isLink: mode === LINK_MODE }] as const] : [];
  }));
}

/**
 * The files of `revision`: whether a path has one, and its exact bytes. A
 * symlink is followed within the revision, as `readRepositoryText` follows it
 * on disk: one that leads nowhere, to a directory or out of the repository has
 * no file, and one in a circle has a file nobody can read. An absolute target
 * is out of the repository: a revision has no place on disk.
 *
 * It lists the revision once, so asking for many paths, most of them absent,
 * costs one Git call, and one more for each file read or link followed.
 * Throws, as `baselineBlob` does, on what Git cannot read.
 */
export function filesAt(revision: string, spawn: GitSpawn = spawnGit): Readonly<{ holds: (path: string) => boolean; read: (path: string) => FileRead }> {
  const blobs = blobsOf(revision, spawn);
  const bytesOf = (path: string, id: string): Uint8Array => blobBytesProbe(spawn, id, `${revision}:${path}`);
  const targetOf = remembered((path) => {
    const blob = blobs.get(path);
    return blob?.isLink === true ? Buffer.from(bytesOf(path, blob.id)).toString("utf8") : null;
  });
  const holds = (path: string): boolean => {
    const end = followLinks(path, targetOf);
    return end.kind === "loop" || (end.kind === "path" && blobs.has(end.path));
  };
  const read = (path: string): FileRead => {
    const end = followLinks(path, targetOf);
    if (end.kind === "loop") return { kind: "refused", cause: "it leads through more symlinks than can be followed" };
    const blob = end.kind === "path" ? blobs.get(end.path) : undefined;
    return blob === undefined ? { kind: "absent" } : { kind: "bytes", bytes: bytesOf(path, blob.id) };
  };
  return { holds, read };
}

/** Whether the index holds a submodule at `path`: a directory in the worktree, and a commit in Git. */
export function isSubmodule(path: string, spawn: GitSpawn = spawnGit): boolean {
  return pathsProbe(spawn, ["ls-files", "--stage", "-z", "--", `:(literal)${path}`], "legitimate")
    .some((entry) => entry.startsWith("160000 ") && entry.endsWith(`\t${path}`));
}

/** Whether a file at exactly `path` was deleted since `revision`, in a commit or not yet committed. A submodule that took a file's place is a change of type, not a deletion. */
export function isFileDeletedSince(revision: string, path: string, spawn: GitSpawn = spawnGit): boolean {
  const only = ["--name-only", "--diff-filter=D", "--no-renames", "-z"];
  const here = ["--", `:(literal)${path}`];
  return [["diff", ...only, "HEAD", ...here], ["log", "-m", "--format=", ...only, `${revision}..HEAD`, ...here]]
    .some((args) => pathsProbe(spawn, args, "legitimate").includes(path));
}

/** The sha256 of `path` at `revision`, or null where there is no file or no revision. */
export function bytesAt(revision: string | null, path: string, spawn: GitSpawn = spawnGit): FileBytes {
  const blob = revision === null ? null : baselineBlob(revision, path, spawn);
  return blob === null ? null : sha256Bytes(blob);
}

export function metadata(
  kind: StandaloneReviewKind,
  scope: readonly string[],
  changed: DerivedChangedPaths,
  spawn: GitSpawn = spawnGit,
): StandaloneReviewMetadata {
  const scopedUntracked = new Set(changed.untracked.filter((path) => scope.includes(path)));
  const trackedScope = scope.filter((path) => !scopedUntracked.has(path));
  const baseline = reviewBaseline(changed);
  const additions = trackedAdditionsProbe(spawn, baseline, trackedScope) + untrackedAdditionsProbe(spawn, [...scopedUntracked].sort());
  return classifyScope(kind, scope, changed.created, additions);
}
