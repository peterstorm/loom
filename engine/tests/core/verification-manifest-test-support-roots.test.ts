/**
 * ADR-0152's test support roots in the verification manifest: the optional
 * schema-2 `testSupportRoots` key, parsed strictly; the Java test source root
 * a `.java` suffix freezes beside it; and the frozen `testFiles.supportRoots`,
 * covered by the digest only when present, so every manifest frozen before
 * the record keeps its bytes, its digest and its two-way classification.
 */

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { declaredAsGone } from "../../src/core/declared-deletions";
import { classifyTaskFiles, JAVA_TEST_SOURCE_ROOT } from "../../src/core/test-file-classification";
import {
  defaultVerificationManifest,
  parseFrozenVerificationManifest,
  parseVerificationManifest,
  type FrozenVerificationManifest,
} from "../../src/core/verification-manifest";
import {
  frozenDocument as frozen,
  sourceDocument as source,
  sourceRefusal as refusal,
  storedManifest as stored,
} from "../fixtures/manifest-documents";

/**
 * `{"schemaVersion":2,"kind":"loom-verification-manifest","checks":[],"testFileSuffixes":["Test.java"]}`
 * as the engine froze it before ADR-0152: no support root.
 */
const PRE_FEATURE_JAVA: Readonly<Record<string, unknown>> = Object.freeze({
  schemaVersion: 1,
  kind: "frozen-verification-manifest",
  source: {
    kind: "operator-file",
    path: ".loom/verification-manifest.json",
    digest: "bf85e99ff14213cd6f3c57e544ad18987ce99fc25f59c7dad226aa43c8e99260",
  },
  manifestDigest: "208d9957b62ac03e6f9c5834219e7696a56dbadda1abe99c8eacfa4e048cb753",
  projectChecks: [],
  testFiles: { source: "operator-manifest", suffixes: ["Test.java"] },
});
const PRE_FEATURE_DEFAULT_DIGEST = "a4408176dc5df5ebd1f6ad9459ea9a0f71a92b9aa8b23467fc38ed04420bbbea";
const PRE_FEATURE_EMPTY_OPERATOR_DIGEST = "5c90251769e3af9a2d0eac4d90593921c9f699edd26723265dec762de6f191cc";

const FIXTURE = "svc/src/test/java/com/acme/testfixtures/BrandStates.java";
const DIGEST_MISMATCH = "frozenVerificationManifest.manifestDigest does not match its canonical authority";

const frozenErrors = (raw: unknown): readonly string[] => {
  const result = parseFrozenVerificationManifest(raw);
  return result.ok ? [] : result.error.errors;
};

/** A stored manifest with its testFiles replaced, its digest left as it was. */
const withTestFiles = (manifest: FrozenVerificationManifest, testFiles: unknown): Record<string, unknown> =>
  ({ ...stored(manifest), testFiles });

describe("testSupportRoots in the source manifest", () => {
  it("parses a declared list in declared order and carries the key only when declared", () => {
    const parsed = parseVerificationManifest(source({ testSupportRoots: ["test/fixtures", "it/support"] }));
    expect(parsed.ok && parsed.value.testSupportRoots).toEqual(["test/fixtures", "it/support"]);
    const bare = parseVerificationManifest(source({}));
    expect(bare.ok && "testSupportRoots" in bare.value).toBe(false);
  });

  it.each([
    ["an empty list", []],
    ["a string", "test/fixtures"],
    ["a list holding a number", [1]],
  ])("refuses %s", (_name, testSupportRoots) => {
    expect(refusal({ testSupportRoots })).toEqual(["verificationManifest.testSupportRoots must be a non-empty array of strings"]);
  });

  it.each(["", "/abs", "trailing/", "a//b", "./test", "test/../src", "a\\b", "."])("refuses the non-canonical root %j", (root) => {
    expect(refusal({ testSupportRoots: [root] })).toEqual([
      "verificationManifest.testSupportRoots[0] must be a repository-relative directory: forward slashes, no leading or trailing slash, no empty, . or .. segment",
    ]);
  });

  it("refuses a repeated root", () => {
    expect(refusal({ testSupportRoots: ["a", "b", "a"] })).toEqual(["verificationManifest.testSupportRoots repeats roots: a"]);
  });

  it("is a schema-2 key: schema 1 refuses it as an unknown field", () => {
    const result = parseVerificationManifest({ ...source({ testSupportRoots: ["a"] }), schemaVersion: 1 });
    expect(result.ok ? "" : result.error.errors.join("\n")).toMatch(/testSupportRoots/);
  });
});

