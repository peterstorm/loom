/**
 * INV-2 matrix: whether a path is a test file, a Test Support File
 * (ADR-0152) or an implementation file is decided only by
 * `core/test-file-classification.ts`, against the frozen classification or
 * the engine default.
 *
 * One set of `file_list`s runs, under the engine default and under operator
 * suffixes, through the owner (`isTestFileBySuffixes`, `classifyTaskFiles`)
 * and through every sibling entry point that exists in this slice:
 *   - `verification-manifest.ts`, which freezes `testFiles` on every freeze
 *     path (operator suffixes, operator manifest without them, schema 1, and
 *     the no-file engine default);
 *   - `linter/programmatic/config.ts`, whose `isTestFile` skip is the engine
 *     default.
 * The settlement shell (`exact-implementation-settlement.ts`) and the I6 brief
 * section (`implementation-brief.ts`) call the owner's `classifyTaskFiles`
 * over the frozen `testFiles` directly; `i6-settlement.matrix.test.ts` and
 * `implementation-brief.test.ts` pin what each does with the partition.
 */

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { DeclaredArtifactBaseline } from "../../src/core/artifact-baseline";
import {
  DEFAULT_TEST_FILE_SUFFIXES,
  ENGINE_DEFAULT_TEST_FILES,
  JAVA_TEST_SOURCE_ROOT,
  classifyDeclaredTaskFiles,
  classifyTaskFiles,
  isTestFileBySuffixes,
  nonTestFiles,
  supportRootPrefixOf,
  testFileClassOf,
  type SupportRootPrefix,
  type TestSupportRoot,
} from "../../src/core/test-file-classification";
import { declaredAsGone } from "../../src/core/declared-deletions";
import type { TestFileClassification } from "../../src/core/red-then-green-types";
import type { FrozenStopCheckManifestFields, FrozenTestFiles } from "../../src/core/affected-stop-check-types";
import {
  defaultVerificationManifest,
  freezeVerificationManifest,
  type FrozenVerificationManifest,
} from "../../src/core/verification-manifest";
import { isTestFile } from "../../src/linter/programmatic/config";

/** No Declared Deletion read as gone. */
const NOTHING_GONE = declaredAsGone({});

const OPERATOR_SUFFIXES = [".spec.ts", ".it.ts", "Test.java"] as const;

/** The classification a frozen manifest carries; every freeze path carries one. */
function testFilesOf(manifest: FrozenVerificationManifest): FrozenTestFiles {
  const testFiles = (manifest as FrozenVerificationManifest & FrozenStopCheckManifestFields).testFiles;
  if (testFiles === undefined) throw new Error("every freeze path carries testFiles");
  return testFiles;
}

/** The frozen classification of a manifest built from these source keys. */
function frozenTestFiles(document: Readonly<Record<string, unknown>> | "no-manifest-file"): FrozenTestFiles {
  if (document === "no-manifest-file") return testFilesOf(defaultVerificationManifest());
  const frozen = freezeVerificationManifest(new TextEncoder().encode(JSON.stringify({
    kind: "loom-verification-manifest", checks: [], ...document,
  })));
  if (!frozen.ok) throw new Error(frozen.error.errors.join("; "));
  return testFilesOf(frozen.value);
}

const FILE_LIST: readonly string[] = [
  "engine/src/core/ledger.ts",
  "engine/tests/core/ledger.test.ts",
  "engine/tests/core/ledger.spec.ts",
  "engine/tests/ui/panel.test.tsx",
  "engine/tests/ui/panel.spec.tsx",
  "engine/tests/fixtures/ledger-fixtures.ts",
  "engine/src/core/ledger-types.ts",
  "engine/tests/core/ledger.it.ts",
  "svc/src/test/java/com/acme/LedgerTest.java",
  "svc/src/main/java/com/acme/Ledger.java",
  "docs/testing.md",
  "engine/tests/core/ledger.test.ts.snap",
];

