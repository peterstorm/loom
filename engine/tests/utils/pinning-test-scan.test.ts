/**
 * The repository scan behind the pinning-test rule (loom#300): which test
 * files reference each declared file, over a real directory, inside and
 * outside Git, failing closed on a test it cannot read.
 */

import { afterEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { scanPinningTests } from "../../src/utils/pinning-test-scan";
import { DEFAULT_TEST_FILE_SUFFIXES } from "../../src/core/test-file-classification";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";

let dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs) {
    chmodSync(dir, 0o700);
    rmSync(dir, { recursive: true, force: true });
  }
  dirs = [];
});

function tree(files: Readonly<Record<string, string>>, git: boolean): string {
  const root = canonicalTempDir("loom-pinning-scan-");
  dirs.push(root);
  if (git) execFileSync("git", ["init", "--quiet"], { cwd: root });
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

const FILES = {
  "scripts/verify.sh": "set -euo pipefail\n",
  "scripts/__tests__/verify-shell.test.ts": "readFileSync(join(__dirname, \"../verify.sh\"));\n",
  "src/other.test.ts": "it(\"is unrelated\", () => {});\n",
  "node_modules/pkg/verify.test.ts": "readFileSync(\"scripts/verify.sh\");\n",
};

describe("scanPinningTests", () => {
  it.each([true, false])("finds the tests that reference a declared file, and which declared files exist (git: %s)", (git) => {
    const root = tree(FILES, git);
    if (git) writeFileSync(join(root, ".gitignore"), "node_modules/\n");

    const scan = scanPinningTests(root, ["scripts/verify.sh", "scripts/new.sh"], DEFAULT_TEST_FILE_SUFFIXES);

    expect(scan).toEqual({
      ok: true,
      value: {
        pinningTests: new Map([["scripts/verify.sh", ["scripts/__tests__/verify-shell.test.ts"]], ["scripts/new.sh", []]]),
        presentPaths: new Set(["scripts/verify.sh"]),
      },
    });
  });

  it("observes nothing and reads nothing when no file is declared", () => {
    expect(scanPinningTests("/nonexistent-root", [], DEFAULT_TEST_FILE_SUFFIXES))
      .toEqual({ ok: true, value: { pinningTests: new Map(), presentPaths: new Set() } });
  });

  it("refuses a test file too large to read, never treating it as pinning nothing", () => {
    const root = tree({ ...FILES, "tests/huge.test.ts": "x".repeat(4 * 1024 * 1024 + 1) }, true);
    expect(scanPinningTests(root, ["scripts/verify.sh"], DEFAULT_TEST_FILE_SUFFIXES)).toEqual({
      ok: false,
      error: "test file tests/huge.test.ts is larger than 4194304 bytes and cannot be scanned",
    });
  });

  it.skipIf(process.getuid?.() === 0)("refuses a test file it cannot read", () => {
    const root = tree(FILES, true);
    chmodSync(join(root, "src/other.test.ts"), 0o000);
    const scan = scanPinningTests(root, ["scripts/verify.sh"], DEFAULT_TEST_FILE_SUFFIXES);
    chmodSync(join(root, "src/other.test.ts"), 0o600);
    expect(scan).toMatchObject({ ok: false, error: expect.stringContaining("cannot read test file src/other.test.ts") });
  });

  it.skipIf(process.getuid?.() === 0)("refuses a directory it cannot walk outside Git", () => {
    const root = tree({ ...FILES, "locked/a.test.ts": "" }, false);
    chmodSync(join(root, "locked"), 0o000);
    const scan = scanPinningTests(root, ["scripts/verify.sh"], DEFAULT_TEST_FILE_SUFFIXES);
    chmodSync(join(root, "locked"), 0o700);
    expect(scan).toMatchObject({ ok: false, error: expect.stringContaining(`cannot walk ${root}`) });
  });

  it("refuses a root it cannot list at all", () => {
    expect(scanPinningTests(join(tree({}, false), "missing"), ["a.ts"], DEFAULT_TEST_FILE_SUFFIXES)).toMatchObject({ ok: false });
  });
});
