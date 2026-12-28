/**
 * The one test-file classifier (INV-2). Whether a path is a test file, a Test
 * Support File or an implementation file is decided here, against a frozen
 * classification or the engine default, and nowhere else: the verification
 * manifest freezes the default from here, the I6 settlement split and brief
 * section classify a Task's `file_list` here (with the implementation files
 * the Task creates, FR-007a), and the programmatic linter's test-file skip
 * asks here.
 *
 * A suffix list, not globs or regexes: it matches the existing default form,
 * needs no matcher dependency, and digests canonically (AD-12). Test support
 * roots are a closed union for the same reason (ADR-0152).
 */

import { match } from "ts-pattern";
import type { DeclaredArtifactBaseline } from "./artifact-baseline";
import { declaredAsGone, type DeletionsReadAsGone } from "./declared-deletions";
import type { NonEmpty } from "./orchestration-contract";
import { javaFileIdentityOf } from "./owner-verification/language";
import { normalizePlanPath } from "./plan-path-match";
import type { TestFileClassification } from "./red-then-green-types";

/**
 * A repository-relative directory in its one canonical form: forward slashes,
 * no leading or trailing slash, and no empty, `.` or `..` segment. Canonical,
 * because a frozen root is digested and compared as written, and a path
 * matches it by `startsWith(prefix + "/")`. Only `supportRootPrefixOf` mints one.
 */
export type SupportRootPrefix = string & Readonly<{ __brand: "SupportRootPrefix" }>;

/** `raw` as a support root prefix when it is in canonical form, else null. */
export function supportRootPrefixOf(raw: string): SupportRootPrefix | null {
  const canonical = !raw.includes("\\") &&
    raw.split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..");
  return canonical ? (raw as SupportRootPrefix) : null;
}

/**
 * Where Test Support Files live (ADR-0152): a fixture, builder or harness that
 * no frozen suffix calls a test.
 *
 * - `java-test-source`: a Java file under a Java test source root
 *   (src/test/java, at any module depth), by the one Java source-root rule.
 *   Population freezes it beside a `.java` suffix.
 * - `path-prefix`: any file under the repository-relative directory `prefix`,
 *   frozen from the operator manifest's `testSupportRoots`.
 */
export type TestSupportRoot =
  | Readonly<{ kind: "java-test-source" }>
  | Readonly<{ kind: "path-prefix"; prefix: SupportRootPrefix }>;

/** The derived Java root, shared so every freeze seals the same value. */
export const JAVA_TEST_SOURCE_ROOT: TestSupportRoot = Object.freeze({ kind: "java-test-source" });

/**
 * The frozen test-file classification. Declared here, by its owner: CT-2's
 * types file (`affected-stop-check-types.ts`) re-exports this declaration.
 * The import runs only that way round, because the types file imports
 * `../types`, which imports the verification manifest that freezes this
 * value, so declaring it there would close a cycle between top-level domains.
 *
 * `source` names where the suffixes come from: an operator file's
 * `testFileSuffixes`, or the engine default (no file, or a file that declares
 * no suffixes). It says nothing about roots: an operator file that declares
 * `testSupportRoots` but no suffixes freezes the engine-default suffixes, under
 * the `engine-default` label, with its roots.
 *
 * `supportRoots` is absent on every classification frozen before ADR-0152 and
 * whenever no root applies: such a classification splits two ways, as it
 * always did, and digests as it always did.
 */
export type FrozenTestFiles = Readonly<{
  source: "operator-manifest" | "engine-default";
  suffixes: NonEmpty<string>;
  supportRoots?: NonEmpty<TestSupportRoot>;
  /** The directories of the manifest's other toolchains (ADR-0207); absent when it declares none. */
  toolchains?: NonEmpty<ToolchainTestFiles>;
}>;

/** One toolchain's directory and the suffixes that name its tests there. Beneath it, `suffixes` of the classification says nothing. */
export type ToolchainTestFiles = Readonly<{ directory: SupportRootPrefix; suffixes: NonEmpty<string> }>;