describe("INV-2: the owner module", () => {
  it("DEFAULT_TEST_FILE_SUFFIXES is the engine's existing default list", () => {
    expect(DEFAULT_TEST_FILE_SUFFIXES).toEqual([".test.ts", ".spec.ts", ".test.tsx", ".spec.tsx"]);
    expect(Object.isFrozen(DEFAULT_TEST_FILE_SUFFIXES)).toBe(true);
    expect(ENGINE_DEFAULT_TEST_FILES).toEqual({ source: "engine-default", suffixes: DEFAULT_TEST_FILE_SUFFIXES });
  });

  it("a path is a test file exactly when it ends with one of the suffixes", () => {
    expect(isTestFileBySuffixes("a/b.test.ts", DEFAULT_TEST_FILE_SUFFIXES)).toBe(true);
    expect(isTestFileBySuffixes("a/b.test.ts.snap", DEFAULT_TEST_FILE_SUFFIXES)).toBe(false);
    expect(isTestFileBySuffixes("a/b.it.ts", DEFAULT_TEST_FILE_SUFFIXES)).toBe(false);
    expect(isTestFileBySuffixes("a/b.it.ts", OPERATOR_SUFFIXES)).toBe(true);
    expect(isTestFileBySuffixes("a\\b.spec.ts", DEFAULT_TEST_FILE_SUFFIXES)).toBe(true);
  });

  it("FR-013: every file_list entry that is not a test file is an implementation file, fixtures, helpers and type files included", () => {
    expect(classifyTaskFiles(FILE_LIST, ENGINE_DEFAULT_TEST_FILES, undefined, NOTHING_GONE)).toEqual({
      testFiles: [
        "engine/tests/core/ledger.test.ts",
        "engine/tests/core/ledger.spec.ts",
        "engine/tests/ui/panel.test.tsx",
        "engine/tests/ui/panel.spec.tsx",
      ],
      implementationFiles: [
        "engine/src/core/ledger.ts",
        "engine/tests/fixtures/ledger-fixtures.ts",
        "engine/src/core/ledger-types.ts",
        "engine/tests/core/ledger.it.ts",
        "svc/src/test/java/com/acme/LedgerTest.java",
        "svc/src/main/java/com/acme/Ledger.java",
        "docs/testing.md",
        "engine/tests/core/ledger.test.ts.snap",
      ],
      deletedTestFiles: [],
      testSupportFiles: [],
      createdImplementationFiles: [],
    });
  });

  it("is the only constructor: neither a literal nor a changed copy is a TestFileClassification (loom#392)", () => {
    const classified = classifyTaskFiles(["src/a.ts", "src/a.test.ts"], ENGINE_DEFAULT_TEST_FILES, undefined, NOTHING_GONE);
    // @ts-expect-error a literal's lists were never partitioned from one file_list
    const literal: TestFileClassification = {
      testFiles: ["src/a.ts"], deletedTestFiles: [], testSupportFiles: [], implementationFiles: ["src/a.ts"], createdImplementationFiles: ["src/b.ts"],
    };
    // @ts-expect-error a spread keeps the lists and drops what the constructor proved of them
    const copy: TestFileClassification = { ...classified, implementationFiles: [] };
    expect([literal, copy]).not.toContainEqual(classified);
    expect(Object.isFrozen(classified)).toBe(true);
  });

  it("FR-013: the classification is a partition of file_list, in file_list order, decided by the suffix match", () => {
    const suffixes = fc.constantFrom<readonly string[]>(DEFAULT_TEST_FILE_SUFFIXES, OPERATOR_SUFFIXES);
    const path = fc.tuple(
      fc.stringMatching(/^[a-z]{1,6}(\/[a-z]{1,6}){0,2}$/),
      fc.constantFrom("", ".ts", ".test.ts", ".spec.tsx", ".it.ts", "Test.java", ".java", ".test.ts.snap"),
    ).map(([stem, suffix]) => `${stem}${suffix}`);
    fc.assert(fc.property(fc.uniqueArray(path), suffixes, (fileList, list) => {
      const testFiles = Object.freeze({ source: "operator-manifest" as const, suffixes: list as unknown as FrozenTestFiles["suffixes"] });
      const classification = classifyTaskFiles(fileList, testFiles, undefined, NOTHING_GONE);
      expect(classification.testFiles).toEqual(fileList.filter((file) => isTestFileBySuffixes(file, list)));
      expect(classification.implementationFiles).toEqual(fileList.filter((file) => !isTestFileBySuffixes(file, list)));
      expect(classification.testFiles.length + classification.implementationFiles.length).toBe(fileList.length);
    }));
  });
});

