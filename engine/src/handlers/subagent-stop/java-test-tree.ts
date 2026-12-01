/**
 * The stop shell's read of Java test source roots, for the Test Support Files
 * among a Task's changed files (loom#264, ADR-0111): `readJavaTestTree` walks
 * one root, bounded and never following a link, and `observeTestSupportReach`
 * asks the pure core which roots to read (`testSupportQuery`), reads each
 * once, and hands the trees to `resolveTestSupportReach`. The live stop and
 * `helper stop-check-plan` both call it, so they plan over the same reach.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { ChangedFiles, StopChecksPorts } from "../../core/affected-stop-check-types";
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

const describe = (cause: unknown): string => cause instanceof Error ? cause.message : String(cause);

class TreeRefusal extends Error {}

/** Every regular `.java` file beneath `directory`, depth first in name order; links and other entries are skipped. */
function walk(repositoryRoot: string, relative: string, files: JavaTestTreeFile[]): void {
  const entries = readdirSync(join(repositoryRoot, relative), { withFileTypes: true })
    .sort((left, right) => compareStrings(left.name, right.name));
  for (const entry of entries) {
    const child = `${relative}/${entry.name}`;
    if (entry.isDirectory()) walk(repositoryRoot, child, files);
    else if (entry.isFile() && entry.name.endsWith(".java")) {
      if (files.length >= MAX_JAVA_TEST_TREE_FILES) throw new TreeRefusal(`${relative} holds more than ${MAX_JAVA_TEST_TREE_FILES} Java files`);
      const absolute = join(repositoryRoot, child);
      if (statSync(absolute).size > MAX_JAVA_TEST_FILE_BYTES) throw new TreeRefusal(`${child} is larger than ${MAX_JAVA_TEST_FILE_BYTES} bytes`);
      const path = parseReviewPath(child);
      if (!path.ok) throw new TreeRefusal(`${child} is not a repository path: ${path.errors.join("; ")}`);
      files.push(Object.freeze({ path: path.value, text: readFileSync(absolute, "utf8") }));
    }
  }
}

/** One Java test source root's files, or why it could not be read. A missing root holds no file. */
export function readJavaTestTree(repositoryRoot: string, sourceRoot: string): JavaTestTree {
  const files: JavaTestTreeFile[] = [];
  try {
    walk(repositoryRoot, sourceRoot, files);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException | undefined)?.code === "ENOENT" && files.length === 0) return Object.freeze({ kind: "read", files: Object.freeze([]) });
    return Object.freeze({ kind: "unreadable", reason: cause instanceof TreeRefusal ? cause.message : `${sourceRoot} could not be read: ${describe(cause)}` });
  }
  return Object.freeze({ kind: "read", files: Object.freeze(files) });
}

/** The reach of every changed Test Support File, each test source root read once. */
export function observeTestSupportReach<Root extends string>(
  read: StopChecksPorts<Root, unknown>["readJavaTestTree"],
  root: Root,
  manifest: FrozenVerificationManifest | undefined,
  changed: ChangedFiles,
): TestSupportReach {
  const query = changed.kind === "none" ? null : testSupportQuery(manifest, changed.files);
  if (query === null) return NO_TEST_SUPPORT_REACH;
  return resolveTestSupportReach(query, new Map(query.roots.map((sourceRoot) => [sourceRoot, read(root, sourceRoot)] as const)));
}
