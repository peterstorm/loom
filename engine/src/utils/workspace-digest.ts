import { createHash } from "node:crypto";
import {
  lstatSync,
  readFileSync,
  readlinkSync,
  type BigIntStats,
} from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { match, P } from "ts-pattern";
import { COMPLETION_REPORT_ROOT, engineOwnedPathClass } from "../core/engine-owned-paths";
import { isCanonicalStatePath } from "../core/engine-runtime-paths";
import { compareStrings } from "../core/ordering";
import { parseArtifactDigest, type ArtifactDigest } from "../core/orchestration-contract";
import type { RunRoot } from "../core/report-run-root";
import { parseReviewPath, type ReviewPath } from "../core/review-packet";
import { spawnGit } from "./git-execution-policy";
import { describeGitOutcome, gitExitedWith } from "./git-spawn-outcome";
import { confirmedEmptyPassthrough, observeGitProbe } from "./git-probe";
import { resolveNamedBaseDirectory, type ResolvedBaseDirectory } from "./no-follow-fs";
import { inspectRepositoryPath } from "./repository-path";

declare const CANONICAL_REPOSITORY_ROOT: unique symbol;
/** A canonical root is an absolute, resolved path, so it is also a `RunRoot` a
 *  report is read against, and a `ResolvedBaseDirectory` every repository-path
 *  read below it takes (ADR-0116). It is minted only here, from a resolved
 *  base whose real path is the spelling given. */
export type CanonicalRepositoryRoot = RunRoot & ResolvedBaseDirectory & {
  readonly [CANONICAL_REPOSITORY_ROOT]: true;
};

export type WorkspaceEntryType = "regular-file" | "symbolic-link" | "directory" | "missing";

/** Pure digest input. Bytes are exact file bytes or exact symlink-target bytes. */
export type ObservedWorkspaceEntry = Readonly<{
  path: ReviewPath;
  mode: bigint;
  type: WorkspaceEntryType;
  bytes: Uint8Array;
}>;

export type WorkspaceDigestFailure =
  | Readonly<{ kind: "invalid-repository-root"; message: string }>
  | Readonly<{ kind: "git-command-failed"; operation: "resolve-root" | "list-paths"; message: string }>
  | Readonly<{ kind: "invalid-git-output"; operation: "resolve-root" | "list-paths"; message: string }>
  | Readonly<{ kind: "invalid-exclusion-path"; message: string }>
  | Readonly<{ kind: "workspace-read-failed"; path: string; message: string }>
  | Readonly<{ kind: "workspace-list-drift"; before: readonly string[]; after: readonly string[] }>
  | Readonly<{ kind: "workspace-file-drift"; path: string }>;

export type WorkspaceDigestResult<T> =
  | Readonly<{ ok: true; value: T }>
  | Readonly<{ ok: false; error: WorkspaceDigestFailure }>;

export type WorkspaceDigestObservation = Readonly<{
  repositoryRoot: CanonicalRepositoryRoot;
  digest: ArtifactDigest;
  pathCount: number;
  /** The exact canonical roster hashed into digest, after fixed/exact exclusions. */
  observedPaths: readonly ReviewPath[];
}>;

export type WorkspaceDigestOptions = Readonly<{
  /** Report artifacts are command outputs, not implementation authority. */
  completionReportPaths?: readonly string[];
}>;

const MAX_GIT_OUTPUT_BYTES = 64 * 1024 * 1024;

const success = <T>(value: T): WorkspaceDigestResult<T> => Object.freeze({ ok: true, value });
const failure = <T>(error: WorkspaceDigestFailure): WorkspaceDigestResult<T> =>
  Object.freeze({ ok: false, error: Object.freeze(error) });

function causeMessage(cause: unknown): string {
  return (cause instanceof Error ? cause.message : String(cause)).slice(0, 4_096);
}

/** Parse, don't validate: only an absolute, real, symlink-free directory is
 *  minted, through the one `ResolvedBaseDirectory` seam, and only when its real
 *  path is the spelling given (a canonical root is never re-spelled here). */
