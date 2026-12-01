/**
 * Git utilities — pure functions for test counting, thin wrappers for I/O.
 * Every Git command here runs through the shared `git-execution-policy` run
 * seam; this module never spawns Git itself.
 */

import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { isExactGitSha } from "../core/git-sha";
import { annotationNamesIn, JVM_TEST_ANNOTATIONS, type JvmAnnotationSource } from "../core/new-test-observation";
import { observeGitProbe } from "./git-probe";
import {
  nulSeparatedGitPaths,
  splitNulPaths,
  worktreeVisibleLeafPaths,
  type WorktreeLeafSelection,
} from "./git-leaves";
import { runGit, type GitOutput, type GitOutputValue, type GitRun } from "./git-execution-policy";

/**
 * Resolve the git repository root FRESH: CLAUDE_PROJECT_DIR > git rev-parse >
 * undefined (caller falls back to cwd).
 *
 * The shared resolver for callers that need a repository ROOT. It was
 * previously duplicated in `utils/agent-definition.ts` with a bare empty catch, so
 * the same failure was loud here and invisible there — and an unresolved root
 * there silently drops repository-relative agent-definition candidates. One
 * implementation, one diagnostic.
 *
 * It is deliberately NOT the only path to `git` in the engine: `utils/git-leaves.ts`
 * and several handlers/orchestration modules run their own Git commands —
 * through the same `git-execution-policy` run seam this module uses — because
 * they need failures to THROW, where this module's helpers warn and return
 * `undefined`. Two failure contracts, chosen per call site; a caller that wants the warning
 * contract uses this module.
 *
 * `context` names the caller so a stderr line identifies which resolution
 * failed, not just that one did.
 */
export function resolveRepositoryRoot(context = "repository root"): string | undefined {
  if (process.env.CLAUDE_PROJECT_DIR) return process.env.CLAUDE_PROJECT_DIR;
  try {
    return probeGitWithEmptyRetry(["rev-parse", "--show-toplevel"], { stdin: "pipe" });
  } catch (error) {
    // Never silent, and never falsely reassuring: an unresolved root leaves
    // this module's helpers refusing with typed errors (never spawning Git
    // with cwd: undefined), so the warning names the resolution failure that
    // the helpers' loud refusals will point back to.
    process.stderr.write(
      `loom: git rev-parse --show-toplevel failed at ${context} (${error instanceof Error ? error.message : String(error)}) — ` +
        `git helpers refuse their observations until a repository root resolves\n`,
    );
    return undefined;
  }
}

/**
 * The resolution this module's own git commands run from, memoized by the
 * current `CLAUDE_PROJECT_DIR` or cwd key.
 *
 * It used to be `const repoRoot = resolveRepositoryRoot()` — one resolution
 * captured at import time, inherited by every helper here for the life of the
 * process. `repositoryContext` below already refused to inherit such a root,
 * and that refusal is the correct rule; it was simply not applied to the rest
 * of the file. In a worktree-driven engine, whichever caller imports this
 * module first decided the root for every later caller.
 *
 * Memoized on the resolution key (`CLAUDE_PROJECT_DIR`, else the cwd) rather
 * than on nothing: repeat calls under an unchanged environment cost no extra
 * `git rev-parse`, and a changed environment re-resolves instead of silently
 * answering for the old one.
 */
let rootCache: Readonly<{ key: string; root: string | undefined }> | null = null;

function currentRepoRoot(context = "git helper"): string | undefined {
  const key = process.env.CLAUDE_PROJECT_DIR ?? process.cwd();
  if (rootCache !== null && rootCache.key === key) return rootCache.root;
  const root = resolveRepositoryRoot(context);
  rootCache = Object.freeze({ key, root });
  return root;
}

export type GitRepositoryContext =
  | Readonly<{ ok: true; root: string; headSha: string }>
  | Readonly<{ ok: false; error: string }>;

function commandFailure(error: unknown): string {
  if (!error || typeof error !== "object") return String(error);
  const detail = error as { code?: unknown; status?: unknown; stderr?: unknown; message?: unknown };
  const code = typeof detail.code === "string" ? detail.code : null;
  const status = typeof detail.status === "number" ? `exit ${detail.status}` : null;
  const stderr = detail.stderr === undefined ? "" : String(detail.stderr).trim();
  const message = typeof detail.message === "string" ? detail.message : "git command failed";
  return [code, status, stderr || message].filter((part): part is string => part !== null && part !== "").join(": ");
}

/** Run one fixed-argv Git probe, retrying twice when it exits 0 with no output —
 *  the canonical transient empty-stdout rationale and campaign evidence live at
 *  `observeGitProbe` in utils/git-probe; a confirmed-empty throws here so the
 *  caller's existing guards refuse loudly instead of ingesting a fabrication. */
function probeGitWithEmptyRetry(
  args: readonly string[],
  run: Omit<GitRun<"text">, "output"> = {},
): string {
  const observed = observeGitProbe(() => {
    try {
      return { ok: true as const, value: runGit(args, { ...run, output: "text" }).trim() };
    } catch (error) {
      return { ok: false as const, error };
    }
  }, (value) => value === "");
  if (observed.kind === "failed") throw observed.error;
  if (observed.kind === "confirmed-empty") {
    throw new Error(`git ${args.join(" ")} returned empty output after bounded retries`);
  }
  return observed.value;
}

/** Resolve the repository root and exact HEAD as one typed proof boundary.
 *  An explicit `cwd` (a spawn's declared cwd naming a linked worktree) wins
 *  over the ambient environment: the spawn cwd is the boundary-trusted source
 *  for which repository the caller targets, so it outranks CLAUDE_PROJECT_DIR.
 *  The no-argument call preserves the historical env-then-cwd precedence. */
export function repositoryContext(cwd?: string): GitRepositoryContext {
  const base = cwd ?? (process.env.CLAUDE_PROJECT_DIR || process.cwd());
  try {
    const root = probeGitWithEmptyRetry(["rev-parse", "--show-toplevel"], { cwd: base });
    const headSha = probeGitWithEmptyRetry(["rev-parse", "--verify", "HEAD"], { cwd: root });
    if (!isExactGitSha(headSha)) {
      return { ok: false, error: `git returned an invalid HEAD for ${root}: ${JSON.stringify(headSha)}` };
    }
    return { ok: true, root, headSha };
  } catch (error) {
    return { ok: false, error: `cannot resolve repository root and HEAD from ${base}: ${commandFailure(error)}` };
  }
}

/**
 * The repository root this module's own git commands run from — the `cwd` for
 * every git command this module issues and the base every path helper here
 * resolves against.
 *
 * Still NOT the same boundary as `repositoryContext` above: that one collects
 * root and exact HEAD through two fixed-argv Git observations and returns one
 * typed result. This one answers only "where do my commands run", and both now
 * resolve against the live environment rather than one captured at module load.
 */
export function repositoryRoot(): string | undefined {
  return currentRepoRoot("repositoryRoot");
}

export type GitHeadObservation =
  | Readonly<{ ok: true; headSha: string }>
  | Readonly<{ ok: false; error: string }>;

