/**
 * The repository scan behind the pinning-test rule (loom#300): which test
 * files reference each declared file, over a real directory, inside and
 * outside Git, failing closed on a test it cannot read.
 */

import { afterEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { scanPinningTests } from "../../src/utils/pinning-test-scan";
import { isWalkSkippedDirectory, WALK_SKIPPED_DIRECTORIES } from "../../src/utils/repository-files";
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

  it.each([true, false])("pins only the one file an import resolves to, through the repository's tsconfig (loom#365, git: %s)", (git) => {
    const root = tree({
      "tsconfig.json": "{ // aliases\n  \"compilerOptions\": { \"paths\": { \"@/*\": [\"./src/*\"] } } }\n",
      "src/config.ts": "export const config = {};\n",
      "src/config/index.ts": "export const nested = {};\n",
      "lib/flag.ts": "export const flag = 1;\n",
      "src/flag.ts": "export const flag = 2;\n",
      "src/config.test.ts": "import { config } from \"./config\";\nimport { flag } from \"@/flag\";\n",
    }, git);

    const scan = scanPinningTests(root, ["src/config.ts", "src/config/index.ts", "src/flag.ts", "lib/flag.ts"], DEFAULT_TEST_FILE_SUFFIXES);

    expect(scan.ok && Object.fromEntries(scan.value.pinningTests)).toEqual({
      "src/config.ts": ["src/config.test.ts"],
      "src/config/index.ts": [],
      "src/flag.ts": ["src/config.test.ts"],
      "lib/flag.ts": [],
    });
  });

  it.skipIf(process.getuid?.() === 0)("refuses a module config it cannot read, never resolving imports without it", () => {
    const root = tree({ ...FILES, "tsconfig.json": "{}\n" }, true);
    chmodSync(join(root, "tsconfig.json"), 0o000);
    const scan = scanPinningTests(root, ["scripts/verify.sh"], DEFAULT_TEST_FILE_SUFFIXES);
    chmodSync(join(root, "tsconfig.json"), 0o600);
    expect(scan).toMatchObject({ ok: false, error: expect.stringContaining("cannot read module config tsconfig.json") });
  });

  it("observes nothing and reads nothing when no file is declared", () => {
    expect(scanPinningTests("/nonexistent-root", [], DEFAULT_TEST_FILE_SUFFIXES))
      .toEqual({ ok: true, value: { pinningTests: new Map(), presentPaths: new Set() } });
  });

  it("reads a test Git lists but the working tree no longer holds as pinning nothing, without failing the scan", () => {
    const root = tree({ ...FILES, "scripts/gone.test.ts": "readFileSync(\"scripts/verify.sh\");\n" }, true);
    writeFileSync(join(root, ".gitignore"), "node_modules/\n");
    execFileSync("git", ["add", "scripts"], { cwd: root });
    unlinkSync(join(root, "scripts/gone.test.ts"));

    expect(scanPinningTests(root, ["scripts/verify.sh"], DEFAULT_TEST_FILE_SUFFIXES)).toEqual({
      ok: true,
      value: {
        pinningTests: new Map([["scripts/verify.sh", ["scripts/__tests__/verify-shell.test.ts"]]]),
        presentPaths: new Set(["scripts/verify.sh"]),
      },
    });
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

  it.each([true, false])("reads a symlinked test through its target inside the repository, so it pins (git: %s)", (git) => {
    const root = tree({ ...FILES, "shared/verify-pin.ts": "readFileSync(\"scripts/verify.sh\");\n" }, git);
    if (git) writeFileSync(join(root, ".gitignore"), "node_modules/\n");
    symlinkSync("../shared/verify-pin.ts", join(root, "src/linked.test.ts"));

    const scan = scanPinningTests(root, ["scripts/verify.sh"], DEFAULT_TEST_FILE_SUFFIXES);

    expect(scan).toMatchObject({ ok: true });
    expect(scan.ok && scan.value.pinningTests.get("scripts/verify.sh"))
      .toEqual(["scripts/__tests__/verify-shell.test.ts", "src/linked.test.ts"]);
  });

  it.each([true, false])("refuses a symlinked test whose target leaves the repository (git: %s)", (git) => {
    const outside = tree({ "pin.ts": "readFileSync(\"scripts/verify.sh\");\n" }, false);
    const root = tree(FILES, git);
    symlinkSync(join(outside, "pin.ts"), join(root, "src/escape.test.ts"));

    expect(scanPinningTests(root, ["scripts/verify.sh"], DEFAULT_TEST_FILE_SUFFIXES)).toEqual({
      ok: false,
      error: `test file src/escape.test.ts is a symlink to ${join(outside, "pin.ts")}, outside the repository; ` +
        "it cannot be scanned, so whether it pins a declared file is unknown",
    });
  });

  it.each([true, false])("refuses a dangling symlinked test (git: %s)", (git) => {
    const root = tree(FILES, git);
    symlinkSync("missing-target.ts", join(root, "src/dangling.test.ts"));

    expect(scanPinningTests(root, ["scripts/verify.sh"], DEFAULT_TEST_FILE_SUFFIXES)).toMatchObject({
      ok: false,
      error: expect.stringContaining("test file src/dangling.test.ts is a symlink whose target cannot be resolved"),
    });
  });

  it.each([true, false])("refuses a symlinked test whose target is a FIFO, without waiting on it (git: %s)", (git) => {
    const root = tree(FILES, git);
    execFileSync("mkfifo", [join(root, "pipe")]);
    symlinkSync("../pipe", join(root, "src/piped.test.ts"));

    expect(scanPinningTests(root, ["scripts/verify.sh"], DEFAULT_TEST_FILE_SUFFIXES)).toEqual({
      ok: false,
      error: "test file src/piped.test.ts is not a regular file (a FIFO); it cannot be scanned, so whether it pins a declared file is unknown",
    });
  });

  // Git lists no special file, so only the walk outside Git can meet one.
  it("refuses a test path that is not a regular file outside Git", () => {
    const root = tree(FILES, false);
    execFileSync("mkfifo", [join(root, "src/pipe.test.ts")]);

    expect(scanPinningTests(root, ["scripts/verify.sh"], DEFAULT_TEST_FILE_SUFFIXES)).toEqual({
      ok: false,
      error: "test file src/pipe.test.ts is not a regular file (a FIFO); it cannot be scanned, so whether it pins a declared file is unknown",
    });
  });
});

describe("the walk outside Git", () => {
  it("skips exactly the documented directories: dot-directories and node_modules, target, build, dist", () => {
    expect(WALK_SKIPPED_DIRECTORIES).toEqual(["node_modules", "target", "build", "dist"]);
    for (const name of [...WALK_SKIPPED_DIRECTORIES, ".git", ".cache", ".venv"]) expect(isWalkSkippedDirectory(name)).toBe(true);
    for (const name of ["src", "tests", "builds", "vendor", "out", "dist-tools"]) expect(isWalkSkippedDirectory(name)).toBe(false);
  });

  it("finds a pinning test in every directory that is not skipped, and none in a skipped one", () => {
    const pin = "readFileSync(\"scripts/verify.sh\");\n";
    const root = tree({
      "scripts/verify.sh": "",
      "vendor/a.test.ts": pin,
      "builds/b.test.ts": pin,
      ...Object.fromEntries([...WALK_SKIPPED_DIRECTORIES, ".hidden"].map((dir) => [`${dir}/skipped.test.ts`, pin])),
    }, false);

    const scan = scanPinningTests(root, ["scripts/verify.sh"], DEFAULT_TEST_FILE_SUFFIXES);

    expect(scan.ok && scan.value.pinningTests.get("scripts/verify.sh")).toEqual(["builds/b.test.ts", "vendor/a.test.ts"]);
  });
});
