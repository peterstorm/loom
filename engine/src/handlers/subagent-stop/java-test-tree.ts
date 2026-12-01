/**
 * The stop shell's read of Java test source roots, for the Test Support Files
 * among a Task's changed files (loom#264, ADR-0111): `readJavaTestTree` walks
 * one root, bounded and never following a link, and `observeTestSupportReach`
 * asks the pure core which roots to read (`testSupportQuery`), reads each
 * once, and hands the trees to `resolveTestSupportReach`. The live stop and
 * `helper stop-check-plan` both resolve reach through `observeJavaTestSupportReach`,
 * the production `testSupportReach` capability, so they plan over the same reach.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { ChangedFiles } from "../../core/affected-stop-check-types";
import { compareStrings } from "../../core/ordering";
import { parseReviewPath } from "../../core/review-packet";
import {
  NO_TEST_SUPPORT_REACH,
  resolveTestSupportReach,
  testSupportQuery,
  type JavaTestTree,
  type JavaTestTreeFile,
  type TestSupportReach,
} from "../../core/test-support-reach";
import type { FrozenVerificationManifest } from "../../core/verification-manifest";

/** More Java files than this under one root leaves its support files unresolved: they run as themselves. */
export const MAX_JAVA_TEST_TREE_FILES = 5_000;

/** A Java file larger than this leaves its root unresolved. */
export const MAX_JAVA_TEST_FILE_BYTES = 1_048_576;

/** One directory entry as the walk sees it; a link is neither a directory nor a file. */
export type JavaTreeEntry = Readonly<{ name: string; isDirectory: () => boolean; isFile: () => boolean }>;

/** The file-system reads the walk makes, by absolute path; injectable for tests. Each may throw. */
export type JavaTreeFs = Readonly<{
  list: (directory: string) => readonly JavaTreeEntry[];
  size: (file: string) => number;
  read: (file: string) => string;
}>;

const NODE_JAVA_TREE_FS: JavaTreeFs = Object.freeze({
  list: (directory: string) => readdirSync(directory, { withFileTypes: true }),
  size: (file: string) => statSync(file).size,
  read: (file: string) => readFileSync(file, "utf8"),
});

const describe = (cause: unknown): string => cause instanceof Error ? cause.message : String(cause);

class TreeRefusal extends Error {}

/**
 * Appends every regular `.java` file beneath `relative` (repository-relative,
 * its entries already `listed`) to `files`, depth first in name order; links
 * and other entries are skipped.
 * Throws TreeRefusal when the file-count or file-size bound is passed.
 */
function walk(fs: JavaTreeFs, repositoryRoot: string, relative: string, listed: readonly JavaTreeEntry[], files: JavaTestTreeFile[]): void {
  const entries = [...listed].sort((left, right) => compareStrings(left.name, right.name));
  for (const entry of entries) {
    const child = `${relative}/${entry.name}`;
    if (entry.isDirectory()) walk(fs, repositoryRoot, child, fs.list(join(repositoryRoot, child)), files);
    else if (entry.isFile() && entry.name.endsWith(".java")) {
      if (files.length >= MAX_JAVA_TEST_TREE_FILES) throw new TreeRefusal(`${relative} holds more than ${MAX_JAVA_TEST_TREE_FILES} Java files`);
      const absolute = join(repositoryRoot, child);
      if (fs.size(absolute) > MAX_JAVA_TEST_FILE_BYTES) throw new TreeRefusal(`${child} is larger than ${MAX_JAVA_TEST_FILE_BYTES} bytes`);
      const path = parseReviewPath(child);
      if (!path.ok) throw new TreeRefusal(`${child} is not a repository path: ${path.errors.join("; ")}`);
      files.push(Object.freeze({ path: path.value, text: fs.read(absolute) }));
    }
  }
}

const isMissing = (cause: unknown): boolean => (cause as NodeJS.ErrnoException | undefined)?.code === "ENOENT";

/**
 * One Java test source root's files, or why it could not be read. Only a
 * missing root holds no file: an entry that vanishes during the walk, after
 * the root was listed, leaves the root unreadable, never a partial tree.
 */
export function readJavaTestTree(repositoryRoot: string, sourceRoot: string, fs: JavaTreeFs = NODE_JAVA_TREE_FS): JavaTestTree {
  const unreadable = (cause: unknown): JavaTestTree =>
    Object.freeze({ kind: "unreadable", reason: cause instanceof TreeRefusal ? cause.message : `${sourceRoot} could not be read: ${describe(cause)}` });
  let listed: readonly JavaTreeEntry[];
  try {
    listed = fs.list(join(repositoryRoot, sourceRoot));
  } catch (cause) {
    return isMissing(cause) ? Object.freeze({ kind: "read", files: Object.freeze([]) }) : unreadable(cause);
  }
  const files: JavaTestTreeFile[] = [];
  try {
    walk(fs, repositoryRoot, sourceRoot, listed, files);
  } catch (cause) {
    return unreadable(cause);
  }
  return Object.freeze({ kind: "read", files: Object.freeze(files) });
}

/** The reach of every changed Test Support File, each test source root read once by `read`. */
export function observeTestSupportReach<Root extends string>(
  read: (root: Root, sourceRoot: string) => JavaTestTree,
  root: Root,
  manifest: FrozenVerificationManifest | undefined,
  changed: ChangedFiles,
): TestSupportReach {
  const query = changed.kind === "none" ? null : testSupportQuery(manifest, changed.files);
  if (query === null) return NO_TEST_SUPPORT_REACH;
  return resolveTestSupportReach(query, new Map(query.roots.map((sourceRoot) => [sourceRoot, read(root, sourceRoot)] as const)));
}

/** The production `testSupportReach` capability: the roots read from disk by `readJavaTestTree`. */
export const observeJavaTestSupportReach = <Root extends string>(
  root: Root,
  manifest: FrozenVerificationManifest | undefined,
  changed: ChangedFiles,
): TestSupportReach => observeTestSupportReach(readJavaTestTree, root, manifest, changed);