/** Fixed-argv exact HEAD observation for implementation authority checks. */
export function observeExactHead(root: string): GitHeadObservation {
  try {
    const headSha = probeGitWithEmptyRetry(["rev-parse", "--verify", "HEAD"], { cwd: root });
    return isExactGitSha(headSha)
      ? { ok: true, headSha }
      : { ok: false, error: `git returned an invalid HEAD for ${root}: ${JSON.stringify(headSha)}` };
  } catch (error) {
    return { ok: false, error: `cannot read Git HEAD for ${root}: ${commandFailure(error)}` };
  }
}

export type GitDiffResult =
  | Readonly<{ ok: true; diff: string }>
  | Readonly<{ ok: false; error: string }>;

/**
 * Git diff drivers are workspace-authored code. A `.gitattributes` entry plus a
 * `diff.<driver>.textconv` (or `diff.external`) value in the repository's own
 * config makes an ordinary `git diff` run that command inside the calling
 * process, so an implementation Agent that writes two otherwise ordinary files
 * would execute arbitrary code inside a hook process — the process holding
 * descriptor authority over evidence, attribution, and the State File. Clean
 * and process filters are another executable path with no disable flag, so the
 * shadow Git directory below removes repository config entirely; these flags
 * remain defense in depth. Both live here because per-call-site hardening is
 * hardening one caller will eventually omit.
 */
const DIFF_DRIVER_SUPPRESSION = ["--no-textconv", "--no-ext-diff"] as const;

/**
 * Complete-postimage context is unbounded by construction, so capture carries
 * an explicit budget. `execFileSync` defaulted to 1 MiB, which made an
 * ordinary large file fail as `ENOBUFS` — indistinguishable from a broken
 * repository. The budget is named so the failure names itself.
 */
const DIFF_EVIDENCE_BUDGET_BYTES = 16 * 1024 * 1024;

const isEvidenceBudgetFailure = (error: unknown): boolean =>
  typeof error === "object" && error !== null &&
  (error as NodeJS.ErrnoException).code === "ENOBUFS";

type ShadowGitAuthority = Readonly<{
  indexPath: string;
  objectDirectory: string;
  objectFormat: "sha1" | "sha256";
  headSha: string;
}>;

function gitProbe(root: string, args: readonly string[]): string {
  return probeGitWithEmptyRetry(args, { cwd: root });
}

function absoluteGitPath(root: string, observed: string, label: string): string {
  if (observed === "") throw new Error(`git returned an empty ${label}`);
  return isAbsolute(observed) ? observed : resolve(root, observed);
}

function observeShadowGitAuthority(root: string): ShadowGitAuthority {
  const headSha = gitProbe(root, ["rev-parse", "--verify", "HEAD"]);
  if (!isExactGitSha(headSha)) throw new Error(`git returned an invalid HEAD: ${JSON.stringify(headSha)}`);
  const objectFormat = gitProbe(root, ["rev-parse", "--show-object-format"]);
  if (objectFormat !== "sha1" && objectFormat !== "sha256") {
    throw new Error(`git returned an unsupported object format: ${JSON.stringify(objectFormat)}`);
  }
  return Object.freeze({
    indexPath: absoluteGitPath(
      root,
      gitProbe(root, ["rev-parse", "--path-format=absolute", "--git-path", "index"]),
      "index path",
    ),
    objectDirectory: absoluteGitPath(
      root,
      gitProbe(root, ["rev-parse", "--path-format=absolute", "--git-path", "objects"]),
      "object directory",
    ),
    objectFormat,
    headSha,
  });
}

function shadowGitConfig(objectFormat: ShadowGitAuthority["objectFormat"]): string {
  const format = objectFormat === "sha256"
    ? "\n[extensions]\n\tobjectFormat = sha256"
    : "";
  return `[core]\n\trepositoryFormatVersion = ${objectFormat === "sha256" ? 1 : 0}\n` +
    `\tbare = false\n\tfsmonitor = false${format}\n`;
}

/** `runGit` bound to one shadow administration directory: the working
 *  directory and repository location are the lifecycle's, never the caller's. */
type ShadowGit = <K extends GitOutput>(
  args: readonly string[],
  run: Omit<GitRun<K>, "cwd" | "location">,
) => GitOutputValue[K];

/**
 * Execute with real object/index bytes but no repository-authored executable
 * configuration. Worktree attributes may still name a filter or diff driver;
 * the shadow config defines none, so Git treats those attributes as inert data.
 * `operation` runs Git only through the bound `git`, which applies the shared
 * execution policy at the shadow location; the directory is removed however
 * the operation ends.
 */
function withShadowGit<T>(root: string, operation: (git: ShadowGit) => T): T {
  const authority = observeShadowGitAuthority(root);
  const shadow = mkdtempSync(join(tmpdir(), "loom-git-shadow-"));
  let primaryError: unknown = null;
  try {
    mkdirSync(join(shadow, "refs", "heads"), { recursive: true });
    writeFileSync(join(shadow, "HEAD"), `${authority.headSha}\n`);
    writeFileSync(join(shadow, "config"), shadowGitConfig(authority.objectFormat));
    const location = Object.freeze({
      GIT_DIR: shadow,
      GIT_WORK_TREE: root,
      GIT_INDEX_FILE: authority.indexPath,
      GIT_OBJECT_DIRECTORY: authority.objectDirectory,
    });
    return operation((args, run) => runGit(args, { ...run, cwd: root, location }));
  } catch (error) {
    primaryError = error;
    throw error;
  } finally {
    try {
      rmSync(shadow, { recursive: true, force: true });
    } catch (cleanupError) {
      if (primaryError !== null) {
        throw new AggregateError(
          [primaryError, cleanupError],
          `shadow Git operation failed (${primaryError instanceof Error ? primaryError.message : String(primaryError)}) ` +
            `and its administration directory could not be cleaned up (${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)})`,
        );
      }
      throw cleanupError;
    }
  }
}

/**
 * Git diff proof boundary: command failure is not an empty diff.
 *
 * `args` always begins with the fixed `diff` subcommand; driver suppression and
 * the restricted child environment are inserted here so no entry point can
 * collect a diff without them. `acceptDifferenceExit` is reserved for
 * `--no-index`: status 1 is evidence only when stdout is an actual patch.
 */