export function parseCanonicalRepositoryRoot(raw: unknown): WorkspaceDigestResult<CanonicalRepositoryRoot> {
  if (typeof raw !== "string" || !isAbsolute(raw) || resolve(raw) !== raw) {
    return failure({ kind: "invalid-repository-root", message: "repository root must be a canonical absolute path" });
  }
  const base = resolveNamedBaseDirectory(raw, "repository root");
  if (!base.ok) return failure({ kind: "invalid-repository-root", message: base.error.reason.slice(0, 4_096) });
  if (base.value !== raw) {
    return failure({
      kind: "invalid-repository-root",
      message: "repository root must be a canonical real directory without a symlink leaf",
    });
  }
  return success(base.value as CanonicalRepositoryRoot);
}

type GitOutput = WorkspaceDigestResult<Buffer>;

/** Runs under the shared `git-execution-policy`, as the leaf enumerator does,
 *  so the digest roster and every other observer share one ignore rule set. */
function runGitOnce(cwd: string, operation: "resolve-root" | "list-paths", args: readonly string[]): GitOutput {
  const outcome = spawnGit(["-C", cwd, "--literal-pathspecs", ...args], { maxBuffer: MAX_GIT_OUTPUT_BYTES });
  return gitExitedWith(outcome, [0])
    ? success(outcome.stdout)
    : failure({ kind: "git-command-failed", operation, message: `git ${describeGitOutcome(outcome)}`.slice(0, 4_096) });
}

function runGit(cwd: string, operation: "resolve-root" | "list-paths", args: readonly string[]): GitOutput {
  const observed = observeGitProbe(
    () => runGitOnce(cwd, operation, args),
    (value) => value.length === 0,
  );
  return confirmedEmptyPassthrough(observed);
}

/** Resolve Git authority first, then mint its canonical real worktree root. */
export function resolveCanonicalGitRepositoryRoot(
  startPath: string,
): WorkspaceDigestResult<CanonicalRepositoryRoot> {
  const resolved = runGit(startPath, "resolve-root", ["rev-parse", "--show-toplevel"]);
  if (!resolved.ok) return resolved;
  let rawRoot: string;
  try {
    rawRoot = new TextDecoder("utf-8", { fatal: true }).decode(resolved.value).trimEnd();
  } catch (cause) {
    return failure({ kind: "invalid-git-output", operation: "resolve-root", message: causeMessage(cause) });
  }
  if (rawRoot.length === 0 || rawRoot.includes("\0") || rawRoot.includes("\n") || rawRoot.includes("\r")) {
    return failure({ kind: "invalid-git-output", operation: "resolve-root", message: "Git returned no single repository root" });
  }
  const base = resolveNamedBaseDirectory(rawRoot, "Git's repository root");
  return base.ok
    ? parseCanonicalRepositoryRoot(base.value)
    : failure({ kind: "invalid-repository-root", message: base.error.reason.slice(0, 4_096) });
}

function exclusionSet(raw: readonly string[]): WorkspaceDigestResult<ReadonlySet<string>> {
  const paths = new Set<string>();
  const errors: string[] = [];
  raw.forEach((path, index) => {
    const parsed = parseReviewPath(path, `completionReportPaths[${index}]`);
    if (!parsed.ok) {
      errors.push(...parsed.errors);
    } else if (!parsed.value.startsWith(`${COMPLETION_REPORT_ROOT}/`)) {
      errors.push(`completionReportPaths[${index}] must be beneath protected ${COMPLETION_REPORT_ROOT}/`);
    } else {
      paths.add(parsed.value);
    }
  });
  return errors.length === 0
    ? success(paths)
    : failure({ kind: "invalid-exclusion-path", message: errors.join("; ") });
}

function excluded(path: string, completionReports: ReadonlySet<string>): boolean {
  const owned = engineOwnedPathClass(path);
  return owned === "git-metadata" || owned === "run-directory" ||
    // The State File and the lock and staging leaves its write boundary keeps
    // beside it: an observation made under that lock must equal one outside it.
    isCanonicalStatePath(path) ||
    completionReports.has(path);
}

