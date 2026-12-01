/**
 * Test Support Files and the tests that reach them (loom#264, ADR-0111).
 *
 * A Test Support File is a changed Java file under a test source root
 * (src/test/java) that the frozen Test-File Classification does not call a
 * test file: a fixture, a builder, a harness. It declares no test, so the
 * affected stop check never hands it to the runner as a target: Surefire
 * would run it with zero tests. The check runs the test files that reach it
 * instead, by Java's own reach rule (`javaReachedDue`, the one owner
 * verification reads), followed transitively through other support files: a
 * changed fixture class reaches the test of a harness that names it, through
 * the harness.
 *
 * Only a classification that can call a `.java` file a test (one of its
 * suffixes ends in `.java`) speaks for Java: under any other, no file is a
 * Test Support File and every changed file goes to the runner as before.
 *
 * Pure: the shell reads each test source root's Java files (`JavaTestTree`)
 * and hands them in; nothing here reads a file.
 */

import { compareStrings } from "./ordering";
import { isNonEmpty, type NonEmpty } from "./orchestration-contract/identity";
import { javaReachedDue } from "./owner-verification/java-reach";
import { javaFileIdentityOf, type JavaFamilyPath } from "./owner-verification/language";
import { frozenRedThenGreenEra } from "./proof-obligations";
import type { ReviewPath } from "./review-packet";
import { isTestFileBySuffixes, type FrozenTestFiles } from "./test-file-classification";
import type { FrozenVerificationManifest } from "./verification-manifest";

/** A changed Test Support File: its repository-relative path and its Java identity. */
export type TestSupportFile = JavaFamilyPath;

/** One Java file of a test source root, its path parsed repository-relative by the shell. */
export type JavaTestTreeFile = Readonly<{ path: ReviewPath; text: string }>;

/** One test source root's Java files as the shell read them, or why it could not. */
export type JavaTestTree =
  | Readonly<{ kind: "read"; files: readonly JavaTestTreeFile[] }>
  | Readonly<{ kind: "unreadable"; reason: string }>;

/**
 * What the shell resolved for one Test Support File:
 * - `reached`: the test files that reach it, sorted; the runner gets them in its place;
 * - `unreached`: no test file reaches it; it is not run;
 * - `unresolved`: its test source root could not be read; the runner gets it as itself, as before.
 */
export type SupportFileReach =
  | Readonly<{ kind: "reached"; tests: NonEmpty<ReviewPath> }>
  | Readonly<{ kind: "unreached" }>
  | Readonly<{ kind: "unresolved"; reason: string }>;

/** Each Test Support File's reach, by path. The planner reads a support file absent from it as unresolved. */
export type TestSupportReach = ReadonlyMap<string, SupportFileReach>;

/** No support file resolved: every changed file goes to the runner as itself. */
export const NO_TEST_SUPPORT_REACH: TestSupportReach = new Map();

/**
 * The classification Test Support Files are read under: the frozen one
 * (`frozenRedThenGreenEra`, its one reader), when it can call a Java file a
 * test at all; null otherwise, and then no file is a Test Support File.
 */
export function javaTestClassification(manifest: FrozenVerificationManifest | undefined): FrozenTestFiles | null {
  const era = frozenRedThenGreenEra(manifest);
  if (era.kind === "not-owed") return null;
  return era.testFiles.suffixes.some((suffix) => suffix.endsWith(".java")) ? era.testFiles : null;
}

/** `path` as a Test Support File, or null when it is a test file, not Java under a test source root, or no classification speaks for Java. */
export function testSupportFileOf(classification: FrozenTestFiles | null, path: string): TestSupportFile | null {
  if (classification === null || isTestFileBySuffixes(path, classification.suffixes)) return null;
  const identity = javaFileIdentityOf(path);
  return identity === null || identity.root.sourceRoot !== "test" ? null : Object.freeze({ path, identity });
}

/** The repository-relative test source root a support file sits under: the module prefix, then src/test/java. */
export const testSourceRootOf = ({ identity }: TestSupportFile): string =>
  identity.root.modulePrefix === "" ? "src/test/java" : `${identity.root.modulePrefix}/src/test/java`;

/**
 * What the shell must read to resolve the changed Test Support Files: the
 * classification, the support files among `paths`, and each distinct test
 * source root they sit under, sorted. Null when none of `paths` is one.
 */
export type TestSupportQuery = Readonly<{
  classification: FrozenTestFiles;
  support: NonEmpty<TestSupportFile>;
  roots: NonEmpty<string>;
}>;

export function testSupportQuery(manifest: FrozenVerificationManifest | undefined, paths: readonly string[]): TestSupportQuery | null {
  const classification = javaTestClassification(manifest);
  const support = paths.flatMap((path) => {
    const file = testSupportFileOf(classification, path);
    return file === null ? [] : [file];
  });
  if (classification === null || !isNonEmpty(support)) return null;
  const roots = [...new Set(support.map(testSourceRootOf))].sort(compareStrings);
  return isNonEmpty(roots) ? Object.freeze({ classification, support, roots: Object.freeze(roots) }) : null;
}

/**
 * Each support file's reach within its own test source root's tree, read by
 * the shell for every root of the query. A file the tree holds is a node; a
 * test file (by the classification) that reaches a support file, directly or
 * through support files that reach it, is one of its tests. A tree file that
 * does not parse is read as reaching every support file: an unreadable test
 * may name it, and running one test too many is the safe side.
 */
export function resolveTestSupportReach(query: TestSupportQuery, trees: ReadonlyMap<string, JavaTestTree>): TestSupportReach {
  const reach = new Map<string, SupportFileReach>();
  for (const file of query.support) {
    const root = testSourceRootOf(file);
    const tree = trees.get(root);
    if (tree === undefined) reach.set(file.path, Object.freeze({ kind: "unresolved", reason: `${root} was not read` }));
    else if (tree.kind === "unreadable") reach.set(file.path, Object.freeze({ kind: "unresolved", reason: tree.reason }));
    else reach.set(file.path, reachWithin(query.classification, file, tree.files));
  }
  return reach;
}

/** The tests reaching one support file: a breadth-first walk backwards over the tree's "names" edges. */
function reachWithin(classification: FrozenTestFiles, file: TestSupportFile, files: readonly JavaTestTreeFile[]): SupportFileReach {
  const nodes = files.flatMap(({ path, text }) => {
    const identity = javaFileIdentityOf(path);
    return identity === null || path === file.path ? [] : [Object.freeze({ path, family: Object.freeze({ path, identity }), text })];
  });
  const reached = new Set<string>([file.path]);
  const tests: ReviewPath[] = [];
  let frontier: readonly JavaFamilyPath[] = [file];
  while (frontier.length > 0) {
    const due = frontier;
    const next = nodes.filter(({ family, text }) => {
      if (reached.has(family.path)) return false;
      const names = javaReachedDue({ matrixTest: family, matrixTestText: text, due });
      return !names.ok || names.value.size > 0;
    });
    for (const { path } of next) {
      reached.add(path);
      if (isTestFileBySuffixes(path, classification.suffixes)) tests.push(path);
    }
    frontier = next.map(({ family }) => family);
  }
  const sorted = [...tests].sort(compareStrings);
  return isNonEmpty(sorted) ? Object.freeze({ kind: "reached", tests: Object.freeze(sorted) }) : Object.freeze({ kind: "unreached" });
}