function diffArgsAt(
  root: string,
  args: readonly string[],
  acceptDifferenceExit = false,
): GitDiffResult {
  const [subcommand, ...rest] = args;
  if (subcommand !== "diff") return { ok: false, error: "internal: diffArgsAt requires the git diff subcommand" };
  const argv: readonly string[] = [subcommand, ...DIFF_DRIVER_SUPPRESSION, ...rest];
  const argvText = argv.map((arg) => JSON.stringify(arg)).join(" ");
  try {
    return {
      ok: true,
      diff: withShadowGit(root, (git) => git(argv, {
        output: "text",
        stdin: "pipe",
        maxBuffer: DIFF_EVIDENCE_BUDGET_BYTES,
      })),
    };
  } catch (error) {
    const detail = error && typeof error === "object"
      ? error as { status?: unknown; stdout?: unknown }
      : null;
    const stdout = detail?.stdout === undefined ? "" : String(detail.stdout);
    if (acceptDifferenceExit && detail?.status === 1 && /^diff --git /m.test(stdout)) {
      return { ok: true, diff: stdout };
    }
    const failure = commandFailure(error);
    if (isEvidenceBudgetFailure(error)) {
      return {
        ok: false,
        error: `git ${argvText} exceeded the ${DIFF_EVIDENCE_BUDGET_BYTES} byte diff evidence budget: ${failure}`,
      };
    }
    if (acceptDifferenceExit && detail?.status === 1) {
      return { ok: false, error: `git diff --no-index returned status 1 without a valid patch: ${failure}` };
    }
    return { ok: false, error: `git ${argvText} failed: ${failure}` };
  }
}

/** Binary packet diff from an option-delimited revision through the hardened boundary. */
export function diffBinaryFileFromRevision(root: string, revision: string, file: string): GitDiffResult {
  return diffArgsAt(root, ["diff", "--binary", "--end-of-options", revision, "--", file]);
}

/** Binary packet diff for one untracked file; status 1 must carry a real patch. */
export function diffBinaryUntrackedFile(root: string, file: string): GitDiffResult {
  return diffArgsAt(root, ["diff", "--no-index", "--binary", "/dev/null", "--", file], true);
}

// Assertion evidence needs lexical state from the complete postimage. A normal
// three-line hunk cannot prove whether an added line is inside a multiline
// literal opened outside the hunk.
const FULL_POSTIMAGE_CONTEXT = "--unified=2147483647";

/** Diff specific files (unstaged), retaining complete postimage context. */
export function diffFiles(files: string[]): GitDiffResult {
  const root = currentRepoRoot("diffFiles");
  return root === undefined
    ? { ok: false, error: "cannot collect a diff outside a Git repository" }
    : diffFilesAt(root, files);
}

/** Diff specific files (unstaged) from an EXPLICIT root — the same hardened
 *  boundary as `diffFiles`, rooted at the caller's repository instead of the
 *  cached runtime root: a settlement judging a spawn's worktree must diff
 *  against the repository the work happened in. */
export function diffFilesAt(root: string, files: string[]): GitDiffResult {
  return files.length === 0
    ? { ok: true, diff: "" }
    : diffArgsAt(root, ["diff", FULL_POSTIMAGE_CONTEXT, "--", ...files]);
}

/** Diff specific files (staged), retaining complete postimage context. */
export function diffFilesStaged(files: string[]): GitDiffResult {
  const root = currentRepoRoot("diffFilesStaged");
  return root === undefined
    ? { ok: false, error: "cannot collect a diff outside a Git repository" }
    : diffFilesStagedAt(root, files);
}

/** Diff specific files (staged) from an EXPLICIT root — see `diffFilesAt`. */
export function diffFilesStagedAt(root: string, files: string[]): GitDiffResult {
  return files.length === 0
    ? { ok: true, diff: "" }
    : diffArgsAt(root, ["diff", "--cached", FULL_POSTIMAGE_CONTEXT, "--", ...files]);
}

/**
 * Diff committed changes from one baseline, retaining complete postimages.
 *
 * `--end-of-options` is load-bearing: `revision` reaches Git before the path
 * separator, so without it a revision-shaped value beginning with `-` is parsed
 * as an option and can redirect the diff's output to a caller-chosen path.
 */
export function diffFilesSince(revision: string, files: string[]): GitDiffResult {
  const root = currentRepoRoot("diffFilesSince");
  return root === undefined
    ? { ok: false, error: "cannot collect a diff outside a Git repository" }
    : diffFilesSinceAt(root, revision, files);
}

/** Diff committed changes from one baseline from an EXPLICIT root —
 *  see `diffFilesAt`. */
export function diffFilesSinceAt(root: string, revision: string, files: string[]): GitDiffResult {
  return files.length === 0
    ? { ok: true, diff: "" }
    : diffArgsAt(root, ["diff", FULL_POSTIMAGE_CONTEXT, "--end-of-options", revision, "HEAD", "--", ...files]);
}

/** Which Git-dirty paths to name: worktree bytes that differ from the index,
 *  index entries that differ from HEAD, or untracked files Git does not ignore. */
export type ChangedPathSource = "worktree" | "index" | "untracked";

/**
 * One NUL-record Git path listing, classified by what Git must do to answer it
 * — the class, not the caller, selects where the command runs:
 *
 * - `content-hashing`: Git re-hashes file content (`git diff --name-only`
 *   re-hashes every stat-dirty tracked file), and that re-hash runs the file's
 *   clean filter — repository-authored code, the same executable path
 *   `diffArgsAt` closes for patches. It runs in the shadow administration
 *   directory, where no filter is defined, so filter attributes are inert data
 *   and the bytes are compared raw.
 * - `filter-free`: Git only lists index and worktree names, hashing nothing,
 *   and must honour the repository's own ignore rules (`info/exclude`,
 *   `core.excludesFile`), which the shadow directory drops. It runs in the
 *   repository under the shared execution policy.
 */
export type GitPathListing = Readonly<{
  hashing: "content-hashing" | "filter-free";
  argv: readonly string[];
}>;

/** The one classified listing for each dirty-path source (pure). */
export function changedPathListing(source: ChangedPathSource): GitPathListing {
  switch (source) {
    case "worktree":
      return Object.freeze({
        hashing: "content-hashing",
        argv: Object.freeze(["diff", ...DIFF_DRIVER_SUPPRESSION, "--name-only", "-z", "--"]),
      });
    case "index":
      return Object.freeze({
        hashing: "content-hashing",
        argv: Object.freeze(["diff", ...DIFF_DRIVER_SUPPRESSION, "--cached", "--name-only", "-z", "--"]),
      });
    case "untracked":
      return Object.freeze({
        hashing: "filter-free",
        argv: Object.freeze(["ls-files", "--others", "--exclude-standard", "-z", "--"]),
      });
  }
}

/** Run one classified listing on the route its class requires. */
function gitPathListing(root: string, listing: GitPathListing): readonly string[] {
  if (listing.hashing === "filter-free") return nulSeparatedGitPaths(root, listing.argv);
  return splitNulPaths(withShadowGit(root, (git) => git(listing.argv, { output: "bytes" })));
}

/**
 * The repository-relative paths Git reports as dirty for one source, each
 * listed on the route `changedPathListing` classifies it for. For a repository
 * that does rely on a clean filter, a file whose raw bytes differ from its
 * filtered blob is named as changed: an over-report a byte baseline absorbs,
 * never a missed change. THROWS on failure, like the leaf enumerator.
 */
export function changedPaths(root: string, source: ChangedPathSource): readonly string[] {
  return gitPathListing(root, changedPathListing(source));
}

export type GitTrackedResult =
  | Readonly<{ ok: true; tracked: boolean }>
  | Readonly<{ ok: false; error: string }>;

