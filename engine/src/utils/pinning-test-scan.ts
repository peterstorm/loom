/**
 * The repository scan behind the pinning-test rule (loom#300): which of the
 * repository's test files reference each declared file.
 *
 * Shell: it lists the repository's files (Git's tracked and untracked
 * non-ignored files, or a bounded directory walk outside Git), keeps the test
 * files by the frozen suffixes, reads each once, and asks the pure
 * `testReferencesPath` about every declared path. The decision over the
 * result is `pinningTestProblems`, in the core.
 *
 * Fail closed: a listing or a test it cannot read is an error the caller
 * refuses on, never a test that silently pins nothing. A symlinked test is
 * read through its target when that target is a regular file inside the
 * repository, and refused otherwise; any other non-regular test path is
 * refused.
 */

import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readdirSync, readSync, realpathSync, type Stats } from "node:fs";
import { join, relative, isAbsolute } from "node:path";
import type { PinningObservation } from "../core/pinning-tests";
import { isTestFileBySuffixes } from "../core/test-file-classification";
import { testReferencesPath, type ScannedTest } from "../core/test-reference";
import { runGit } from "./git-execution-policy";

export type PinningScan =
  | Readonly<{ ok: true; value: PinningObservation }>
  | Readonly<{ ok: false; error: string }>;

/** The largest test file the scan reads; a larger one is refused, never skipped. */
const MAX_TEST_BYTES = 4 * 1024 * 1024;
/** The most files a walk outside Git lists before it refuses. */
const MAX_WALKED_FILES = 100_000;

/**
 * The directories the walk outside Git never enters, besides every
 * dot-directory (`.git`, `.cache`, a virtualenv): installed dependencies and
 * build output, which hold no test the run's Tasks could break. Inside Git
 * the listing is Git's own (ignored files excluded), and this set is unused.
 */
export const WALK_SKIPPED_DIRECTORIES: readonly string[] = Object.freeze(["node_modules", "target", "build", "dist"]);

/** Whether the walk outside Git skips a directory of this name. */
export const isWalkSkippedDirectory = (name: string): boolean =>
  name.startsWith(".") || WALK_SKIPPED_DIRECTORIES.includes(name);

type Listing = Readonly<{ ok: true; files: readonly string[] }> | Readonly<{ ok: false; error: string }>;

type TestRead = Readonly<{ ok: true; test: ScannedTest }> | Readonly<{ ok: false; error: string }>;

const causeOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

function gitListing(root: string): Listing | null {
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
 * a test among them is read or refused like any other, never passed over.
 */
function walkedListing(root: string): Listing {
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

const unscannable = (path: string, why: string): TestRead =>
  ({ ok: false, error: `test file ${path} ${why}; it cannot be scanned, so whether it pins a declared file is unknown` });

function fileKind(stat: Stats): string {
  if (stat.isDirectory()) return "a directory";
  if (stat.isFIFO()) return "a FIFO";
  if (stat.isSocket()) return "a socket";
  if (stat.isCharacterDevice() || stat.isBlockDevice()) return "a device";
  return "not a file";
}

/** At most `MAX_TEST_BYTES` of a regular file, read through one descriptor; a larger file is refused. */
function readBounded(path: string, absolute: string): TestRead {
  // Non-blocking, so a FIFO behind a symlink is refused by fstat instead of waiting for a writer.
  const fd = openSync(absolute, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) return unscannable(path, `is not a regular file (${fileKind(stat)})`);
    const buffer = Buffer.alloc(MAX_TEST_BYTES + 1);
    let length = 0;
    for (let read = -1; read !== 0 && length < buffer.length; length += read) {
      read = readSync(fd, buffer, length, buffer.length - length, null);
    }
    if (length > MAX_TEST_BYTES) return { ok: false, error: `test file ${path} is larger than ${MAX_TEST_BYTES} bytes and cannot be scanned` };
    return { ok: true, test: { path, text: buffer.subarray(0, length).toString("utf8") } };
  } finally {
    closeSync(fd);
  }
}

/** The regular file a symlinked test resolves to inside the repository, or why it cannot be scanned. */
function symlinkTarget(root: string, path: string, absolute: string): Readonly<{ ok: true; target: string }> | TestRead {
  let target: string;
  try {
    target = realpathSync(absolute);
  } catch (error) {
    return { ok: false, error: `test file ${path} is a symlink whose target cannot be resolved (${causeOf(error)}); it cannot be scanned, so whether it pins a declared file is unknown` };
  }
  const inside = relative(realpathSync(root), target);
  return inside === "" || inside.startsWith("..") || isAbsolute(inside)
    ? unscannable(path, `is a symlink to ${target}, outside the repository`)
    : { ok: true, target };
}

function readTest(root: string, path: string): TestRead {
  const absolute = join(root, path);
  try {
    const stat = lstatSync(absolute);
    if (stat.isSymbolicLink()) {
      const resolved = symlinkTarget(root, path, absolute);
      return "target" in resolved ? readBounded(path, resolved.target) : resolved;
    }
    if (!stat.isFile()) return unscannable(path, `is not a regular file (${fileKind(stat)})`);
    return readBounded(path, absolute);
  } catch (error) {
    // A listed file deleted since the listing pins nothing; anything else is a refusal.
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? { ok: true, test: { path, text: "" } }
      : { ok: false, error: `cannot read test file ${path}: ${causeOf(error)}` };
  }
}

/**
 * Scan `root` for the tests that pin each of `declared` (repository-relative,
 * non-test paths), and which of them exist.
 */
export function scanPinningTests(root: string, declared: readonly string[], testFileSuffixes: readonly string[]): PinningScan {
  if (declared.length === 0) return { ok: true, value: { pinningTests: new Map(), presentPaths: new Set() } };
  const listing = gitListing(root) ?? walkedListing(root);
  if (!listing.ok) return listing;
  const tests: ScannedTest[] = [];
  for (const path of listing.files.filter((file) => isTestFileBySuffixes(file, testFileSuffixes))) {
    const read = readTest(root, path);
    if (!read.ok) return read;
    tests.push(read.test);
  }
  const pinningTests = new Map(declared.map((path) => [
    path,
    Object.freeze(tests.filter((test) => testReferencesPath(test, path)).map((test) => test.path).sort()),
  ] as const));
  const presentPaths = new Set(declared.filter((path) => existsSync(join(root, path))));
  return { ok: true, value: { pinningTests, presentPaths } };
}
