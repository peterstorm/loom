/**
 * The repository's files as decompose admission's scans read them: the
 * listing, and one file's text, bounded and fail-closed. Shared by the
 * pinning-test scan (loom#300) and the Removal scan (loom#346, loom#365), so
 * both read the same files the same way.
 *
 * - **Listing.** Git's tracked and untracked non-ignored files; outside Git, a
 *   bounded walk of every non-directory entry outside the skipped directories.
 * - **Reading.** A regular file of at most `MAX_SCANNED_FILE_BYTES`, through
 *   one non-blocking descriptor. A symlink is read through its target when that
 *   target is a regular file inside the repository, and refused otherwise; any
 *   other non-regular path, or a larger text file, is refused. A file with no
 *   text reads as `null`: one deleted since the listing, or a binary file (a
 *   NUL byte in its first `BINARY_PROBE_BYTES`, Git's own test), whatever its
 *   size.
 *
 * Fail closed: a listing or a read that fails is an error the caller refuses
 * on, never a file silently passed over.
 */

import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync, realpathSync, type Stats } from "node:fs";
import { join, relative, isAbsolute } from "node:path";
import { runGit } from "./git-execution-policy";

/** The largest file a scan reads; a larger one is refused, never skipped. */
export const MAX_SCANNED_FILE_BYTES = 4 * 1024 * 1024;
/** How many leading bytes decide that a file is binary: Git's own probe length. */
const BINARY_PROBE_BYTES = 8000;
/** The most files a walk outside Git lists before it refuses. */
const MAX_WALKED_FILES = 100_000;

/**
 * The directories the walk outside Git never enters, besides every
 * dot-directory (`.git`, `.cache`, a virtualenv): installed dependencies and
 * build output, which hold no file the run's Tasks could break. Inside Git
 * the listing is Git's own (ignored files excluded), and this set is unused.
 */
export const WALK_SKIPPED_DIRECTORIES: readonly string[] = Object.freeze(["node_modules", "target", "build", "dist"]);

/** Whether the walk outside Git skips a directory of this name. */
export const isWalkSkippedDirectory = (name: string): boolean =>
  name.startsWith(".") || WALK_SKIPPED_DIRECTORIES.includes(name);

export type RepositoryListing = Readonly<{ ok: true; files: readonly string[] }> | Readonly<{ ok: false; error: string }>;

/**
 * What a scan reads a file as, for its refusals: the file's noun ("test
 * file") and what stays unknown when it cannot be read.
 */
export type ScanSubject = Readonly<{ noun: string; unknown: string }>;

/** One file's text, or `null` when it has none: deleted since the listing, or binary. */
export type RepositoryTextRead = Readonly<{ ok: true; text: string | null }> | Readonly<{ ok: false; error: string }>;

const causeOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