/**
 * The part of a classification that says which files are tests. `toolchains`
 * is required, empty when there is none: a rule built from the suffixes alone
 * would lose every toolchain's tests in silence.
 */
export type TestFileRule = Readonly<{ suffixes: readonly string[]; toolchains: readonly ToolchainTestFiles[] }>;

/** The rule of a frozen classification, whose stored form leaves `toolchains` out when it has none. */
export const testFileRuleOf = ({ suffixes, toolchains }: FrozenTestFiles): TestFileRule => ({ suffixes, toolchains: toolchains ?? [] });

/** The engine's default test-file suffixes, used when a manifest declares none. */
export const DEFAULT_TEST_FILE_SUFFIXES: NonEmpty<string> = Object.freeze([
  ".test.ts",
  ".spec.ts",
  ".test.tsx",
  ".spec.tsx",
] as const);

/** The engine default's classification with no root and no toolchain: the only one a manifest with no operator file carries. */
export type EngineDefaultTestFiles = FrozenTestFiles & Readonly<{ source: "engine-default"; supportRoots?: never; toolchains?: never }>;

/** The classification frozen for a manifest that declares no `testFileSuffixes`
 *  and no `testSupportRoots`, a schema-1 manifest, or no manifest file at all. */
export const ENGINE_DEFAULT_TEST_FILES: EngineDefaultTestFiles = Object.freeze({
  source: "engine-default",
  suffixes: DEFAULT_TEST_FILE_SUFFIXES,
});

/** Whether `path` is a test file under `suffixes`: its normalized form ends with one of them. */
export function isTestFileBySuffixes(path: string, suffixes: readonly string[]): boolean {
  const normalized = path.replace(/\\/g, "/");
  return suffixes.some((suffix) => normalized.endsWith(suffix));
}

/** Whether `path` lies beneath the repository-relative `directory`. */
export const holdsPath = (directory: SupportRootPrefix, path: string): boolean => normalizePlanPath(path).startsWith(`${directory}/`);

/**
 * Whether `path` is a test file under a frozen classification: beneath a
 * toolchain's directory by that toolchain's suffixes, elsewhere by the
 * classification's own (ADR-0207).
 */
export const isTestFile = (path: string, { suffixes, toolchains }: TestFileRule): boolean =>
  isTestFileBySuffixes(path, toolchains.find(({ directory }) => holdsPath(directory, path))?.suffixes ?? suffixes);

/** Whether a rule names Java test files anywhere, so the Java test source root applies. */
export const namesJavaTestFiles = ({ suffixes, toolchains }: TestFileRule): boolean =>
  [suffixes, ...toolchains.map((toolchain) => toolchain.suffixes)].some((names) => names.some((suffix) => suffix.endsWith(".java")));

/** Whether a normalized path sits under one support root. */
const isUnderSupportRoot = (path: string, root: TestSupportRoot): boolean =>
  match(root)
    .with({ kind: "java-test-source" }, () => javaFileIdentityOf(path)?.root.sourceRoot === "test")
    .with({ kind: "path-prefix" }, ({ prefix }) => holdsPath(prefix, path))
    .exhaustive();

/** The class of one path under a frozen classification (ADR-0152). */
export type TestFileClass = "test" | "test-support" | "implementation";

/**
 * The class of `path`: a test file when a frozen suffix matches (`isTestFile`),
 * whatever root it sits under; otherwise a Test Support File when it sits under
 * a frozen support root; otherwise an implementation file.
 */
export function testFileClassOf(path: string, testFiles: FrozenTestFiles): TestFileClass {
  if (isTestFile(path, testFileRuleOf(testFiles))) return "test";
  const normalized = normalizePlanPath(path);
  return (testFiles.supportRoots ?? []).some((root) => isUnderSupportRoot(normalized, root))
    ? "test-support"
    : "implementation";
}

