/**
 * Git utilities — thin wrappers for Git I/O. Every Git command here runs
 * through the shared `git-execution-policy` run seam; this module never
 * spawns Git itself. What a diff's added lines declare and assert is the
 * functional core's (`core/new-test-source-text.ts`).
 */

import { accessSync, constants, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { isExactGitSha } from "../core/git-sha";
import { compareStrings } from "../core/ordering";
import type { JvmAnnotationSourcesRead, UnreadJvmAnnotationSource } from "../core/new-test-observation";
import type { JvmAnnotationSource } from "../core/new-test-source-text";
import { isAbsence } from "./file-absence";
import { observeGitProbe } from "./git-probe";
import {
  nulSeparatedGitPaths,
  splitNulPaths,
  worktreeVisibleLeafPaths,
  type WorktreeLeafSelection,
} from "./git-leaves";
import { runGit, type GitOutput, type GitOutputValue, type GitRun } from "./git-execution-policy";
import { resolveBaseDirectory, resolveDeclaredWorkingDirectory, resolveNamedBaseDirectory, type ResolvedBaseDirectory } from "./no-follow-fs";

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
 *
 * The root is a `ResolvedBaseDirectory` (ADR-0116), so the readers it reaches
 * that refuse a non-canonical root (`inspectRepositoryPath`) receive one by
 * type. `CLAUDE_PROJECT_DIR` is a harness-declared working directory, and the
 * harness may name the project through a symlink: it is resolved once to its
 * real path. Git answers its root physically, and that answer is parsed
 * through the same resolution to mint the brand. A root that cannot be
 * resolved is named and answers no root, as a failed `git rev-parse` does; it
 * never falls back to its unresolved spelling.
 */
export function resolveRepositoryRoot(context = "repository root"): ResolvedBaseDirectory | undefined {
  const declared = process.env.CLAUDE_PROJECT_DIR;
  const spelled = declared || gitToplevel(context);
  if (spelled === undefined) return undefined;
  const root = resolveDeclaredWorkingDirectory(spelled);
  if (root.ok) return root.value;
  process.stderr.write(
    `loom: ${declared ? "CLAUDE_PROJECT_DIR" : "git rev-parse --show-toplevel"} failed at ${context} (${root.error.reason}) — ` +
      `git helpers refuse their observations until a repository root resolves\n`,
  );
  return undefined;
}

/** Git's own answer for the repository root, or undefined once its failure is named on stderr. */
function gitToplevel(context: string): string | undefined {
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
let rootCache: Readonly<{ key: string; root: ResolvedBaseDirectory | undefined }> | null = null;

function currentRepoRoot(context = "git helper"): ResolvedBaseDirectory | undefined {
  const key = process.env.CLAUDE_PROJECT_DIR ?? process.cwd();
  if (rootCache !== null && rootCache.key === key) return rootCache.root;
  const root = resolveRepositoryRoot(context);
  rootCache = Object.freeze({ key, root });
  return root;
}

export type GitRepositoryContext =
  | Readonly<{ ok: true; root: ResolvedBaseDirectory; headSha: string }>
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
 *  The no-argument call preserves the historical env-then-cwd precedence.
 *  Git's root answer is parsed through the one resolved-base seam (ADR-0116),
 *  so every repository path read below it takes the root as resolved, once. */
export function repositoryContext(cwd?: string): GitRepositoryContext {
  const base = cwd ?? (process.env.CLAUDE_PROJECT_DIR || process.cwd());
  try {
    const answered = probeGitWithEmptyRetry(["rev-parse", "--show-toplevel"], { cwd: base });
    const resolved = resolveNamedBaseDirectory(answered, "Git's repository root");
    if (!resolved.ok) return { ok: false, error: resolved.error.reason };
    const root = resolved.value;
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
export function repositoryRoot(): ResolvedBaseDirectory | undefined {
  return currentRepoRoot("repositoryRoot");
}

/**
 * The base a shell reads repository paths against when it must answer even
 * outside a resolvable repository: the repository root, else the process's own
 * working directory, either way resolved once (ADR-0116). Throws the cause when
 * the working directory itself cannot be resolved (it was removed).
 */
export function repositoryRootOrWorkingDirectory(): ResolvedBaseDirectory {
  return repositoryRoot() ?? resolveBaseDirectory(process.cwd());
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

/**
 * The repository-relative paths whose worktree bytes differ from `revision`,
 * a renamed file under both its names. Untracked files are not among them.
 * It re-hashes content, so it runs where `changedPathListing` says such a
 * listing must. THROWS on failure, like `changedPaths`.
 */
export function changedPathsSince(root: string, revision: string): readonly string[] {
  return gitPathListing(root, {
    hashing: "content-hashing",
    argv: ["diff", ...DIFF_DRIVER_SUPPRESSION, "--name-only", "--no-renames", "-z", "--end-of-options", revision, "--"],
  });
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

/** The largest Java source read for annotation declarations; an annotation type is a few lines. */
export const ANNOTATION_SOURCE_BUDGET_BYTES = 1024 * 1024;

const errorCode = (error: unknown): unknown =>
  typeof error === "object" && error !== null && "code" in error ? error.code : undefined;

/** The file-system answer "this process may not read it": the mode or an ACL refuses it. */
const isPermissionDenied = (error: unknown): boolean => errorCode(error) === "EACCES" || errorCode(error) === "EPERM";

/** One Git-visible Java source as the annotation lookup finds it. */
type JavaSourceLeaf =
  | Readonly<{ kind: "readable"; absolute: string; size: number }>
  | Readonly<{ kind: "unread"; reason: UnreadJvmAnnotationSource["reason"] }>
  | Readonly<{ kind: "absent" }>;

/**
 * Classify one listed Java source by `lstat`, following no link. A path Git
 * lists but the worktree no longer holds (a deleted index entry) is absent:
 * there is nothing to read. A refused `lstat` (a parent directory the process
 * may not enter) is unreadable, as is a regular file it may not open.
 */
function javaSourceLeaf(root: string, path: string): JavaSourceLeaf {
  const absolute = join(root, path);
  let stat;
  try {
    stat = lstatSync(absolute);
  } catch (error) {
    if (isAbsence(error)) return Object.freeze({ kind: "absent" });
    if (isPermissionDenied(error)) return Object.freeze({ kind: "unread", reason: "unreadable" });
    throw error;
  }
  if (!stat.isFile()) return Object.freeze({ kind: "unread", reason: "not-a-regular-file" });
  try {
    accessSync(absolute, constants.R_OK);
  } catch (error) {
    if (isPermissionDenied(error)) return Object.freeze({ kind: "unread", reason: "unreadable" });
    throw error;
  }
  return Object.freeze({ kind: "readable", absolute, size: stat.size });
}

/**
 * Every Git-visible Java source in the worktree (tracked, or untracked and not
 * ignored) that declares an annotation type, with its bytes, for the JVM
 * meta-annotation lookup (ADR-0112): the adapter for the core's
 * `JvmAnnotationSourcesRead` port. `git grep` finds the files under the
 * shared execution policy, outside the shadow directory for the reason
 * `git-leaves.ts` gives (ignore rules), and runs no filter or diff driver;
 * its exit 1 is the one expected "no file declares one". Only regular files
 * are read, so a symlink never takes the read outside the worktree. A file
 * over the budget (generated code, never a hand-written annotation type) is
 * not read either. Each file left unread is returned as unread, with why, so
 * a verdict it may have changed names it: the lookup only widens the
 * built-in set, so leaving one out can keep a test uncounted but never
 * counts a non-test.
 *
 * `git grep` searches only the regular files it can open, and skips a symlink
 * or a file it may not read without a word (loom#287): its exit status and its
 * output are those of a search that found nothing there. So the lookup also
 * lists every Git-visible Java source (`ls-files`, the same visibility rules)
 * and names each one `git grep` could not have searched, whether or not it
 * declares anything, since nothing can tell.
 */
export function jvmAnnotationSourcesAt(root: string): JvmAnnotationSourcesRead {
  let declaring: ReadonlySet<string>;
  try {
    declaring = new Set(nulSeparatedGitPaths(root, [
      "grep", "--untracked", "-I", "-l", "-z", "-E", "-e", "@[[:space:]]*interface", "--", "*.java",
    ]));
  } catch (error) {
    const status = typeof error === "object" && error !== null && "status" in error
      ? (error as { status?: unknown }).status
      : undefined;
    if (status !== 1) return { ok: false, error: `cannot list Java annotation declarations: ${commandFailure(error)}` };
    declaring = new Set();
  }
  try {
    const visible = nulSeparatedGitPaths(root, ["ls-files", "--cached", "--others", "--exclude-standard", "-z", "--", "*.java"]);
    const sources: JvmAnnotationSource[] = [];
    const unread: UnreadJvmAnnotationSource[] = [];
    for (const path of [...new Set([...visible, ...declaring])].sort(compareStrings)) {
      const leaf = javaSourceLeaf(root, path);
      if (leaf.kind === "unread") unread.push(Object.freeze({ path, reason: leaf.reason }));
      else if (leaf.kind === "absent" || !declaring.has(path)) continue;
      else if (leaf.size > ANNOTATION_SOURCE_BUDGET_BYTES) unread.push(Object.freeze({ path, reason: "over-read-budget" }));
      else sources.push(Object.freeze({ path, content: readFileSync(leaf.absolute, "utf-8") }));
    }
    return { ok: true, sources: Object.freeze(sources), unread: Object.freeze(unread) };
  } catch (error) {
    return { ok: false, error: `cannot read Java annotation declarations: ${commandFailure(error)}` };
  }
}

/** `jvmAnnotationSourcesAt` from the cached runtime root. */
export function jvmAnnotationSources(): JvmAnnotationSourcesRead {
  const root = currentRepoRoot("jvmAnnotationSources");
  return root === undefined
    ? { ok: false, error: "cannot list Java annotation declarations outside a Git repository" }
    : jvmAnnotationSourcesAt(root);
}