/**
 * Parse Git's tracking answer without collapsing infrastructure failure into
 * "untracked". `ls-files --error-unmatch` uses exit 1 for the one expected
 * negative answer; every other failure leaves tracking authority unknown.
 */
export function isTrackedAt(root: string, file: string): GitTrackedResult {
  try {
    const tracked = withShadowGit(root, (git) => {
      try {
        git(["ls-files", "--error-unmatch", "--", file], { output: "discard" });
        return true;
      } catch (error) {
        const status = typeof error === "object" && error !== null && "status" in error
          ? (error as { status?: unknown }).status
          : undefined;
        if (status === 1) return false;
        throw error;
      }
    });
    return { ok: true, tracked };
  } catch (error) {
    return { ok: false, error: `cannot determine whether ${JSON.stringify(file)} is tracked: ${commandFailure(error)}` };
  }
}

export function isTracked(file: string): GitTrackedResult {
  const root = currentRepoRoot("isTracked");
  return root === undefined
    ? { ok: false, error: "cannot inspect tracking outside a Git repository" }
    : isTrackedAt(root, file);
}

/** Diff untracked file against /dev/null without collapsing command failure. */
export function diffUntracked(file: string): GitDiffResult {
  const root = currentRepoRoot("diffUntracked");
  return root === undefined
    ? { ok: false, error: "cannot diff an untracked file outside a Git repository" }
    : diffUntrackedAt(root, file);
}

/** Diff one untracked file against /dev/null from an EXPLICIT root —
 *  see `diffFilesAt`. */
export function diffUntrackedAt(root: string, file: string): GitDiffResult {
  return diffArgsAt(root, ["diff", "--no-index", FULL_POSTIMAGE_CONTEXT, "/dev/null", "--", file], true);
}

export type GitPathListResult =
  | Readonly<{ ok: true; paths: readonly string[] }>
  | Readonly<{ ok: false; error: string }>;

/** Git-visible untracked leaves at or below one repository path, sorted.
 *  `--no-index` diffs one file, never a directory, so a directory artifact's
 *  new files must be enumerated first. */
export function untrackedLeaves(path: string): GitPathListResult {
  const root = currentRepoRoot("untrackedLeaves");
  return root === undefined
    ? { ok: false, error: "cannot list untracked files outside a Git repository" }
    : untrackedLeavesAt(root, path);
}

/** Untracked leaves from an EXPLICIT root — see `diffFilesAt`. */
export function untrackedLeavesAt(root: string, path: string): GitPathListResult {
  return listedLeaves(root, path, "untracked", "untracked files");
}

/** Every Git-visible leaf at or below one repository path — tracked
 *  (including a deleted index entry) or untracked, never ignored — sorted. */
export function visibleLeavesAt(root: string, path: string): GitPathListResult {
  return listedLeaves(root, path, "visible", "Git-visible files");
}

/** The warn-and-return Result adapter over the one throwing leaf enumerator
 *  in `git-leaves.ts`, which owns the pathspec and ignore semantics. The
 *  enumerator runs under the shared `git-execution-policy` (allow-listed
 *  environment, fsmonitor disabled) but outside the shadow directory, whose
 *  absent `info/exclude` would change the ignore rules it must honour — a
 *  `filter-free` listing in `GitPathListing`'s terms. */
function listedLeaves(
  root: string,
  path: string,
  selection: WorktreeLeafSelection,
  description: string,
): GitPathListResult {
  try {
    return { ok: true, paths: worktreeVisibleLeafPaths(root, path, selection) };
  } catch (error) {
    return { ok: false, error: `cannot list ${description} below ${JSON.stringify(path)}: ${commandFailure(error)}` };
  }
}

export type GitAnnotationSourcesResult =
  | Readonly<{ ok: true; sources: readonly JvmAnnotationSource[] }>
  | Readonly<{ ok: false; error: string }>;

/** The largest Java source read for annotation declarations; an annotation type is a few lines. */
const ANNOTATION_SOURCE_BUDGET_BYTES = 1024 * 1024;

/**
 * Every Git-visible Java source in the worktree (tracked, or untracked and not
 * ignored) that declares an annotation type, with its bytes, for the JVM
 * meta-annotation lookup (ADR-0112). `git grep` finds the files under the
 * shared execution policy, outside the shadow directory for the reason
 * `git-leaves.ts` gives (ignore rules), and runs no filter or diff driver;
 * its exit 1 is the one expected "no file declares one". Only regular files
 * are read, so a symlink never takes the read outside the worktree. A file
 * over the budget (generated code, never a hand-written annotation type) is
 * left out: the lookup only widens the built-in set, so leaving one out can
 * keep a test uncounted but never counts a non-test.
 */
export function jvmAnnotationSourcesAt(root: string): GitAnnotationSourcesResult {
  let paths: readonly string[];
  try {
    paths = nulSeparatedGitPaths(root, [
      "grep", "--untracked", "-I", "-l", "-z", "-E", "-e", "@[[:space:]]*interface", "--", "*.java",
    ]);
  } catch (error) {
    const status = typeof error === "object" && error !== null && "status" in error
      ? (error as { status?: unknown }).status
      : undefined;
    if (status === 1) return { ok: true, sources: [] };
    return { ok: false, error: `cannot list Java annotation declarations: ${commandFailure(error)}` };
  }
  try {
    const sources = paths.flatMap((path) => {
      const absolute = join(root, path);
      const stat = lstatSync(absolute);
      if (!stat.isFile() || stat.size > ANNOTATION_SOURCE_BUDGET_BYTES) return [];
      return [Object.freeze({ path, content: readFileSync(absolute, "utf-8") })];
    });
    return { ok: true, sources: Object.freeze(sources) };
  } catch (error) {
    return { ok: false, error: `cannot read Java annotation declarations: ${commandFailure(error)}` };
  }
}

/** `jvmAnnotationSourcesAt` from the cached runtime root. */
export function jvmAnnotationSources(): GitAnnotationSourcesResult {
  const root = currentRepoRoot("jvmAnnotationSources");
  return root === undefined
    ? { ok: false, error: "cannot list Java annotation declarations outside a Git repository" }
    : jvmAnnotationSourcesAt(root);
}

// --- Pure functions for test evidence (no git calls) ---

export interface TestCount {
  readonly java: number;
  readonly ts: number;
  readonly python: number;
  readonly rust: number;
  readonly total: number;
}

/** One added postimage line, projected to executable code. `followsAdded`
 *  holds when the postimage line directly before it, in the same diff entry
 *  and hunk, was itself added; a context line or a hunk header between them
 *  breaks that adjacency. */
type AddedExecutableLine = Readonly<{ path: string | null; code: string; followsAdded: boolean }>;

const isTestSourcePath = (path: string): boolean =>
  /(?:^|\/)(?:tests?|__tests__|spec)\//.test(path) ||
  /(?:Test|Tests|Spec)\.java$/.test(path) ||
  /(?:^|\/)(?:test_[^/]+|[^/]+_test)\.py$/.test(path) ||
  /\.(?:test|spec)\.[jt]sx?$/.test(path) ||
  /\.rs$/.test(path);