describe("the frozen test support roots", () => {
  it("a .java suffix freezes the Java test source root, and a fixture under src/test/java is a Test Support File", () => {
    const manifest = frozen({ testFileSuffixes: ["Test.java"] });
    expect(manifest.testFiles).toEqual({ source: "operator-manifest", suffixes: ["Test.java"], supportRoots: [JAVA_TEST_SOURCE_ROOT] });
    const testFiles = manifest.testFiles;
    if (testFiles === undefined) throw new Error("a freeze carries its classification");
    expect(classifyTaskFiles([FIXTURE], testFiles, undefined, declaredAsGone({})).testSupportFiles).toEqual([FIXTURE]);
  });

  it("declared roots under the engine-default suffixes keep the engine-default label, and round-trip", () => {
    const manifest = frozen({ testSupportRoots: ["test/fixtures"] });
    expect(manifest.testFiles).toEqual({
      source: "engine-default",
      suffixes: [".test.ts", ".spec.ts", ".test.tsx", ".spec.tsx"],
      supportRoots: [{ kind: "path-prefix", prefix: "test/fixtures" }],
    });
    const reloaded = parseFrozenVerificationManifest(stored(manifest));
    expect(reloaded.ok && reloaded.value).toEqual(manifest);
  });

  it("no root applies to a manifest without a .java suffix or a declaration: its frozen form is the pre-ADR-0152 one", () => {
    expect(frozen({}).manifestDigest).toBe(PRE_FEATURE_EMPTY_OPERATOR_DIGEST);
    expect(defaultVerificationManifest().manifestDigest).toBe(PRE_FEATURE_DEFAULT_DIGEST);
    expect("supportRoots" in (frozen({ testFileSuffixes: [".spec.ts"] }).testFiles ?? {})).toBe(false);
  });

  it("a Java manifest frozen before ADR-0152 loads under its stored digest and keeps its two-way split", () => {
    const reloaded = parseFrozenVerificationManifest(PRE_FEATURE_JAVA);
    expect(reloaded.ok && reloaded.value.manifestDigest).toBe(PRE_FEATURE_JAVA.manifestDigest);
    const testFiles = reloaded.ok ? reloaded.value.testFiles : undefined;
    if (testFiles === undefined) throw new Error("the stored manifest carries its classification");
    expect("supportRoots" in testFiles).toBe(false);
    expect(classifyTaskFiles([FIXTURE], testFiles, undefined, declaredAsGone({})).implementationFiles).toEqual([FIXTURE]);
  });

  it("the digest covers the roots: adding, dropping or changing one breaks it", () => {
    const manifest = frozen({ testFileSuffixes: ["Test.java"], testSupportRoots: ["it/support"] });
    const testFiles = stored(manifest).testFiles as Record<string, unknown>;
    const { supportRoots: _dropped, ...rootless } = testFiles;
    expect(frozenErrors(withTestFiles(manifest, rootless))).toEqual([DIGEST_MISMATCH]);
    expect(frozenErrors(withTestFiles(manifest, { ...testFiles, supportRoots: [{ kind: "java-test-source" }] }))).toEqual([DIGEST_MISMATCH]);
    expect(frozenErrors({ ...PRE_FEATURE_JAVA, testFiles: { ...(PRE_FEATURE_JAVA.testFiles as object), supportRoots: [{ kind: "java-test-source" }] } }))
      .toEqual([DIGEST_MISMATCH]);
  });

  it.each<[string, unknown, string]>([
    ["an empty list", [], "frozenVerificationManifest.testFiles.supportRoots must be a non-empty array"],
    ["an unknown kind", [{ kind: "glob", pattern: "**" }], "frozenVerificationManifest.testFiles.supportRoots[0].kind must be java-test-source or path-prefix"],
    ["a surplus field", [{ kind: "java-test-source", prefix: "x" }], "frozenVerificationManifest.testFiles.supportRoots[0].prefix is not allowed"],
    ["a non-canonical prefix", [{ kind: "path-prefix", prefix: "a/" }],
      "frozenVerificationManifest.testFiles.supportRoots[0].prefix must be a repository-relative directory: forward slashes, no leading or trailing slash, no empty, . or .. segment"],
    ["a repeated root", [{ kind: "path-prefix", prefix: "a" }, { kind: "path-prefix", prefix: "a" }],
      "frozenVerificationManifest.testFiles.supportRoots repeats roots: path-prefix:a"],
  ])("refuses a stored list with %s", (_name, supportRoots, error) => {
    const manifest = frozen({ testFileSuffixes: ["Test.java"] });
    expect(frozenErrors(withTestFiles(manifest, { source: "operator-manifest", suffixes: ["Test.java"], supportRoots }))).toContain(error);
  });

  it("refuses the Java root beside suffixes that name no Java test file", () => {
    const manifest = frozen({ testFileSuffixes: [".spec.ts"] });
    expect(frozenErrors(withTestFiles(manifest, { source: "operator-manifest", suffixes: [".spec.ts"], supportRoots: [{ kind: "java-test-source" }] })))
      .toContain("frozenVerificationManifest.testFiles.supportRoots may hold java-test-source only beside a .java suffix");
  });

  it("refuses any root on the engine-default source, which declares nothing", () => {
    const testFiles = { ...stored(defaultVerificationManifest()).testFiles as object, supportRoots: [{ kind: "path-prefix", prefix: "a" }] };
    expect(frozenErrors(withTestFiles(defaultVerificationManifest(), testFiles)))
      .toContain("frozenVerificationManifest engine-default source cannot carry test support roots");
  });

  it("property: parse after freeze is the identity, and the digest differs exactly when the frozen roots do", () => {
    const suffixes = fc.option(fc.constantFrom(["Test.java"], [".spec.ts"]), { nil: undefined });
    const roots = fc.option(fc.uniqueArray(fc.constantFrom("test/fixtures", "it/support", "a/b/c"), { minLength: 1 }), { nil: undefined });
    const document = (testFileSuffixes: readonly string[] | undefined, testSupportRoots: readonly string[] | undefined) => ({
      ...(testFileSuffixes === undefined ? {} : { testFileSuffixes }),
      ...(testSupportRoots === undefined ? {} : { testSupportRoots }),
    });
    fc.assert(fc.property(suffixes, roots, suffixes, roots, (leftSuffixes, leftRoots, rightSuffixes, rightRoots) => {
      const [a, b] = [frozen(document(leftSuffixes, leftRoots)), frozen(document(rightSuffixes, rightRoots))];
      const reloaded = parseFrozenVerificationManifest(stored(a));
      expect(reloaded.ok && reloaded.value).toEqual(a);
      expect(a.manifestDigest === b.manifestDigest).toBe(JSON.stringify(a.testFiles) === JSON.stringify(b.testFiles));
    }));
  });
});
