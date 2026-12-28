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
import { javaFileIdentityOf, type JavaFamilyPath, type JavaFileIdentity } from "./owner-verification/language";
import { frozenRedThenGreenEra } from "./proof-obligations";
import type { ReviewPath } from "./review-packet";
import { isTestFile, namesJavaTestFiles, testFileRuleOf, type FrozenTestFiles } from "./test-file-classification";
import type { FrozenVerificationManifest } from "./verification-manifest";

/** A changed Test Support File: its repository-relative path, as the changed files name it, and its Java identity. */
export type TestSupportFile = Readonly<{ path: ReviewPath; identity: JavaFileIdentity }>;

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
 * - `unresolved`: its reach could not be resolved (its test source root could
 *   not be read, or the stop resolved nothing for it); the runner gets it as itself, as before.
 */
export type SupportFileReach =
  | Readonly<{ kind: "reached"; tests: NonEmpty<ReviewPath> }>
  | Readonly<{ kind: "unreached" }>
  | Readonly<{ kind: "unresolved"; reason: string }>;

/**
 * Each changed Test Support File's reach, looked up by its changed-file path.
 * A path the stop resolved nothing for reads as `unresolved`, so the file
 * goes to the runner as itself: the safe side.
 */
export type TestSupportReach = (path: ReviewPath) => SupportFileReach;

const NOT_RESOLVED: SupportFileReach = Object.freeze({ kind: "unresolved", reason: "the stop resolved no reach for it" });

/** No support file resolved: every changed file goes to the runner as itself. */
export const NO_TEST_SUPPORT_REACH: TestSupportReach = () => NOT_RESOLVED;

/**
 * The classification Test Support Files are read under: the frozen one
 * (`frozenRedThenGreenEra`, its one reader), when it can call a Java file a
 * test at all; null otherwise, and then no file is a Test Support File.
 */
export function javaTestClassification(manifest: FrozenVerificationManifest | undefined): FrozenTestFiles | null {
  const era = frozenRedThenGreenEra(manifest);
  if (era.kind === "not-owed") return null;
  return namesJavaTestFiles(testFileRuleOf(era.testFiles)) ? era.testFiles : null;
}

/** `path` as a Test Support File, or null when it is a test file, not Java under a test source root, or no classification speaks for Java. */
export function testSupportFileOf(classification: FrozenTestFiles | null, path: ReviewPath): TestSupportFile | null {
  if (classification === null || isTestFile(path, testFileRuleOf(classification))) return null;
  const identity = javaFileIdentityOf(path);
  return identity === null || identity.root.sourceRoot !== "test" ? null : Object.freeze({ path, identity });
}

/** The repository-relative test source root a support file sits under: the module prefix, then src/test/java. */
export const testSourceRootOf = ({ identity }: TestSupportFile): string =>
  identity.root.modulePrefix === "" ? "src/test/java" : `${identity.root.modulePrefix}/src/test/java`;

/**
 * What the shell must read to resolve the changed Test Support Files: the
 * classification, the support files among `paths`, and each distinct test
 * source root they sit under, sorted (one per root, so never empty). Null
 * when none of `paths` is one.
 */
export type TestSupportQuery = Readonly<{
  classification: FrozenTestFiles;
  support: NonEmpty<TestSupportFile>;
  roots: readonly string[];
}>;

export function testSupportQuery(manifest: FrozenVerificationManifest | undefined, paths: readonly ReviewPath[]): TestSupportQuery | null {
  const classification = javaTestClassification(manifest);
  const support = paths.flatMap((path) => {
    const file = testSupportFileOf(classification, path);
    return file === null ? [] : [file];
  });
  if (classification === null || !isNonEmpty(support)) return null;
  const roots = [...new Set(support.map(testSourceRootOf))].sort(compareStrings);
  return Object.freeze({ classification, support, roots: Object.freeze(roots) });
}

/** One tree file as the walk reads it: its path, its Java family, and its text. */
type TreeNode = Readonly<{ path: ReviewPath; family: JavaFamilyPath; text: string }>;

/** A root's tree, read once into nodes, or why its support files stay unresolved. */
type RootNodes = Readonly<{ kind: "read"; nodes: readonly TreeNode[] }> | Readonly<{ kind: "unresolved"; reason: string }>;

function rootNodes(root: string, tree: JavaTestTree | undefined): RootNodes {
  if (tree === undefined) return Object.freeze({ kind: "unresolved", reason: `${root} was not read` });
  if (tree.kind === "unreadable") return Object.freeze({ kind: "unresolved", reason: tree.reason });
  const nodes = tree.files.flatMap(({ path, text }) => {
    const identity = javaFileIdentityOf(path);
    return identity === null ? [] : [Object.freeze({ path, family: Object.freeze({ path, identity }), text })];
  });
  return Object.freeze({ kind: "read", nodes: Object.freeze(nodes) });
}

/**
 * Each support file's reach within its own test source root's tree, read by
 * the shell for every root of the query. A file the tree holds is a node; a
 * test file (by the classification) that reaches a support file, directly or
 * through support files that reach it, is one of its tests. A tree file that
 * does not parse is read as reaching every support file: an unreadable test
 * may name it, and running one test too many is the safe side. Each root's
 * tree is read into nodes once, whatever number of support files sit under it.
 */
export function resolveTestSupportReach(query: TestSupportQuery, trees: ReadonlyMap<string, JavaTestTree>): TestSupportReach {
  const byRoot = new Map(query.roots.map((root) => [root, rootNodes(root, trees.get(root))] as const));
  const reach = new Map<string, SupportFileReach>();
  for (const file of query.support) {
    const sourceRoot = testSourceRootOf(file);
    const root = byRoot.get(sourceRoot) ?? rootNodes(sourceRoot, undefined);
    reach.set(file.path, root.kind === "unresolved"
      ? Object.freeze({ kind: "unresolved", reason: root.reason })
      : reachWithin(query.classification, file, root.nodes));
  }
  return (path) => reach.get(path) ?? NOT_RESOLVED;
}

/** The tests reaching one support file: a breadth-first walk backwards over the tree's "names" edges. */
function reachWithin(classification: FrozenTestFiles, file: TestSupportFile, nodes: readonly TreeNode[]): SupportFileReach {
  const rule = testFileRuleOf(classification);
  const reached = new Set<string>([file.path]);
  const tests: ReviewPath[] = [];
  let frontier: readonly JavaFamilyPath[] = [file];
  while (frontier.length > 0) {
    const due = frontier;
    const next = nodes.filter(({ path, family, text }) => {
      if (reached.has(path)) return false;
      const names = javaReachedDue({ matrixTest: family, matrixTestText: text, due });
      return !names.ok || names.value.size > 0;
    });
    for (const { path } of next) {
      reached.add(path);
      if (isTestFile(path, rule)) tests.push(path);
    }
    frontier = next.map(({ family }) => family);
  }
  tests.sort(compareStrings);
  return isNonEmpty(tests) ? Object.freeze({ kind: "reached", tests: Object.freeze(tests) }) : Object.freeze({ kind: "unreached" });
}