/**
 * A path is evidence only when Git emitted a header boundary for it.
 *
 * `+++ b/` is not a content marker: a source line whose text is
 * `++ b/x.test.ts` is rendered as `+++ b/x.test.ts`, indistinguishable from a
 * real header. The parser below therefore accepts the ordered `---`/`+++`
 * header pair only while a `diff --git` entry is in its prelude. The first hunk
 * marker closes that prelude permanently, and malformed/quoted paths are parsed
 * or rejected before any added line can become evidence. Without this, two
 * lines in any non-test file fabricated `new_tests_written: true` for a Task.
 */
const isAttributedPath = (path: string | null): path is string => path !== null;

type GitPatchPath = Readonly<{ kind: "file"; path: string }> | Readonly<{ kind: "null" }>;

type DiffEntryScanState =
  | Readonly<{ kind: "outside" }>
  | Readonly<{ kind: "prelude-old" }>
  | Readonly<{ kind: "prelude-new"; created: boolean }>
  | Readonly<{ kind: "prelude-hunk"; path: string | null; created: boolean }>
  | Readonly<{ kind: "hunk"; path: string | null; lexical: AssertionLexicalState }>
  | Readonly<{ kind: "invalid" }>;

const GIT_ESCAPES: Readonly<Record<string, number>> = Object.freeze({
  a: 0x07,
  b: 0x08,
  t: 0x09,
  n: 0x0a,
  v: 0x0b,
  f: 0x0c,
  r: 0x0d,
  "\\": 0x5c,
  '"': 0x22,
});

/** Decode Git's C-quoted path token to UTF-8, rejecting every unknown escape. */
function decodeGitQuotedPath(token: string): string | null {
  if (token.length < 2 || token[0] !== '"' || token[token.length - 1] !== '"') return null;
  const bytes: number[] = [];
  const encoder = new TextEncoder();
  for (let index = 1; index < token.length - 1; index += 1) {
    const char = token[index];
    if (char !== "\\") {
      const point = token.codePointAt(index);
      if (point === undefined) return null;
      bytes.push(...encoder.encode(String.fromCodePoint(point)));
      if (point > 0xffff) index += 1;
      continue;
    }
    const escaped = token[++index];
    if (escaped === undefined || index >= token.length - 1) return null;
    if (/[0-7]/.test(escaped)) {
      const octal = token.slice(index).match(/^[0-7]{1,3}/)?.[0];
      if (octal === undefined) return null;
      const byte = Number.parseInt(octal, 8);
      if (byte > 0xff) return null;
      bytes.push(byte);
      index += octal.length - 1;
      continue;
    }
    const byte = GIT_ESCAPES[escaped];
    if (byte === undefined) return null;
    bytes.push(byte);
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(bytes));
  } catch {
    return null;
  }
}

/** Parse one complete `---`/`+++` path payload; no best-effort normalization. */
function parseGitPatchPath(raw: string, prefix: "a/" | "b/"): GitPatchPath | null {
  if (raw === "/dev/null") return Object.freeze({ kind: "null" });
  const quoted = raw.startsWith('"');
  if (!quoted && raw.includes("\t") && (!raw.endsWith("\t") || raw.slice(0, -1).includes("\t"))) return null;
  let token = raw;
  if (!quoted && raw.endsWith("\t")) token = raw.slice(0, -1);
  const decoded = quoted ? decodeGitQuotedPath(token) : token;
  if (decoded === null || !decoded.startsWith(prefix) || decoded.length === prefix.length) return null;
  return Object.freeze({ kind: "file", path: decoded.slice(prefix.length) });
}

const isHunkHeader = (line: string): boolean =>
  /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@(?: .*)?$/.test(line);

const languageOfTestSource = (path: string | null): "java" | "ts" | "python" | "rust" | "unknown" | null => {
  if (path === null) return null; // Lexical projection only; never evidence.
  if (!isTestSourcePath(path)) return "unknown";
  if (path.endsWith(".java")) return "java";
  if (/\.[jt]sx?$/.test(path)) return "ts";
  if (path.endsWith(".py")) return "python";
  if (path.endsWith(".rs")) return "rust";
  return "unknown";
};