function gitListing(root: string): RepositoryListing | null {
  try {
    const output = runGit(["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { output: "text", cwd: root });
    return { ok: true, files: output.split("\0").filter((path) => path !== "") };
  } catch (error) {
    const stderr = typeof error === "object" && error !== null && "stderr" in error ? String((error as { stderr?: unknown }).stderr ?? "") : "";
    return /not a git repository/i.test(stderr) ? null : { ok: false, error: `cannot list the repository's files: ${causeOf(error)}` };
  }
}

/**
 * Every non-directory entry below `root`, outside the skipped directories, as
 * repository-relative paths. Symlinks and special files are listed too, so
 * one among them is read or refused like any other, never passed over.
 */
function walkedListing(root: string): RepositoryListing {
  const files: string[] = [];
  const pending = [""];
  try {
    for (let directory = pending.pop(); directory !== undefined; directory = pending.pop()) {
      for (const entry of readdirSync(join(root, directory), { withFileTypes: true })) {
        const path = directory === "" ? entry.name : `${directory}/${entry.name}`;
        if (entry.isDirectory()) {
          if (!isWalkSkippedDirectory(entry.name)) pending.push(path);
          continue;
        }
        files.push(path);
        if (files.length > MAX_WALKED_FILES) return { ok: false, error: `more than ${MAX_WALKED_FILES} files below ${root}; run inside a Git repository` };
      }
    }
  } catch (error) {
    return { ok: false, error: `cannot walk ${root}: ${causeOf(error)}` };
  }
  return { ok: true, files };
}

/** The repository's files: Git's own listing inside Git, the bounded walk outside it. */
export const listRepositoryFiles = (root: string): RepositoryListing => gitListing(root) ?? walkedListing(root);

type ScanRefusal = Readonly<{ ok: false; error: string }>;

const unscannable = (subject: ScanSubject, path: string, why: string): ScanRefusal =>
  ({ ok: false, error: `${subject.noun} ${path} ${why}; it cannot be scanned, so ${subject.unknown}` });

function fileKind(stat: Stats): string {
  if (stat.isDirectory()) return "a directory";
  if (stat.isFIFO()) return "a FIFO";
  if (stat.isSocket()) return "a socket";
  if (stat.isCharacterDevice() || stat.isBlockDevice()) return "a device";
  return "not a file";
}

/**
 * At most `MAX_SCANNED_FILE_BYTES` of a regular file, read through one
 * descriptor: `null` for a binary file, whatever its size; a larger text file
 * is refused.
 */
function readBounded(subject: ScanSubject, path: string, absolute: string): RepositoryTextRead {
  // Non-blocking, so a FIFO behind a symlink is refused by fstat instead of waiting for a writer.
  const fd = openSync(absolute, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) return unscannable(subject, path, `is not a regular file (${fileKind(stat)})`);
    const buffer = Buffer.alloc(MAX_SCANNED_FILE_BYTES + 1);
    let length = 0;
    for (let read = -1; read !== 0 && length < buffer.length; length += read) {
      read = readSync(fd, buffer, length, buffer.length - length, null);
    }
    if (buffer.subarray(0, Math.min(length, BINARY_PROBE_BYTES)).includes(0)) return { ok: true, text: null };
    if (length > MAX_SCANNED_FILE_BYTES) {
      return { ok: false, error: `${subject.noun} ${path} is larger than ${MAX_SCANNED_FILE_BYTES} bytes and cannot be scanned` };
    }
    return { ok: true, text: buffer.subarray(0, length).toString("utf8") };
  } finally {
    closeSync(fd);
  }
}

/** The regular file a symlink resolves to inside the repository, or why it cannot be scanned. */
function symlinkTarget(subject: ScanSubject, root: string, path: string, absolute: string): Readonly<{ ok: true; target: string }> | ScanRefusal {
  let target: string;
  try {
    target = realpathSync(absolute);
  } catch (error) {
    return unscannable(subject, path, `is a symlink whose target cannot be resolved (${causeOf(error)})`);
  }
  const inside = relative(realpathSync(root), target);
  return inside === "" || inside.startsWith("..") || isAbsolute(inside)
    ? unscannable(subject, path, `is a symlink to ${target}, outside the repository`)
    : { ok: true, target };
}

/** One listed file's text, bounded; `null` when it has none (deleted since the listing, or binary). */
export function readRepositoryText(subject: ScanSubject, root: string, path: string): RepositoryTextRead {
  const absolute = join(root, path);
  try {
    const stat = lstatSync(absolute);
    if (stat.isSymbolicLink()) {
      const resolved = symlinkTarget(subject, root, path, absolute);
      return resolved.ok ? readBounded(subject, path, resolved.target) : resolved;
    }
    if (!stat.isFile()) return unscannable(subject, path, `is not a regular file (${fileKind(stat)})`);
    return readBounded(subject, path, absolute);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? { ok: true, text: null }
      : { ok: false, error: `cannot read ${subject.noun} ${path}: ${causeOf(error)}` };
  }
}