describe("loom#340, ADR-0134: a Declared Deletion read as gone is no test file a run must pass", () => {
  const path = fc.tuple(
    fc.stringMatching(/^[a-z]{1,6}(\/[a-z]{1,6}){0,2}$/),
    fc.constantFrom(".ts", ".test.ts", ".spec.tsx", ".md"),
  ).map(([stem, suffix]) => `${stem}${suffix}`);
  /** A file list and the subset of it read as gone. */
  const listAndGone = fc.uniqueArray(path, { maxLength: 8 }).chain((files) => fc.tuple(fc.constant(files), fc.subarray(files)));
  const isTest = (file: string): boolean => isTestFileBySuffixes(file, DEFAULT_TEST_FILE_SUFFIXES);

  it("partitions file_list into live tests, deleted tests and implementation files, in file_list order", () => {
    fc.assert(fc.property(listAndGone, ([fileList, gone]) => {
      const classification = classifyTaskFiles(fileList, ENGINE_DEFAULT_TEST_FILES, undefined, declaredAsGone({ deleted_files: gone }));
      expect(classification.testFiles).toEqual(fileList.filter((file) => isTest(file) && !gone.includes(file)));
      expect(classification.deletedTestFiles).toEqual(fileList.filter((file) => isTest(file) && gone.includes(file)));
      expect(classification.implementationFiles).toEqual(fileList.filter((file) => !isTest(file)));
      expect(classification.testFiles.length + classification.deletedTestFiles.length + classification.implementationFiles.length)
        .toBe(fileList.length);
    }));
  });

  it("keeps a deleted implementation file an implementation file: removing code is still a change the tests must cover", () => {
    const fileList = ["src/legacy.ts", "src/legacy.test.ts", "src/new.test.ts"];
    expect(classifyTaskFiles(fileList, ENGINE_DEFAULT_TEST_FILES, undefined, declaredAsGone({ deleted_files: ["src/legacy.ts", "src/legacy.test.ts"] }))).toEqual({
      testFiles: ["src/new.test.ts"],
      deletedTestFiles: ["src/legacy.test.ts"],
      testSupportFiles: [],
      implementationFiles: ["src/legacy.ts"],
      createdImplementationFiles: [],
    });
  });

  it("compares a deletion with file_list normalized, as it compares the baseline", () => {
    expect(classifyTaskFiles(["./src/old.test.ts"], ENGINE_DEFAULT_TEST_FILES, undefined, declaredAsGone({ deleted_files: ["src/old.test.ts"] })).deletedTestFiles)
      .toEqual(["./src/old.test.ts"]);
  });

  it("reads a Task the way the instruction surfaces do: every declaration gone, the baseline its own", () => {
    fc.assert(fc.property(listAndGone, ([fileList, gone]) => {
      const task = { file_list: fileList, deleted_files: gone };
      expect(classifyDeclaredTaskFiles(task, ENGINE_DEFAULT_TEST_FILES))
        .toEqual(classifyTaskFiles(fileList, ENGINE_DEFAULT_TEST_FILES, undefined, declaredAsGone(task)));
    }));
    expect(classifyDeclaredTaskFiles({}, ENGINE_DEFAULT_TEST_FILES).testFiles).toEqual([]);
  });
});

describe("FR-007a: the implementation files a Task's first artifact baseline records as missing are the files it creates", () => {
  const IMPL = "engine/src/core/ledger.ts";
  const FIXTURE = "engine/tests/fixtures/ledger-fixtures.ts";
  const OUTSIDE = "engine/src/core/unrelated.ts";
  const TEST = "engine/tests/core/ledger.test.ts";
  const missing = (artifact: string): DeclaredArtifactBaseline => ({ artifact, snapshot: { kind: "missing" } });
  const present = (artifact: string): DeclaredArtifactBaseline => ({ artifact, snapshot: { kind: "sha256", digest: "b".repeat(64) } });
  const created = (fileList: readonly string[], baseline: readonly DeclaredArtifactBaseline[] | undefined): readonly string[] =>
    classifyTaskFiles(fileList, ENGINE_DEFAULT_TEST_FILES, baseline, NOTHING_GONE).createdImplementationFiles;

  it("FR-007a: an implementation file missing at the baseline is created; one present is not", () => {
    expect(created([TEST, IMPL, FIXTURE], [missing(IMPL), present(FIXTURE), missing(TEST)])).toEqual([IMPL]);
  });

  it("FR-007a: test files are never created implementation files, whatever their baseline", () => {
    expect(created([TEST, IMPL], [missing(TEST)])).toEqual([]);
  });

  it("FR-007a: a Task without an artifact baseline creates nothing, so strict FR-007 holds", () => {
    expect(created([TEST, IMPL], undefined)).toEqual([]);
    expect(created([TEST, IMPL], [])).toEqual([]);
  });

  it("FR-007a: baseline and file_list spellings of one path are compared normalized", () => {
    expect(created([TEST, `./${IMPL}`], [missing(IMPL)])).toEqual([`./${IMPL}`]);
  });

  it("FR-007a: created files keep file_list order and are exactly the missing implementation files", () => {
    const pathArb = fc.constantFrom(IMPL, FIXTURE, OUTSIDE, TEST);
    fc.assert(fc.property(
      fc.uniqueArray(pathArb, { maxLength: 4 }),
      fc.uniqueArray(fc.tuple(pathArb, fc.boolean()), { selector: ([path]) => path, maxLength: 4 }),
      (fileList, entries) => {
        const classification = classifyTaskFiles(fileList, ENGINE_DEFAULT_TEST_FILES, entries.map(([path, absent]) => absent ? missing(path) : present(path)), NOTHING_GONE);
        expect(classification.createdImplementationFiles).toEqual(
          classification.implementationFiles.filter((file) => entries.some(([path, absent]) => path === file && absent)),
        );
      },
    ), { numRuns: 300 });
  });
});