/** Which listed paths an observation leaves out. It is asked before a path is parsed or read: Git lists a nested worktree as one directory, which is no path of a file. */
type LeaveOut = (path: string) => boolean;

function parseListedPaths(
  bytes: Buffer,
  leaveOut: LeaveOut,
): WorkspaceDigestResult<readonly ReviewPath[]> {
  const byPath = new Set<ReviewPath>();
  const errors: string[] = [];
  const chunks = bytes.length === 0 ? [] : bytes.subarray(0, bytes.at(-1) === 0 ? -1 : undefined).toString("binary").split("\0");
  for (const [index, binary] of chunks.entries()) {
    const raw = Buffer.from(binary, "binary");
    let decoded: string;
    try {
      decoded = new TextDecoder("utf-8", { fatal: true }).decode(raw);
    } catch (cause) {
      errors.push(`git path ${index} is not UTF-8: ${causeMessage(cause)}`);
      continue;
    }
    if (leaveOut(decoded.replace(/\/$/u, ""))) continue;
    const parsed = parseReviewPath(decoded, `git path ${index}`);
    if (parsed.ok) byPath.add(parsed.value);
    else errors.push(...parsed.errors);
  }
  return errors.length === 0
    ? success(Object.freeze([...byPath].sort(compareStrings)))
    : failure({ kind: "invalid-git-output", operation: "list-paths", message: errors.join("; ") });
}

function listWorkspacePaths(
  root: CanonicalRepositoryRoot,
  leaveOut: LeaveOut,
): WorkspaceDigestResult<readonly ReviewPath[]> {
  const listed = runGit(root, "list-paths", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]);
  return listed.ok ? parseListedPaths(listed.value, leaveOut) : listed;
}

