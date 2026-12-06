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
 * refuses on, never a test that silently pins nothing.
 */

import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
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
const SKIPPED_DIRECTORIES = new Set(["node_modules", "target", "build", "dist"]);

type Listing = Readonly<{ ok: true; files: readonly string[] }> | Readonly<{ ok: false; error: string }>;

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

/** Every file below `root`, outside dot-directories and build output, as repository-relative paths. */
function walkedListing(root: string): Listing {
  const files: string[] = [];
  const pending = [""];
  try {
    for (let directory = pending.pop(); directory !== undefined; directory = pending.pop()) {
      for (const entry of readdirSync(join(root, directory), { withFileTypes: true })) {
        const path = directory === "" ? entry.name : `${directory}/${entry.name}`;
        if (entry.isDirectory()) {
          if (!entry.name.startsWith(".") && !SKIPPED_DIRECTORIES.has(entry.name)) pending.push(path);
        } else if (entry.isFile()) {
          files.push(path);
          if (files.length > MAX_WALKED_FILES) return { ok: false, error: `more than ${MAX_WALKED_FILES} files below ${root}; run inside a Git repository` };
        }
      }
    }
  } catch (error) {
    return { ok: false, error: `cannot walk ${root}: ${causeOf(error)}` };
  }
  return { ok: true, files };
}

function readTest(root: string, path: string): Readonly<{ ok: true; test: ScannedTest }> | Readonly<{ ok: false; error: string }> {
  const absolute = join(root, path);
  try {
    const stat = lstatSync(absolute);
    if (!stat.isFile()) return { ok: true, test: { path, text: "" } };
    if (stat.size > MAX_TEST_BYTES) return { ok: false, error: `test file ${path} is larger than ${MAX_TEST_BYTES} bytes and cannot be scanned` };
    return { ok: true, test: { path, text: readFileSync(absolute, "utf8") } };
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
