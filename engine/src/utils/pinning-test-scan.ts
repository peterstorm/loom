/**
 * The repository scan behind the pinning-test rule (loom#300): which of the
 * repository's test files reference each declared file.
 *
 * Shell: it lists the repository's files (`listRepositoryFiles`), keeps the
 * test files by the frozen suffixes, reads each once (`readRepositoryText`),
 * and asks the pure `testReferencesPath` about every declared path. The
 * decision over the result is `pinningTestProblems`, in the core.
 *
 * Fail closed: a listing or a test it cannot read is an error the caller
 * refuses on, never a test that silently pins nothing. A test deleted since
 * the listing pins nothing.
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import type { PinningObservation } from "../core/pinning-tests";
import { isTestFileBySuffixes } from "../core/test-file-classification";
import { testReferencesPath, type ScannedTest } from "../core/test-reference";
import { listRepositoryFiles, readRepositoryText, type ScanSubject } from "./repository-files";

export type PinningScan =
  | Readonly<{ ok: true; value: PinningObservation }>
  | Readonly<{ ok: false; error: string }>;

const TEST_FILE: ScanSubject = Object.freeze({ noun: "test file", unknown: "whether it pins a declared file is unknown" });

/**
 * Scan `root` for the tests that pin each of `declared` (repository-relative,
 * non-test paths), and which of them exist.
 */
export function scanPinningTests(root: string, declared: readonly string[], testFileSuffixes: readonly string[]): PinningScan {
  if (declared.length === 0) return { ok: true, value: { pinningTests: new Map(), presentPaths: new Set() } };
  const listing = listRepositoryFiles(root);
  if (!listing.ok) return listing;
  const tests: ScannedTest[] = [];
  for (const path of listing.files.filter((file) => isTestFileBySuffixes(file, testFileSuffixes))) {
    const read = readRepositoryText(TEST_FILE, root, path);
    if (!read.ok) return read;
    tests.push({ path, text: read.text ?? "" });
  }
  const pinningTests = new Map(declared.map((path) => [
    path,
    Object.freeze(tests.filter((test) => testReferencesPath(test, path)).map((test) => test.path).sort()),
  ] as const));
  const presentPaths = new Set(declared.filter((path) => existsSync(join(root, path))));
  return { ok: true, value: { pinningTests, presentPaths } };
}