describe("INV-2: every sibling entry point agrees with the owner", () => {
  it.each<[string, Readonly<Record<string, unknown>> | "no-manifest-file"]>([
    ["no manifest file (engine default)", "no-manifest-file"],
    ["a schema-1 manifest", { schemaVersion: 1 }],
    ["a schema-2 manifest without testFileSuffixes", { schemaVersion: 2 }],
  ])("FR-014: verification-manifest freezes the owner's engine default for %s", (_label, document) => {
    const testFiles = frozenTestFiles(document);

    expect(testFiles).toEqual(ENGINE_DEFAULT_TEST_FILES);
    expect(classifyTaskFiles(FILE_LIST, testFiles, undefined, NOTHING_GONE)).toEqual(classifyTaskFiles(FILE_LIST, ENGINE_DEFAULT_TEST_FILES, undefined, NOTHING_GONE));
  });

  it("AS-018: FR-014: a declared testFileSuffixes list freezes as the operator's pattern, and a file is a test file exactly when it matches it", () => {
    const testFiles = frozenTestFiles({ schemaVersion: 2, testFileSuffixes: OPERATOR_SUFFIXES });

    // A .java suffix freezes the Java test source root beside it (ADR-0152); this list holds no Java fixture.
    expect(testFiles).toEqual({ source: "operator-manifest", suffixes: OPERATOR_SUFFIXES, supportRoots: [JAVA_TEST_SOURCE_ROOT] });
    expect(classifyTaskFiles(FILE_LIST, testFiles, undefined, NOTHING_GONE)).toEqual({
      testFiles: [
        "engine/tests/core/ledger.spec.ts",
        "engine/tests/core/ledger.it.ts",
        "svc/src/test/java/com/acme/LedgerTest.java",
      ],
      implementationFiles: FILE_LIST.filter((file) => !OPERATOR_SUFFIXES.some((suffix) => file.endsWith(suffix))),
      deletedTestFiles: [],
      testSupportFiles: [],
      createdImplementationFiles: [],
    });
  });

  it("the programmatic linter's test-file skip is the owner's engine default", () => {
    for (const file of FILE_LIST) {
      expect(isTestFile(file), file).toBe(isTestFileBySuffixes(file, DEFAULT_TEST_FILE_SUFFIXES));
    }
    expect(FILE_LIST.filter(isTestFile)).toEqual(classifyTaskFiles(FILE_LIST, frozenTestFiles("no-manifest-file"), undefined, NOTHING_GONE).testFiles);
  });
});