/**
 * The `file_list` entries no frozen suffix calls a test, in `file_list` order:
 * the implementation files and the Test Support Files together. A Skeleton
 * reads this view (ADR-0152): a fixture another Task compiles against may
 * hold export bindings.
 */
export const nonTestFiles = (fileList: readonly string[], testFiles: FrozenTestFiles): readonly string[] =>
  Object.freeze(fileList.filter((file) => testFileClassOf(file, testFiles) !== "test"));

/**
 * Partition a Task's `file_list` by the frozen classification, in `file_list`
 * order (FR-013, ADR-0152): each entry is a test file, a Test Support File or
 * an implementation file, as `testFileClassOf` reads it. The one constructor of
 * a `TestFileClassification`.
 *
 * The created implementation files are the implementation files `baseline`
 * records as missing (FR-007a). `baseline` is the Task-level
 * `artifact_baseline`, captured before its first agent ran, so a retry that
 * deletes a created file to show red again still sees it as created. Paths
 * compare normalized. A Task with no baseline (populated before baselines
 * existed) creates nothing as far as I6 knows, so strict FR-007 holds for it
 * and red fails closed.
 *
 * `gone` is the Declared Deletions the caller reads as gone (loom#340), in one
 * of the two readings `DeletionsReadAsGone` keeps apart: every declaration
 * where nothing is observed (`DeclaredAsGone`: the brief, status, the graph
 * view, the tests-only scope), and only those the shell observed absent where
 * a run is judged (`ObservedAbsent`: settlement and the in-flight feedback,
 * through `observeTaskFiles`). A deleted test file is no test file a run must
 * pass: it leaves `testFiles` for `deletedTestFiles`. A deleted implementation
 * file stays an implementation file, since removing code is writing it, and a
 * deleted Test Support File stays a Test Support File.
 */
export function classifyTaskFiles(
  fileList: readonly string[],
  testFiles: FrozenTestFiles,
  baseline: readonly DeclaredArtifactBaseline[] | undefined,
  deleted: DeletionsReadAsGone,
): TestFileClassification {
  const classed = fileList.map((file) => ({ file, fileClass: testFileClassOf(file, testFiles) }));
  const filesOf = (fileClass: TestFileClass): readonly string[] =>
    classed.filter((entry) => entry.fileClass === fileClass).map(({ file }) => file);
  const missing = new Set(
    (baseline ?? []).filter(({ snapshot }) => snapshot.kind === "missing").map(({ artifact }) => normalizePlanPath(artifact)),
  );
  const gone = new Set(deleted.paths.map(normalizePlanPath));
  const isGone = (file: string): boolean => gone.has(normalizePlanPath(file));
  const implementationFiles = Object.freeze(filesOf("implementation"));
  const declaredTests = filesOf("test");
  return Object.freeze({
    testFiles: Object.freeze(declaredTests.filter((file) => !isGone(file))),
    deletedTestFiles: Object.freeze(declaredTests.filter(isGone)),
    testSupportFiles: Object.freeze(filesOf("test-support")),
    implementationFiles,
    createdImplementationFiles: Object.freeze(implementationFiles.filter((file) => missing.has(normalizePlanPath(file)))),
  }) as TestFileClassification;
}

/** The parts of a Task its file classification reads. */
export type ClassifiedTask = Readonly<{
  file_list?: readonly string[];
  artifact_baseline?: readonly DeclaredArtifactBaseline[];
  deleted_files?: readonly string[];
}>;

/**
 * A Task's files as the instruction surfaces read them (the brief, status, the
 * graph view): nothing is observed there, so every Declared Deletion reads as
 * gone (ADR-0134). A judged run classifies through `observeTaskFiles` instead.
 */
export const classifyDeclaredTaskFiles = (task: ClassifiedTask, testFiles: FrozenTestFiles): TestFileClassification =>
  classifyTaskFiles(task.file_list ?? [], testFiles, task.artifact_baseline, declaredAsGone(task));
