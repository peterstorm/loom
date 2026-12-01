/**
 * The stop shell's read of a Java test source root (loom#264, ADR-0111):
 * `readJavaTestTree` lists every regular `.java` file beneath the root in name
 * order, never follows a link, reads a missing root as empty and refuses a
 * root past its bounds; `observeTestSupportReach` reads only the roots the
 * changed Test Support Files sit under.
 */

import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { changedFilesAtStop, NO_CHANGED_FILES } from "../../../src/core/changed-files";
import { parseReviewPath } from "../../../src/core/review-packet";
import { NO_TEST_SUPPORT_REACH } from "../../../src/core/test-support-reach";
import { freezeVerificationManifest, type FrozenVerificationManifest } from "../../../src/core/verification-manifest";
import {
  MAX_JAVA_TEST_FILE_BYTES,
  MAX_JAVA_TEST_TREE_FILES,
  observeTestSupportReach,
  readJavaTestTree,
  type JavaTreeFs,
} from "../../../src/handlers/subagent-stop/java-test-tree";
import { canonicalTempDir } from "../../fixtures/canonical-temp-dir";
import { value } from "../../fixtures/parse-result";

const path = (raw: string) => value(parseReviewPath(raw));

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function repository(files: Readonly<Record<string, string>>): string {
  const root = canonicalTempDir("loom-java-test-tree-");
  roots.push(root);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

const JAVA: FrozenVerificationManifest = value(freezeVerificationManifest(new TextEncoder().encode(JSON.stringify({
  kind: "loom-verification-manifest", schemaVersion: 2, checks: [], testFileSuffixes: ["Test.java"],
}))));

describe("readJavaTestTree", () => {
  it("lists every regular .java file beneath the root, repository-relative, in name order", () => {
    const root = repository({
      "src/test/java/b/BTest.java": "class BTest {}",
      "src/test/java/a/A.java": "class A {}",
      "src/test/java/a/notes.txt": "not java",
    });
    expect(readJavaTestTree(root, "src/test/java")).toEqual({
      kind: "read",
      files: [
        { path: "src/test/java/a/A.java", text: "class A {}" },
        { path: "src/test/java/b/BTest.java", text: "class BTest {}" },
      ],
    });
  });

  it("never follows a link: a linked file or directory is not listed", () => {
    const root = repository({ "src/test/java/a/A.java": "class A {}", "elsewhere/x/Secret.java": "class Secret {}" });
    symlinkSync(join(root, "elsewhere/x"), join(root, "src/test/java/linked"));
    symlinkSync(join(root, "elsewhere/x/Secret.java"), join(root, "src/test/java/a/Linked.java"));
    expect(readJavaTestTree(root, "src/test/java")).toEqual({ kind: "read", files: [{ path: "src/test/java/a/A.java", text: "class A {}" }] });
  });

  it("reads a missing root as holding no file", () => {
    expect(readJavaTestTree(repository({}), "svc/src/test/java")).toEqual({ kind: "read", files: [] });
  });

  it("a file that vanishes after the root was listed leaves the root unreadable: only a missing root reads as empty", () => {
    const vanished = Object.assign(new Error("ENOENT: no such file or directory, open 'A.java'"), { code: "ENOENT" });
    const fs: JavaTreeFs = {
      list: () => [{ name: "A.java", isDirectory: () => false, isFile: () => true }],
      size: () => 10,
      read: () => { throw vanished; },
    };
    expect(readJavaTestTree("/repo", "src/test/java", fs)).toEqual({
      kind: "unreadable",
      reason: `src/test/java could not be read: ${vanished.message}`,
    });
  });

  it("a root whose own listing is missing holds no file, through the injected fs too", () => {
    const missing = Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    const fs: JavaTreeFs = { list: () => { throw missing; }, size: () => 0, read: () => "" };
    expect(readJavaTestTree("/repo", "src/test/java", fs)).toEqual({ kind: "read", files: [] });
  });

  it("PTA-2: reads exactly the file bound, and refuses one file more, naming the bound", () => {
    const atBound = Object.fromEntries(Array.from({ length: MAX_JAVA_TEST_TREE_FILES }, (_, index) => [`src/test/java/F${index}.java`, ""]));
    const root = repository(atBound);
    const read = readJavaTestTree(root, "src/test/java");
    expect(read.kind === "read" ? read.files.length : read.reason).toBe(MAX_JAVA_TEST_TREE_FILES);
    writeFileSync(join(root, "src/test/java/Extra.java"), "");
    expect(readJavaTestTree(root, "src/test/java")).toEqual({
      kind: "unreadable",
      reason: expect.stringMatching(new RegExp(`holds more than ${MAX_JAVA_TEST_TREE_FILES} Java files`)),
    });
  });

  it("refuses a root holding a file past the size bound, naming it", () => {
    const root = repository({ "src/test/java/Big.java": "x".repeat(MAX_JAVA_TEST_FILE_BYTES + 1) });
    expect(readJavaTestTree(root, "src/test/java")).toEqual({
      kind: "unreadable",
      reason: `src/test/java/Big.java is larger than ${MAX_JAVA_TEST_FILE_BYTES} bytes`,
    });
  });
});

describe("observeTestSupportReach", () => {
  const SOURCES = {
    "svc/src/test/java/f/Stub.java": "package f;\npublic class Stub {}\n",
    "svc/src/test/java/f/StubTest.java": "package f;\nclass StubTest { Stub stub; }\n",
  };

  it("loom#264: reads the changed support file's root once and resolves its reach", () => {
    const root = repository(SOURCES);
    const reads: string[] = [];
    const changed = changedFilesAtStop([{ kind: "FileWrite", path: join(root, "svc/src/test/java/f/Stub.java"), via: "tool" }], root, () => true);
    const reach = observeTestSupportReach((at, sourceRoot) => {
      reads.push(sourceRoot);
      return readJavaTestTree(at, sourceRoot);
    }, root, JAVA, changed);
    expect(reads).toEqual(["svc/src/test/java"]);
    expect(reach(path("svc/src/test/java/f/Stub.java"))).toEqual({ kind: "reached", tests: ["svc/src/test/java/f/StubTest.java"] });
  });

  it("reads nothing when no changed file is test support", () => {
    const root = repository(SOURCES);
    const refuse = (): never => { throw new Error("no root should be read"); };
    const changed = changedFilesAtStop([{ kind: "FileWrite", path: join(root, "svc/src/test/java/f/StubTest.java"), via: "tool" }], root, () => true);
    expect(observeTestSupportReach(refuse, root, JAVA, changed)).toBe(NO_TEST_SUPPORT_REACH);
    expect(observeTestSupportReach(refuse, root, JAVA, NO_CHANGED_FILES)).toBe(NO_TEST_SUPPORT_REACH);
  });
});