describe("loom#379, ADR-0152: a file under a frozen test support root is a Test Support File", () => {
  const JAVA_SUFFIXES = ["Test.java", "IT.java"] as const;
  const JAVA: FrozenTestFiles = Object.freeze({ source: "operator-manifest", suffixes: JAVA_SUFFIXES, supportRoots: [JAVA_TEST_SOURCE_ROOT] as const });
  const prefixOf = (raw: string): SupportRootPrefix => {
    const prefix = supportRootPrefixOf(raw);
    if (prefix === null) throw new Error(`not a canonical support root prefix: ${raw}`);
    return prefix;
  };
  const FIXTURES: TestSupportRoot = Object.freeze({ kind: "path-prefix", prefix: prefixOf("test/fixtures") });
  const PREFIXED: FrozenTestFiles = Object.freeze({ ...ENGINE_DEFAULT_TEST_FILES, supportRoots: [FIXTURES] as const });
  const BRAND_STATES = "alert/src/test/java/com/acme/testfixtures/BrandStates.java";

  it("reads the alert-bridge fixtures as Test Support Files, the tests as tests and main sources as implementation", () => {
    const fileList = [
      "alert/src/main/java/com/acme/Brand.java",
      BRAND_STATES,
      "alert/src/test/java/com/acme/BrandTest.java",
      "alert/src/test/java/com/acme/BrandIT.java",
      "src/test/java/LevelRounds.java",
    ];
    expect(classifyTaskFiles(fileList, JAVA, undefined, NOTHING_GONE)).toEqual({
      testFiles: ["alert/src/test/java/com/acme/BrandTest.java", "alert/src/test/java/com/acme/BrandIT.java"],
      deletedTestFiles: [],
      testSupportFiles: [BRAND_STATES, "src/test/java/LevelRounds.java"],
      implementationFiles: ["alert/src/main/java/com/acme/Brand.java"],
      createdImplementationFiles: [],
    });
  });

  it("the Java root reads only Java sources under a test source root: a test resource stays an implementation file", () => {
    expect(testFileClassOf("svc/src/test/resources/brand.json", JAVA)).toBe("implementation");
    expect(testFileClassOf("svc/src/test/java", JAVA)).toBe("implementation");
    expect(testFileClassOf("svc/src/main/java/com/acme/Fixtures.java", JAVA)).toBe("implementation");
  });

  it("a path-prefix root holds the files beneath its directory, never a sibling that shares its spelling", () => {
    expect(testFileClassOf("test/fixtures/brand.ts", PREFIXED)).toBe("test-support");
    expect(testFileClassOf("./test/fixtures/deep/brand.json", PREFIXED)).toBe("test-support");
    expect(testFileClassOf("test/fixtures-old/brand.ts", PREFIXED)).toBe("implementation");
    expect(testFileClassOf("test/fixtures", PREFIXED)).toBe("implementation");
  });

  it("a frozen suffix wins over every root: a test under a support root is still a test", () => {
    expect(testFileClassOf("test/fixtures/brand.test.ts", PREFIXED)).toBe("test");
    expect(testFileClassOf("svc/src/test/java/com/acme/BrandTest.java", JAVA)).toBe("test");
  });

  it.each(["test/fixtures", "a", "it/support/deep", "src/test/java"])("mints a canonical support root prefix: %s", (raw) => {
    expect(supportRootPrefixOf(raw)).toBe(raw);
  });

  it.each(["", "/abs", "trailing/", "a//b", "./a", "a/./b", "a/../b", "..", "a\\b"])(
    "refuses a non-canonical support root prefix, which no path could ever match as written: %j",
    (raw) => {
      expect(supportRootPrefixOf(raw)).toBeNull();
    },
  );

  it("property: a minted prefix round-trips its segments, and a path under it is a Test Support File", () => {
    const segment = fc.stringMatching(/^[a-z][a-z0-9_-]{0,6}$/);
    fc.assert(fc.property(fc.array(segment, { minLength: 1, maxLength: 4 }), segment, (segments, name) => {
      const prefix = prefixOf(segments.join("/"));
      expect(prefix.split("/")).toEqual(segments);
      const testFiles: FrozenTestFiles = { ...ENGINE_DEFAULT_TEST_FILES, supportRoots: [{ kind: "path-prefix", prefix }] };
      expect(testFileClassOf(`${prefix}/${name}.json`, testFiles)).toBe("test-support");
      expect(testFileClassOf(`${prefix}x/${name}.json`, testFiles)).toBe("implementation");
    }), { numRuns: 200 });
  });

  it("the non-test view is the implementation and Test Support Files together, in file_list order", () => {
    const fileList = ["svc/src/main/java/A.java", BRAND_STATES, "svc/src/test/java/ATest.java", "README.md"];
    expect(nonTestFiles(fileList, JAVA)).toEqual(["svc/src/main/java/A.java", BRAND_STATES, "README.md"]);
  });

  it("a deleted Test Support File stays one: only a deleted test file leaves for deletedTestFiles", () => {
    const classification = classifyTaskFiles([BRAND_STATES, "a/src/test/java/OldTest.java"], JAVA, undefined,
      declaredAsGone({ deleted_files: [BRAND_STATES, "a/src/test/java/OldTest.java"] }));
    expect(classification.testSupportFiles).toEqual([BRAND_STATES]);
    expect(classification.deletedTestFiles).toEqual(["a/src/test/java/OldTest.java"]);
  });

  it("a Test Support File is never a created implementation file, whatever its baseline", () => {
    expect(classifyTaskFiles([BRAND_STATES], JAVA, [{ artifact: BRAND_STATES, snapshot: { kind: "missing" } }], NOTHING_GONE)
      .createdImplementationFiles).toEqual([]);
  });

  const stem = fc.stringMatching(/^[a-z]{1,5}(\/[a-z]{1,5}){0,2}$/);
  const path = fc.tuple(
    fc.constantFrom("", "svc/", "test/fixtures/", "test/fixturesx/"),
    fc.constantFrom("", "src/test/java/", "src/main/java/", "src/test/resources/"),
    stem,
    fc.constantFrom(".ts", ".test.ts", ".java", "Test.java", ".json"),
  ).map(([module, root, name, suffix]) => `${module}${root}${name}${suffix}`);
  const classifications = fc.constantFrom<FrozenTestFiles>(ENGINE_DEFAULT_TEST_FILES, PREFIXED, JAVA,
    Object.freeze({ ...JAVA, supportRoots: [JAVA_TEST_SOURCE_ROOT, FIXTURES] as const }));

  it("the split is a partition of file_list: every entry in exactly one class, each class in file_list order", () => {
    fc.assert(fc.property(fc.uniqueArray(path, { maxLength: 10 }), classifications, (fileList, testFiles) => {
      const { testFiles: tests, deletedTestFiles, testSupportFiles, implementationFiles } =
        classifyTaskFiles(fileList, testFiles, undefined, NOTHING_GONE);
      const classes = [tests, deletedTestFiles, testSupportFiles, implementationFiles];
      expect(classes.flat().toSorted()).toEqual([...fileList].sort());
      for (const files of classes) expect(files).toEqual(fileList.filter((file) => files.includes(file)));
      expect(nonTestFiles(fileList, testFiles))
        .toEqual(fileList.filter((file) => implementationFiles.includes(file) || testSupportFiles.includes(file)));
    }), { numRuns: 300 });
  });

  it("a classification frozen with no support root splits exactly as the two-way suffix rule always did", () => {
    fc.assert(fc.property(fc.uniqueArray(path, { maxLength: 10 }), classifications, (fileList, testFiles) => {
      const { supportRoots: _dropped, ...rootless } = testFiles;
      const classification = classifyTaskFiles(fileList, rootless, undefined, NOTHING_GONE);
      expect(classification.testSupportFiles).toEqual([]);
      expect(classification.implementationFiles).toEqual(fileList.filter((file) => !isTestFileBySuffixes(file, testFiles.suffixes)));
    }), { numRuns: 300 });
  });

  it("adding a support root only moves implementation files to Test Support Files: the test files never change", () => {
    fc.assert(fc.property(fc.uniqueArray(path, { maxLength: 10 }), (fileList) => {
      const { supportRoots: _dropped, ...rootless } = JAVA;
      const before = classifyTaskFiles(fileList, rootless, undefined, NOTHING_GONE);
      const after = classifyTaskFiles(fileList, JAVA, undefined, NOTHING_GONE);
      expect(after.testFiles).toEqual(before.testFiles);
      expect([...after.implementationFiles, ...after.testSupportFiles].toSorted()).toEqual([...before.implementationFiles].sort());
    }), { numRuns: 300 });
  });

  it("FR-014: an operator file freezes the Java root beside a .java suffix, then its declared roots in declared order", () => {
    expect(frozenTestFiles({ schemaVersion: 2, testFileSuffixes: JAVA_SUFFIXES, testSupportRoots: ["test/fixtures", "it/support"] }))
      .toEqual({
        source: "operator-manifest",
        suffixes: JAVA_SUFFIXES,
        supportRoots: [JAVA_TEST_SOURCE_ROOT, FIXTURES, { kind: "path-prefix", prefix: "it/support" }],
      });
    expect(frozenTestFiles({ schemaVersion: 2, testSupportRoots: ["test/fixtures"] })).toEqual(PREFIXED);
    expect(frozenTestFiles({ schemaVersion: 2, testFileSuffixes: [".spec.ts"] })).toEqual({ source: "operator-manifest", suffixes: [".spec.ts"] });
  });
});
