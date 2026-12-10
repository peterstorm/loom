/**
 * The repository scan behind the pinning-test rule (loom#300): which of the
 * repository's test files reference each declared file.
 *
 * Shell: it lists the repository's files (`listRepositoryFiles`), reads the
 * module configs among them (`isModuleConfig`) and the test files the frozen
 * suffixes name, each once (`readRepositoryText`), resolves each test's
 * imports against the listing and those configs (`referenceCorpus`), and asks
 * the pure `referencesFile` about every declared path. The decision over the
 * result is `pinningTestProblems`, in the core.
 *
 * Fail closed: a listing, a config or a test it cannot read is an error the
 * caller refuses on, never a test that silently pins nothing. A test deleted
 * since the listing pins nothing.
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import type { PinningObservation } from "../core/pinning-tests";
import { isTestFileBySuffixes } from "../core/test-file-classification";
import { isModuleConfig, referenceCorpus, referencesFile, scanFile, type ScannedFile } from "../core/file-reference";
import { listRepositoryFiles, readRepositoryText, type ScanSubject } from "./repository-files";

export type PinningScan =
  | Readonly<{ ok: true; value: PinningObservation }>
  | Readonly<{ ok: false; error: string }>;

const TEST_FILE: ScanSubject = Object.freeze({ noun: "test file", unknown: "whether it pins a declared file is unknown" });
const MODULE_CONFIG: ScanSubject = Object.freeze({ noun: "module config", unknown: "which files its tests' imports name is unknown" });

/**
 * Scan `root` for the tests that pin each of `declared` (repository-relative,
 * non-test paths), and which of them exist.
 */
export function scanPinningTests(root: string, declared: readonly string[], testFileSuffixes: readonly string[]): PinningScan {
  if (declared.length === 0) return { ok: true, value: { pinningTests: new Map(), presentPaths: new Set() } };
  const listing = listRepositoryFiles(root);
  if (!listing.ok) return listing;
  const configs = new Map<string, string>();
  for (const path of listing.files.filter(isModuleConfig)) {
    const read = readRepositoryText(MODULE_CONFIG, root, path);
    if (!read.ok) return read;
    if (read.text !== null) configs.set(path, read.text);
  }
  const corpus = referenceCorpus(listing.files, configs);
  const tests: ScannedFile[] = [];
  for (const path of listing.files.filter((file) => isTestFileBySuffixes(file, testFileSuffixes))) {
    const read = readRepositoryText(TEST_FILE, root, path);
    if (!read.ok) return read;
    tests.push(scanFile(corpus, path, read.text ?? ""));
  }
  const pinningTests = new Map(declared.map((path) => [
    path,
    Object.freeze(tests.filter((test) => referencesFile(test, path)).map((test) => test.path).sort()),
  ] as const));
  const presentPaths = new Set(declared.filter((path) => existsSync(join(root, path))));
  return { ok: true, value: { pinningTests, presentPaths } };
}
