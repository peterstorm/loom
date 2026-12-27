/**
 * The one observation of the repository's files that rules over references
 * judge (loom#349): decompose admission's pinning, Removal and Reshape rules
 * together (loom#300, loom#346, loom#375), and the Removal read of a plan edit
 * or a Task's start (`removal-scan.ts`). `observeRepository` lists once and
 * reads each file at most once, so no two rules of one judgement see different
 * trees, and one policy decides what a file that cannot be read means.
 *
 * - **Listing.** Git's tracked and untracked non-ignored files; outside Git, a
 *   bounded walk of every non-directory entry outside the skipped directories.
 * - **Reading.** A regular file of at most `MAX_SCANNED_FILE_BYTES`, through
 *   one non-blocking descriptor. A symlink is read through its target when that
 *   target is a regular file inside the repository, and refused otherwise; any
 *   other non-regular path, or a larger text file, is refused. Two kinds
 *   of file have no text, and neither is a refusal: one gone since the listing, and a binary
 *   file (a NUL byte in its first `BINARY_PROBE_BYTES`, Git's own test),
 *   whatever its size.
 *
 * Fail closed: a listing or a read that fails is an error the caller refuses
 * on, never a file silently passed over.
 */

import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readdirSync, readSync, realpathSync, type Stats } from "node:fs";
import { join, relative, isAbsolute } from "node:path";
import { NOTHING_SEEN, type RepositoryNeed, type RepositoryQuestion, type RepositoryView } from "../core/repository-view";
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

type ScanRefusal = Readonly<{ ok: false; error: string }>;

export type RepositoryListing = Readonly<{ ok: true; files: readonly string[] }> | ScanRefusal;

/** What one read of a listed file found: its text, or a file with none (binary, or gone since the listing). */
export type RepositoryFile =
  | Readonly<{ kind: "text"; text: string }>
  | Readonly<{ kind: "binary" }>
  | Readonly<{ kind: "gone" }>;

export type RepositoryFileRead = Readonly<{ ok: true; file: RepositoryFile }> | ScanRefusal;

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

const unscannable = (path: string, why: string): ScanRefusal =>
  ({ ok: false, error: `file ${path} ${why}; it cannot be scanned, so what it references is unknown` });

function fileKind(stat: Stats): string {
  if (stat.isDirectory()) return "a directory";
  if (stat.isFIFO()) return "a FIFO";
  if (stat.isSocket()) return "a socket";
  if (stat.isCharacterDevice() || stat.isBlockDevice()) return "a device";
  return "not a file";
}

/**
 * At most `MAX_SCANNED_FILE_BYTES` of a regular file, read through one
 * descriptor. A binary file has no text, whatever its size; a larger text file
 * is refused.
 */
function readBounded(path: string, absolute: string): RepositoryFileRead {
  // Non-blocking, so a FIFO behind a symlink is refused by fstat instead of waiting for a writer.
  const fd = openSync(absolute, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) return unscannable(path, `is not a regular file (${fileKind(stat)})`);
    const buffer = Buffer.alloc(MAX_SCANNED_FILE_BYTES + 1);
    let length = 0;
    for (let read = -1; read !== 0 && length < buffer.length; length += read) {
      read = readSync(fd, buffer, length, buffer.length - length, null);
    }
    if (buffer.subarray(0, Math.min(length, BINARY_PROBE_BYTES)).includes(0)) return { ok: true, file: { kind: "binary" } };
    if (length > MAX_SCANNED_FILE_BYTES) {
      return { ok: false, error: `file ${path} is larger than ${MAX_SCANNED_FILE_BYTES} bytes and cannot be scanned` };
    }
    return { ok: true, file: { kind: "text", text: buffer.subarray(0, length).toString("utf8") } };
  } finally {
    closeSync(fd);
  }
}

/** The regular file a symlink resolves to inside the repository, or why it cannot be scanned. */
function symlinkTarget(root: string, path: string, absolute: string): Readonly<{ ok: true; target: string }> | ScanRefusal {
  let target: string;
  try {
    target = realpathSync(absolute);
  } catch (error) {
    return unscannable(path, `is a symlink whose target cannot be resolved (${causeOf(error)})`);
  }
  const inside = relative(realpathSync(root), target);
  return inside === "" || inside.startsWith("..") || isAbsolute(inside)
    ? unscannable(path, `is a symlink to ${target}, outside the repository`)
    : { ok: true, target };
}

/** One listed file, bounded: its text, or why it has none. */
function readFile(root: string, path: string): RepositoryFileRead {
  const absolute = join(root, path);
  try {
    const stat = lstatSync(absolute);
    if (stat.isSymbolicLink()) {
      const resolved = symlinkTarget(root, path, absolute);
      return resolved.ok ? readBounded(path, resolved.target) : resolved;
    }
    if (!stat.isFile()) return unscannable(path, `is not a regular file (${fileKind(stat)})`);
    return readBounded(path, absolute);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? { ok: true, file: { kind: "gone" } }
      : { ok: false, error: `cannot read file ${path}: ${causeOf(error)}` };
  }
}

/** Port: the three questions an observation asks the disk, each of one repository root. */
export type RepositoryDisk = Readonly<{
  list: (root: string) => RepositoryListing;
  read: (root: string, path: string) => RepositoryFileRead;
  exists: (root: string, path: string) => boolean;
}>;

/** The production disk. */
export const repositoryDisk: RepositoryDisk = Object.freeze({
  list: listRepositoryFiles,
  read: readFile,
  exists: (root: string, path: string) => existsSync(join(root, path)),
});

/** The answer to a question, or why the repository could not be observed for it. */
export type RepositoryAnswer<T> = Readonly<{ ok: true; value: T }> | ScanRefusal;

/** Answer `question` from one observation of the repository at `root`, made for exactly what it needs. */
export function observeRepository<T>(root: string, question: RepositoryQuestion<T>, disk: RepositoryDisk = repositoryDisk): RepositoryAnswer<T> {
  const seen = observe(root, question.need, disk);
  return seen.ok ? { ok: true, value: question.answer(seen.value) } : seen;
}

/**
 * What `need` names of the repository at `root`: one listing, then each file
 * at most once. A file that was read is present or gone as that read found it
 * and is not looked at again, so one view never says both.
 */
function observe(root: string, need: RepositoryNeed, disk: RepositoryDisk): RepositoryAnswer<RepositoryView> {
  if (need.kind === "nothing") return { ok: true, value: NOTHING_SEEN };
  const listing = disk.list(root);
  if (!listing.ok) return listing;
  // Git lists a file in conflict once for each side.
  const files = [...new Set(listing.files)];
  const texts = new Map<string, string>();
  const found = new Map<string, boolean>();
  for (const path of files.filter(need.reads)) {
    const read = disk.read(root, path);
    if (!read.ok) return read;
    found.set(path, read.file.kind !== "gone");
    if (read.file.kind === "text") texts.set(path, read.file.text);
  }
  const present = new Set(need.presence.filter((path) => found.get(path) ?? disk.exists(root, path)));
  return { ok: true, value: Object.freeze({ files, texts, present }) };
}