const matchingParenthesis = (code: string, open: number): number | null => {
  let depth = 1;
  for (let index = open + 1; index < code.length; index += 1) {
    if (code[index] === "(") depth += 1;
    if (code[index] === ")") {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return null;
};

/** What one projected line says about a runner invocation. `awaiting-title` is
 *  a call whose open parenthesis ends the line (`test(` with the title on the
 *  next line, as a formatter prints a long title): the line alone proves
 *  nothing, so the next non-blank added line of the same file decides it. */
type TypeScriptTestCallLine = "call" | "awaiting-title" | "none";

const typeScriptTestCallOf = (code: string): TypeScriptTestCallLine => {
  // `.skip` and `.todo` declare a test that does not run, so they are no evidence.
  const calls = /(?:^|\s)(?:it|test)(?:\.(?:each|for|concurrent|sequential|only|fails|prop))*\s*\(/g;
  let awaitingTitle = false;
  for (const match of code.matchAll(calls)) {
    const start = match.index ?? 0;
    const prefix = code.slice(0, start).trimEnd();
    // A declaration named `test` has the same local token shape as a call once
    // strings/comments are projected away. Its preceding `function` keyword is
    // the grammar distinction that prevents helper declarations becoming test
    // evidence.
    if (/\bfunction\s*\*?\s*$/.test(prefix)) continue;
    const open = start + match[0].lastIndexOf("(");
    const close = matchingParenthesis(code, open);
    // Evidence requires a complete call expression on this projected line.
    // A method declaration either opens its body after the parameters or adds
    // a return-type annotation (`test(): void {}` / interface overload `;`).
    // Runner callback blocks are nested inside the invocation's parentheses.
    if (close === null) {
      // Multiline runner callbacks commonly close on a later added line. Their
      // title literal is projected away, leaving a leading comma; an unfinished
      // method signature has no argument separator and proves no test call.
      const rest = code.slice(open + 1).trim();
      if (rest.startsWith(",")) return "call";
      if (rest === "") awaitingTitle = true;
      continue;
    }
    const suffix = code.slice(close + 1).trimStart();
    if (suffix.startsWith("{") || suffix.startsWith(":")) continue;
    return "call";
  }
  return awaitingTitle ? "awaiting-title" : "none";
};

/** A runner call left open by an earlier added line, waiting for its title. */
type RunnerCallCarry =
  | Readonly<{ kind: "idle" }>
  | Readonly<{ kind: "awaiting-title"; path: string }>;

const IDLE_RUNNER_CALL: RunnerCallCarry = Object.freeze({ kind: "idle" });

/**
 * One added line of a TypeScript test source: how many runner calls it
 * completes, and what it leaves open for the next line (pure).
 *
 * An open call is a runner invocation when the next non-blank added line of
 * the same file, with no context line or hunk header between, opens with the
 * separator a projected title literal leaves behind. Blank lines (including
 * comment-only lines, projected empty) keep it waiting; any other line decides
 * it. A method signature continues with a parameter (`a: string,`) and an
 * unrelated line with anything else, so neither becomes evidence.
 */
const stepTypeScriptRunnerCalls = (
  carry: RunnerCallCarry,
  path: string,
  line: AddedExecutableLine,
): Readonly<{ calls: number; carry: RunnerCallCarry }> => {
  const pending = carry.kind === "awaiting-title" && carry.path === path && line.followsAdded;
  if (pending && line.code.trim() === "") return { calls: 0, carry };
  const completed = pending && line.code.trimStart().startsWith(",") ? 1 : 0;
  const call = typeScriptTestCallOf(line.code);
  return {
    calls: completed + (call === "call" ? 1 : 0),
    carry: call === "awaiting-title" ? Object.freeze({ kind: "awaiting-title", path }) : IDLE_RUNNER_CALL,
  };
};

/** Whether projected Java code applies an annotation `testAnnotations` names. */
const carriesTestAnnotation = (code: string, testAnnotations: ReadonlySet<string>): boolean =>
  annotationNamesIn(code).some((name) => testAnnotations.has(name));

/**
 * A Rust test attribute: `#[test]` and every path ending in `test`
 * (`#[tokio::test]`, `#[async_std::test]`, `#[test_log::test]`), and the
 * test-defining attribute macros of rstest, test-case, quickcheck and
 * wasm-bindgen-test. `#[cfg(test)]` declares none.
 */
const RUST_TEST_ATTRIBUTE =
  /#\[\s*(?:[A-Za-z_]\w*\s*::\s*)*(?:test|rstest|test_case|quickcheck|wasm_bindgen_test)\b/;

/**
 * Heuristically count added executable test declarations in a diff string
 * (pure): the source-text rule for new tests (ADR-0112). A Java line counts
 * when it applies an annotation `jvmTestAnnotations` names, by default every
 * built-in JUnit Platform and jqwik one; the caller widens it with the
 * repository's own meta-annotations (`testDefiningJvmAnnotations`).
 */
export function countNewTests(
  diffContent: string,
  jvmTestAnnotations: ReadonlySet<string> = JVM_TEST_ANNOTATIONS,
): TestCount {
  const { lines } = executableAddedLines(diffContent);
  let java = 0;
  let ts = 0;
  let python = 0;
  let rust = 0;
  let runnerCall = IDLE_RUNNER_CALL;

  for (const line of lines) {
    const { path, code } = line;
    const language = languageOfTestSource(path);
    const step = isAttributedPath(path) && language === "ts"
      ? stepTypeScriptRunnerCalls(runnerCall, path, line)
      : { calls: 0, carry: IDLE_RUNNER_CALL };
    runnerCall = step.carry;
    ts += step.calls;
    if (!isAttributedPath(path)) continue;
    if (language === "java" && carriesTestAnnotation(code, jvmTestAnnotations)) java++;
    // Python test classes are only collection containers; executable evidence
    // is a test_* function or method. Counting the class declaration itself
    // accepts an empty helper-only class that pytest collects as zero tests.
    if (language === "python" && /\bdef\s+test_/.test(code)) python++;
    if (language === "rust" && RUST_TEST_ATTRIBUTE.test(code)) rust++;
  }

  return { java, ts, python, rust, total: java + ts + python + rust };
}

/** The simple names of every annotation an added Java test-source line applies (pure). */
export function addedJvmAnnotationNames(diffContent: string): ReadonlySet<string> {
  return new Set(executableAddedLines(diffContent).lines
    .filter(({ path }) => languageOfTestSource(path) === "java")
    .flatMap(({ code }) => annotationNamesIn(code)));
}

/** The files a diff creates: entries whose old side is `/dev/null` (pure). */
export function createdDiffFiles(diffContent: string): readonly string[] {
  return executableAddedLines(diffContent).createdFiles;
}

type AssertionQuote = "'" | '"' | "`" | "'''" | '"""' | null;
type JsxAttributeQuote = "'" | '"' | null;

type AssertionLexicalState = Readonly<{
  blockCommentDepth: number;
  quote: AssertionQuote;
  rustRawStringHashes: number | null;
  jsxDepth: number;
  jsxInTag: boolean;
  jsxTagClosing: boolean;
  jsxAttributeQuote: JsxAttributeQuote;
  jsxExpressionDepth: number;
  jsxExpressionOwnerDepth: number;
}>;

const INITIAL_ASSERTION_STATE: AssertionLexicalState = Object.freeze({
  blockCommentDepth: 0,
  quote: null,
  rustRawStringHashes: null,
  jsxDepth: 0,
  jsxInTag: false,
  jsxTagClosing: false,
  jsxAttributeQuote: null,
  jsxExpressionDepth: 0,
  jsxExpressionOwnerDepth: 0,
});

const isTripleQuote = (quote: AssertionQuote): quote is "'''" | '"""' =>
  quote === "'''" || quote === '"""';

const isEscapedAt = (line: string, index: number): boolean => {
  let backslashes = 0;
  for (let cursor = index - 1; cursor >= 0 && line[cursor] === "\\"; cursor -= 1) backslashes += 1;
  return backslashes % 2 === 1;
};

const nonWhitespaceBefore = (line: string, index: number): string | null => {
  for (let cursor = index - 1; cursor >= 0; cursor -= 1) {
    if (!/\s/.test(line[cursor])) return line[cursor];
  }
  return null;
};

const nonWhitespaceAfter = (line: string, index: number): string | null => {
  for (let cursor = index + 1; cursor < line.length; cursor += 1) {
    if (!/\s/.test(line[cursor])) return line[cursor];
  }
  return null;
};

/** Find the closing `>` of a TS generic list, ignoring nested generics and quoted type literals. */
const matchingGenericClose = (line: string, index: number): number | null => {
  let depth = 1;
  let quote: "'" | '"' | "`" | null = null;
  let escaped = false;
  for (let cursor = index + 1; cursor < line.length; cursor += 1) {
    const char = line[cursor];
    if (quote !== null) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === "'" || char === '"' || char === "`") {
      quote = char;
    } else if (char === "<") {
      depth += 1;
    } else if (char === ">" && line[cursor - 1] !== "=") {
      depth -= 1;
      if (depth === 0) return cursor;
    }
  }
  return null;
};

/** Detect a TSX generic-arrow prefix without treating it as a root JSX tag. */
const beginsTsxGenericParameters = (line: string, index: number): boolean => {
  const close = matchingGenericClose(line, index);
  const candidate = line.slice(index + 1, close ?? undefined);
  if (!/^[A-Za-z_$][\w$]*(?:\s+extends\b|\s*=|\s*,)/.test(candidate)) return false;
  return close === null || nonWhitespaceAfter(line, close) === "(";
};

/** A root TSX tag can only begin where an expression may begin, never at an operator's `>`. */
const beginsRootJsxTag = (line: string, index: number, projectedCode: string): boolean => {
  if (line[index] !== "<" || beginsTsxGenericParameters(line, index)) return false;
  const next = nonWhitespaceAfter(line, index);
  if (next === null || !/[A-Za-z_$>]/.test(next)) return false;
  const previous = nonWhitespaceBefore(line, index);
  return previous === null || /[=([{,:;!?]|>/.test(previous) ||
    /(?:^|\W)(?:return|yield)\s*$/.test(projectedCode.trimEnd());
};

const followsControlFlowCondition = (code: string): boolean => {
  const trimmed = code.trimEnd();
  if (!trimmed.endsWith(")")) return false;
  let depth = 0;
  for (let cursor = trimmed.length - 1; cursor >= 0; cursor -= 1) {
    const char = trimmed[cursor];
    if (char === ")") depth += 1;
    else if (char === "(") {
      depth -= 1;
      if (depth === 0) {
        return /(?:^|\W)(?:if|while|for)\s*$/.test(trimmed.slice(0, cursor));
      }
    }
  }
  return false;
};

const canBeginRegexLiteral = (code: string): boolean => {
  const trimmed = code.trimEnd();
  if (trimmed === "" || /[([{,:;=!?&|+*%^~<>}\-]$/.test(trimmed)) return true;
  if (followsControlFlowCondition(trimmed)) return true;
  return /(?:^|\s)(?:return|case|throw|else|do|yield|await|typeof|instanceof|in|of|delete|void|new)$/.test(trimmed);
};

const beginsRustRawString = (line: string, index: number): Readonly<{ length: number; hashes: number }> | null => {
  if (index > 0 && /[A-Za-z0-9_]/.test(line[index - 1])) return null;
  const match = /^(?:br|rb|r)(#*)"/.exec(line.slice(index));
  return match === null ? null : Object.freeze({ length: match[0].length, hashes: match[1].length });
};

/** Project executable code while retaining language lexical and TSX structure across lines. */
function assertionCodeLine(
  line: string,
  initial: AssertionLexicalState,
  path: string | null,
): Readonly<{ code: string; state: AssertionLexicalState }> {
  let blockCommentDepth = initial.blockCommentDepth;
  let quote = initial.quote;
  let rustRawStringHashes = initial.rustRawStringHashes;
  let regexLiteral = false;
  let regexCharacterClass = false;
  let jsxDepth = initial.jsxDepth;
  let jsxInTag = initial.jsxInTag;
  let jsxTagClosing = initial.jsxTagClosing;
  let jsxAttributeQuote = initial.jsxAttributeQuote;
  let jsxExpressionDepth = initial.jsxExpressionDepth;
  let jsxExpressionOwnerDepth = initial.jsxExpressionOwnerDepth;
  let escaped = false;
  let code = "";
  const isTsx = path !== null && /\.[jt]sx$/.test(path);
  const language = languageOfTestSource(path);

  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    const next = line[index + 1];
    const inJsxStructure = isTsx && jsxDepth > 0 &&
      (jsxExpressionDepth === 0 || jsxDepth > jsxExpressionOwnerDepth);

    if (inJsxStructure) {
      if (jsxInTag) {
        if (jsxAttributeQuote !== null) {
          if (char === jsxAttributeQuote) jsxAttributeQuote = null;
          continue;
        }
        if (char === "'" || char === '"') {
          jsxAttributeQuote = char;
          continue;
        }
        if (char === "{") {
          jsxExpressionDepth = 1;
          jsxExpressionOwnerDepth = jsxDepth;
          code += char;
          continue;
        }
        if (char === ">") {
          const selfClosing = nonWhitespaceBefore(line, index) === "/";
          if (jsxTagClosing || selfClosing) jsxDepth = Math.max(0, jsxDepth - 1);
          jsxInTag = false;
          jsxTagClosing = false;
        }
        continue;
      }
      if (char === "{") {
        jsxExpressionDepth = 1;
        jsxExpressionOwnerDepth = jsxDepth;
        code += char;
        continue;
      }
      if (char === "<") {
        jsxTagClosing = nonWhitespaceAfter(line, index) === "/";
        if (!jsxTagClosing) jsxDepth += 1;
        jsxInTag = true;
      }
      continue;
    }

    if (regexLiteral) {
      if (escaped) {
        escaped = false;
      } else if (char === "\\") {
        escaped = true;
      } else if (char === "[") {
        regexCharacterClass = true;
      } else if (char === "]") {
        regexCharacterClass = false;
      } else if (char === "/" && !regexCharacterClass) {
        regexLiteral = false;
      }
      continue;
    }
    if (rustRawStringHashes !== null) {
      const closing = `"${"#".repeat(rustRawStringHashes)}`;
      if (line.startsWith(closing, index)) {
        rustRawStringHashes = null;
        index += closing.length - 1;
      }
      continue;
    }
    if (blockCommentDepth > 0) {
      if (char === "/" && next === "*" && (language === "rust" || language === null)) {
        blockCommentDepth += 1;
        index += 1;
      } else if (char === "*" && next === "/") {
        blockCommentDepth -= 1;
        index += 1;
      }
      continue;
    }
    if (quote !== null) {
      if (isTripleQuote(quote)) {
        if (line.startsWith(quote, index) && !isEscapedAt(line, index)) {
          quote = null;
          index += 2;
        }
      } else if (escaped) {
        escaped = false;
      } else if (char === "\\") {
        escaped = true;
      } else if (char === quote) {
        quote = null;
      }
      continue;
    }
    if (char === "/" && next === "*") {
      blockCommentDepth = 1;
      index += 1;
      continue;
    }
    if (char === "/" && next === "/") break;
    if ((language === "ts" || language === null) && char === "/" && canBeginRegexLiteral(code)) {
      regexLiteral = true;
      regexCharacterClass = false;
      continue;
    }
    if (language === "python" && char === "#") break;
    if (language === null && char === "#" && next !== "[") break;
    const triple = line.slice(index, index + 3);
    if (triple === "'''" || triple === '"""') {
      quote = triple;
      index += 2;
      continue;
    }
    if (language === "rust" || language === null) {
      const rawString = beginsRustRawString(line, index);
      if (rawString !== null) {
        rustRawStringHashes = rawString.hashes;
        index += rawString.length - 1;
        continue;
      }
    }
    if (char === "'" || char === '"' || char === "`") {
      quote = char;
      continue;
    }
    if (isTsx && beginsRootJsxTag(line, index, code)) {
      jsxDepth += 1;
      jsxInTag = true;
      jsxTagClosing = false;
      continue;
    }
    if (isTsx && jsxExpressionDepth > 0) {
      if (char === "{") jsxExpressionDepth += 1;
      if (char === "}") jsxExpressionDepth -= 1;
    }
    code += char;
  }
  // Rust ordinary and byte strings may cross physical lines. A trailing
  // backslash continues ordinary strings in JS/TS and Python; otherwise
  // non-Rust ordinary quotes terminate at the physical line.
  const continuedOrdinaryQuote = escaped &&
    (language === "ts" || language === "python" || language === null);
  if (quote === "'" && !continuedOrdinaryQuote) quote = null;
  if (quote === '"' && language !== "rust" && !continuedOrdinaryQuote) quote = null;
  const state = Object.freeze({
    blockCommentDepth,
    quote,
    rustRawStringHashes,
    jsxDepth,
    jsxInTag,
    jsxTagClosing,
    jsxAttributeQuote,
    jsxExpressionDepth,
    jsxExpressionOwnerDepth,
  });
  return Object.freeze({ code, state });
}

/** Project path-bound added executable code from complete-postimage patch bytes.
 *
 *  `unattributableFiles` counts diff entries whose header pair could not be
 *  parsed — malformed patch paths, and Git's C-quoted paths whose decoded
 *  bytes are not valid UTF-8. Their added lines are dropped from every count
 *  (fail-closed: nothing is fabricated), and the count lets consumers
 *  distinguish "no test declarations found" from "test evidence could not be
 *  projected" instead of publishing the first as a lie about the second. */
function executableAddedLines(diffContent: string): Readonly<{
  lines: readonly AddedExecutableLine[];
  unattributableFiles: number;
  /** Attributable entries whose old side is `/dev/null`, in diff order. */
  createdFiles: readonly string[];
}> {
  let entry: DiffEntryScanState = Object.freeze({ kind: "outside" });
  const lines: AddedExecutableLine[] = [];
  const createdFiles: string[] = [];
  // Removed lines are not in the postimage, so they neither break nor make
  // adjacency between added lines.
  let previousWasAdded = false;
  let unattributableFiles = 0;
  const invalidate = (): DiffEntryScanState => {
    unattributableFiles += 1;
    return Object.freeze({ kind: "invalid" });
  };
  for (const diffLine of diffContent.split("\n")) {
    if (diffLine.startsWith("diff --git ")) {
      entry = Object.freeze({ kind: "prelude-old" });
      previousWasAdded = false;
      continue;
    }
    if (entry.kind === "outside" || entry.kind === "invalid") continue;

    if (entry.kind === "prelude-old") {
      if (diffLine.startsWith("--- ")) {
        const old = parseGitPatchPath(diffLine.slice(4), "a/");
        entry = old === null
          ? invalidate()
          : Object.freeze({ kind: "prelude-new", created: old.kind === "null" });
      } else if (diffLine.startsWith("+++ ") || diffLine.startsWith("@@")) {
        entry = invalidate();
      }
      continue;
    }

    if (entry.kind === "prelude-new") {
      if (!diffLine.startsWith("+++ ")) {
        entry = invalidate();
        continue;
      }
      const parsed = parseGitPatchPath(diffLine.slice(4), "b/");
      entry = parsed === null
        ? invalidate()
        : Object.freeze({ kind: "prelude-hunk", path: parsed.kind === "file" ? parsed.path : null, created: entry.created });
      continue;
    }

    if (entry.kind === "prelude-hunk") {
      if (!isHunkHeader(diffLine)) {
        entry = invalidate();
        continue;
      }
      if (entry.created && entry.path !== null) createdFiles.push(entry.path);
      entry = Object.freeze({ kind: "hunk", path: entry.path, lexical: INITIAL_ASSERTION_STATE });
      continue;
    }

    if (isHunkHeader(diffLine)) {
      previousWasAdded = false;
      continue;
    }
    // Lexical state follows the complete postimage: removed lines do not exist
    // there, and each file boundary above starts an independent token stream.
    const isSourceLine = diffLine.startsWith("+") || diffLine.startsWith(" ");
    if (!isSourceLine) continue;
    const parsed = assertionCodeLine(diffLine.slice(1), entry.lexical, entry.path);
    entry = Object.freeze({ ...entry, lexical: parsed.state });
    const added = diffLine.startsWith("+");
    if (added) {
      lines.push(Object.freeze({ path: entry.path, code: parsed.code, followsAdded: previousWasAdded }));
    }
    previousWasAdded = added;
  }
  return Object.freeze({ lines: Object.freeze(lines), unattributableFiles, createdFiles: Object.freeze(createdFiles) });
}

/** Modified files whose Git patch headers could not be parsed (malformed or
 *  undecodable paths), so their added lines reach no count. The count is
 *  bounded evidence ABOUT evidence: it names a projection gap without ever
 *  asserting what the dropped files did or did not contain. */
export function countUnattributableDiffFiles(diffContent: string): number {
  return executableAddedLines(diffContent).unattributableFiles;
}

/** A JUnit, AssertJ or Hamcrest check (`assert…(`), a Mockito or BDD
 *  verification (`verify…(`, `then(`), `fail(`, or a Java `assert` statement. */
const JAVA_ASSERTION = /\b(?:assert\w*|verify\w*|fail|then)\s*\(|\bassert\s+[^\s=(]/;
/** `expect(`/`expectTypeOf(`, chai's `.should`, and `assert(`/`assert.x(`, which covers node:assert and `fc.assert(`. */
const TYPESCRIPT_ASSERTION = /\bexpect(?:TypeOf)?\s*\(|\.should\b|\bassert(?:\.\w+)?\s*\(/;
const PYTHON_ASSERTION = /(assert\w*\(|assert [^=]|self\.assert|pytest\.raises)/;
/** Every assertion macro: `assert!`, `assert_eq!`, `assert_matches!`, proptest's `prop_assert…!`. */
const RUST_ASSERTION = /assert\w*!/;
/** A jqwik annotation whose method may return its check as a boolean. */
const JQWIK_CHECK_ANNOTATION = /@\s*(?:[A-Za-z_$][\w$]*\s*\.\s*)*(?:Property|Example)\b/;
const BOOLEAN_METHOD_DECLARATION = /\b(?:boolean|Boolean)\s+[A-Za-z_$][\w$]*\s*\(/;
const METHOD_DECLARATION = /\b[A-Za-z_$][\w$<>,[\]]*\s+[A-Za-z_$][\w$]*\s*\(/;

/**
 * Count executable assertions in added diff lines (pure), at most one per
 * line. A jqwik `@Property` or `@Example` method declared to return `boolean`
 * is itself a check: jqwik fails the try that returns false. Its declaration
 * counts once, on the annotation's line or the first declaration after it.
 */
export function countAssertions(diffContent: string): number {
  let count = 0;
  let jqwikAnnotatedIn: string | null = null;

  for (const { path, code } of executableAddedLines(diffContent).lines) {
    if (!isAttributedPath(path)) continue;
    const language = languageOfTestSource(path);
    if (language === "java") {
      const jqwik: boolean = JQWIK_CHECK_ANNOTATION.test(code) || jqwikAnnotatedIn === path;
      const booleanCheck: boolean = jqwik && BOOLEAN_METHOD_DECLARATION.test(code);
      jqwikAnnotatedIn = jqwik && !booleanCheck && !METHOD_DECLARATION.test(code) ? path : null;
      if (booleanCheck || JAVA_ASSERTION.test(code)) count++;
      continue;
    }
    jqwikAnnotatedIn = null;
    if (language === "ts" && TYPESCRIPT_ASSERTION.test(code)) count++;
    if (language === "python" && PYTHON_ASSERTION.test(code)) count++;
    if (language === "rust" && RUST_ASSERTION.test(code)) count++;
  }

  return count;
}