function statIdentity(stat: BigIntStats): string {
  return [stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
}

function lstatOrMissing(path: string): BigIntStats | null {
  try {
    return lstatSync(path, { bigint: true });
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw cause;
  }
}

function immutableEntry(
  path: ReviewPath,
  mode: bigint,
  type: WorkspaceEntryType,
  bytes: Uint8Array,
): ObservedWorkspaceEntry {
  return Object.freeze({ path, mode, type, bytes: Uint8Array.from(bytes) });
}

type StableObservedEntry = Readonly<{
  entry: ObservedWorkspaceEntry;
  statIdentity: string | null;
}>;

function observeEntry(
  root: CanonicalRepositoryRoot,
  path: ReviewPath,
): WorkspaceDigestResult<StableObservedEntry> {
  const absolute = join(root, ...path.split("/"));
  try {
    inspectRepositoryPath(root, path, `workspace path ${path}`, { allowLeafSymlink: true });
    const before = lstatOrMissing(absolute);
    if (before === null) {
      if (lstatOrMissing(absolute) !== null) return failure({ kind: "workspace-file-drift", path });
      return success(Object.freeze({
        entry: immutableEntry(path, 0n, "missing", new Uint8Array()),
        statIdentity: null,
      }));
    }

    let type: WorkspaceEntryType;
    let bytes: Uint8Array;
    if (before.isFile()) {
      type = "regular-file";
      bytes = readFileSync(absolute);
    } else if (before.isSymbolicLink()) {
      type = "symbolic-link";
      bytes = readlinkSync(absolute, { encoding: "buffer" });
    } else if (before.isDirectory()) {
      type = "directory";
      bytes = new Uint8Array();
    } else {
      return failure({
        kind: "workspace-read-failed",
        path,
        message: "Git-visible workspace entry has an unsupported filesystem type",
      });
    }

    const identity = statIdentity(before);
    const after = lstatOrMissing(absolute);
    if (after === null || identity !== statIdentity(after)) {
      return failure({ kind: "workspace-file-drift", path });
    }
    return success(Object.freeze({ entry: immutableEntry(path, before.mode, type, bytes), statIdentity: identity }));
  } catch (cause) {
    return failure({ kind: "workspace-read-failed", path, message: causeMessage(cause) });
  }
}

function verifyEntryStillStable(
  root: CanonicalRepositoryRoot,
  observed: StableObservedEntry,
): WorkspaceDigestResult<null> {
  const path = observed.entry.path;
  try {
    inspectRepositoryPath(root, path, `workspace path ${path}`, { allowLeafSymlink: true });
    const current = lstatOrMissing(join(root, ...path.split("/")));
    const currentIdentity = current === null ? null : statIdentity(current);
    return currentIdentity === observed.statIdentity
      ? success(null)
      : failure({ kind: "workspace-file-drift", path });
  } catch (cause) {
    return failure({ kind: "workspace-read-failed", path, message: causeMessage(cause) });
  }
}

function lengthPrefix(length: number): Buffer {
  const prefix = Buffer.allocUnsafe(8);
  prefix.writeBigUInt64BE(BigInt(length));
  return prefix;
}

function hashField(hash: ReturnType<typeof createHash>, bytes: Uint8Array): void {
  hash.update(lengthPrefix(bytes.byteLength));
  hash.update(bytes);
}

/** Pure canonical digest over already-observed, caller-supplied entries. */
export function digestObservedWorkspaceEntries(entries: readonly ObservedWorkspaceEntry[]): ArtifactDigest {
  const canonical = [...entries].sort((left, right) => compareStrings(left.path, right.path));
  const hash = createHash("sha256");
  hash.update("loom-workspace-digest-v1\0", "utf-8");
  hash.update(lengthPrefix(canonical.length));
  for (const entry of canonical) {
    hashField(hash, Buffer.from(entry.path, "utf-8"));
    hashField(hash, Buffer.from(entry.type, "utf-8"));
    hashField(hash, Buffer.from(entry.mode.toString(10), "ascii"));
    hashField(hash, entry.bytes);
  }
  const parsed = parseArtifactDigest(hash.digest("hex"));
  if (!parsed.ok) throw new Error(parsed.error.message);
  return parsed.value;
}

/**
 * Observe one fail-closed epoch of the workspace: list, read every entry with
 * lstat drift checks, then re-list. Git/read failures are typed and can never
 * pass for an empty workspace.
 */
function observeWorkspaceEntries(
  startPath: string,
  leaveOutOf: (root: string) => LeaveOut,
): WorkspaceDigestResult<Readonly<{ root: CanonicalRepositoryRoot; entries: readonly ObservedWorkspaceEntry[] }>> {
  const root = resolveCanonicalGitRepositoryRoot(startPath);
  if (!root.ok) return root;
  const leaveOut = leaveOutOf(root.value);
  const before = listWorkspacePaths(root.value, leaveOut);
  if (!before.ok) return before;

  const entries: StableObservedEntry[] = [];
  for (const path of before.value) {
    const observed = observeEntry(root.value, path);
    if (!observed.ok) return observed;
    entries.push(observed.value);
  }

  const after = listWorkspacePaths(root.value, leaveOut);
  if (!after.ok) return after;
  if (before.value.length !== after.value.length || before.value.some((path, index) => path !== after.value[index])) {
    return failure({
      kind: "workspace-list-drift",
      before: before.value,
      after: after.value,
    });
  }
  for (const entry of entries) {
    const stable = verifyEntryStillStable(root.value, entry);
    if (!stable.ok) return stable;
  }
  return success(Object.freeze({ root: root.value, entries: Object.freeze(entries.map(({ entry }) => entry)) }));
}

/** The workspace's entries, without the engine's own files and the declared reports. */
function observeAuthorityEntries(startPath: string, options: WorkspaceDigestOptions): ReturnType<typeof observeWorkspaceEntries> {
  const exclusions = exclusionSet(options.completionReportPaths ?? []);
  return exclusions.ok ? observeWorkspaceEntries(startPath, () => (path) => excluded(path, exclusions.value)) : exclusions;
}

/** The digest of the whole workspace, and the paths it covers. */
export function observeWorkspaceDigest(
  startPath: string,
  options: WorkspaceDigestOptions = {},
): WorkspaceDigestResult<WorkspaceDigestObservation> {
  const observed = observeAuthorityEntries(startPath, options);
  if (!observed.ok) return observed;
  const { root, entries } = observed.value;
  return success(Object.freeze({
    repositoryRoot: root,
    digest: digestObservedWorkspaceEntries(entries),
    pathCount: entries.length,
    observedPaths: Object.freeze(entries.map(({ path }) => path)),
  }));
}

/** One observation of the workspace that can still be asked what it holds without some paths. */
export type WorkspaceContents = Readonly<{
  /** The digest of the whole workspace, as `observeWorkspaceDigest` gives it. */
  digest: ArtifactDigest;
  /** The digest of the same bytes without the paths `leaveOut` names. */
  digestWithout: (leaveOut: LeaveOut) => ArtifactDigest;
}>;

/** Observe the workspace once, for a caller that needs more than one digest of the same bytes. */
export function observeWorkspaceContents(startPath: string, options: WorkspaceDigestOptions = {}): WorkspaceDigestResult<WorkspaceContents> {
  const observed = observeAuthorityEntries(startPath, options);
  if (!observed.ok) return observed;
  const { entries } = observed.value;
  return success(Object.freeze({
    digest: digestObservedWorkspaceEntries(entries),
    digestWithout: (leaveOut: LeaveOut) => digestObservedWorkspaceEntries(entries.filter(({ path }) => !leaveOut(path))),
  }));
}

/** The files on disk one by one, each with a digest of its type, mode and bytes, so two observations tell which files differ. */
export function observeWorkspaceFiles(
  startPath: string,
  leaveOutOf: (root: string) => LeaveOut,
): WorkspaceDigestResult<Readonly<{ root: CanonicalRepositoryRoot; files: readonly Readonly<{ path: ReviewPath; digest: ArtifactDigest }>[] }>> {
  const observed = observeWorkspaceEntries(startPath, leaveOutOf);
  if (!observed.ok) return observed;
  const { root, entries } = observed.value;
  return success(Object.freeze({
    root,
    // Git still lists a tracked file that was deleted; here that is no file.
    files: Object.freeze(entries.filter(({ type }) => type !== "missing")
      .map((entry) => Object.freeze({ path: entry.path, digest: digestObservedWorkspaceEntries([entry]) }))),
  }));
}

const MAX_NAMED_DRIFT = 20;
/** The paths only `listed` holds, the first few by name. */
function onlyIn(listed: readonly string[], other: readonly string[]): string {
  const known = new Set(other);
  const only = listed.filter((path) => !known.has(path));
  const more = only.length - MAX_NAMED_DRIFT;
  return `[${only.slice(0, MAX_NAMED_DRIFT).join(", ")}${more > 0 ? ` and ${more} more` : ""}]`;
}

/** A failed observation, in the words an operator reads. */
export const workspaceFailureMessage = (error: WorkspaceDigestFailure): string =>
  match(error)
    .with({ kind: "workspace-list-drift" }, ({ before, after }) => `workspace path roster drifted while it was observed: gone ${onlyIn(before, after)}, new ${onlyIn(after, before)}`)
    .with({ kind: "workspace-file-drift" }, ({ path }) => `workspace path ${path} drifted while it was observed`)
    .with({ kind: "workspace-read-failed" }, ({ path, message }) => `workspace path ${path} could not be read: ${message}`)
    .with({ kind: "git-command-failed" }, ({ operation, message }) => `Git ${operation} failed: ${message}`)
    .with({ kind: "invalid-git-output" }, ({ operation, message }) => `Git ${operation} returned invalid output: ${message}`)
    .with({ kind: P.union("invalid-repository-root", "invalid-exclusion-path") }, ({ message }) => message)
    .exhaustive();
