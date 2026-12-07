/**
 * The repository read behind the Symbol Removal rule (loom#346): every file of
 * the named Reference Families, path → text, over a real directory inside and
 * outside Git, failing closed on a file it cannot read.
 */

import { afterEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { readRemovalSources } from "../../src/utils/symbol-removal-scan";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";

let dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs = [];
});

function tree(files: Readonly<Record<string, string>>, git: boolean): string {
  const root = canonicalTempDir("loom-removal-scan-");
  dirs.push(root);
  if (git) execFileSync("git", ["init", "--quiet"], { cwd: root });
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

const FILES = {
  "src/catalogue/hysteresis.ts": "export function hysteresis() {}\n",
  "src/alerts/router.tsx": "hysteresis();\n",
  "src/Legacy.java": "class Legacy {}\n",
  "docs/adr/ADR-0007.md": "hysteresis\n",
  "node_modules/pkg/index.js": "hysteresis();\n",
};

describe("readRemovalSources", () => {
  it.each([true, false])("reads every file of the named families and no other (git: %s)", (git) => {
    const root = tree(FILES, git);
    if (git) writeFileSync(join(root, ".gitignore"), "node_modules/\n");

    expect(readRemovalSources(root, new Set(["ecmascript"]))).toEqual({
      ok: true,
      value: new Map([
        ["src/alerts/router.tsx", "hysteresis();\n"],
        ["src/catalogue/hysteresis.ts", "export function hysteresis() {}\n"],
      ]),
    });
    const both = readRemovalSources(root, new Set(["ecmascript", "jvm"]));
    expect(both.ok && [...both.value.keys()].sort()).toEqual(["src/Legacy.java", "src/alerts/router.tsx", "src/catalogue/hysteresis.ts"]);
  });

  it("reads nothing, not even the root, when no removal names a family", () => {
    expect(readRemovalSources("/nonexistent-root", new Set())).toEqual({ ok: true, value: new Map() });
  });

  it("omits a file Git lists that is gone from the working tree: it is absent", () => {
    const root = tree(FILES, true);
    writeFileSync(join(root, ".gitignore"), "node_modules/\n");
    execFileSync("git", ["add", "src"], { cwd: root });
    unlinkSync(join(root, "src/alerts/router.tsx"));

    const read = readRemovalSources(root, new Set(["ecmascript"]));

    expect(read.ok && [...read.value.keys()]).toEqual(["src/catalogue/hysteresis.ts"]);
  });

  it("refuses a file too large to read, never reading it as referencing nothing", () => {
    const root = tree({ ...FILES, "src/generated.ts": "x".repeat(4 * 1024 * 1024 + 1) }, true);
    expect(readRemovalSources(root, new Set(["ecmascript"]))).toEqual({
      ok: false,
      error: "file src/generated.ts is larger than 4194304 bytes and cannot be scanned",
    });
  });

  it.skipIf(process.getuid?.() === 0)("refuses a file it cannot read", () => {
    const root = tree(FILES, true);
    chmodSync(join(root, "src/alerts/router.tsx"), 0o000);
    const read = readRemovalSources(root, new Set(["ecmascript"]));
    chmodSync(join(root, "src/alerts/router.tsx"), 0o600);
    expect(read).toMatchObject({ ok: false, error: expect.stringContaining("cannot read file src/alerts/router.tsx") });
  });

  it("refuses a symlinked source whose target leaves the repository", () => {
    const outside = tree({ "caller.ts": "hysteresis();\n" }, false);
    const root = tree(FILES, true);
    symlinkSync(join(outside, "caller.ts"), join(root, "src/escape.ts"));

    expect(readRemovalSources(root, new Set(["ecmascript"]))).toEqual({
      ok: false,
      error: `file src/escape.ts is a symlink to ${join(outside, "caller.ts")}, outside the repository; ` +
        "it cannot be scanned, so whether it references a removed symbol is unknown",
    });
  });
});
