/**
 * The repository read behind the Removal rule (loom#346, loom#365): every file
 * the read scope names, path → text, over a real directory inside and outside
 * Git, leaving out binary files, engine-owned paths and Orchestration Records,
 * failing closed on a
 * file it cannot read.
 */

import { afterEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { RemovalReadScope } from "../../src/core/removals";
import { nothingRead, readRemovalSources } from "../../src/utils/removal-scan";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";

let dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs = [];
});

function tree(files: Readonly<Record<string, string | Buffer>>, git: boolean): string {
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

const families = (...named: readonly ("ecmascript" | "jvm")[]): RemovalReadScope => ({ kind: "families", families: new Set(named) });
const EVERY: RemovalReadScope = { kind: "every-text-file" };

const pathsOf = (read: ReturnType<typeof readRemovalSources>): readonly string[] | string =>
  (read.ok ? [...read.value.texts.keys()].sort() : read.error);

describe("readRemovalSources", () => {
  it.each([true, false])("reads every file of the named families and no other (git: %s)", (git) => {
    const root = tree(FILES, git);
    if (git) writeFileSync(join(root, ".gitignore"), "node_modules/\n");

    const scope = families("ecmascript");
    expect(readRemovalSources(root, scope)).toEqual({
      ok: true,
      value: {
        scope,
        texts: new Map([
          ["src/alerts/router.tsx", "hysteresis();\n"],
          ["src/catalogue/hysteresis.ts", "export function hysteresis() {}\n"],
        ]),
        scanned: expect.any(Function),
      },
    });
    expect(pathsOf(readRemovalSources(root, families("ecmascript", "jvm")))).toEqual(["src/Legacy.java", "src/alerts/router.tsx", "src/catalogue/hysteresis.ts"]);
  });

  it("reads every text file once a file is removed, but no binary file and no Orchestration Record (loom#365)", () => {
    const root = tree({
      ...FILES,
      "assets/logo.png": Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00]), Buffer.alloc(5 * 1024 * 1024, 1)]),
      ".claude/plans/2026-12-07-strip.md": "Delete src/catalogue/hysteresis.ts.\n",
      ".claude/state/active_task_graph.json": "{}\n",
    }, true);
    writeFileSync(join(root, ".gitignore"), "node_modules/\n");

    expect(pathsOf(readRemovalSources(root, EVERY))).toEqual([
      ".gitignore",
      "docs/adr/ADR-0007.md",
      "src/Legacy.java",
      "src/alerts/router.tsx",
      "src/catalogue/hysteresis.ts",
    ]);
  });

  it("reads nothing, not even the root, when no removal names a family", () => {
    const scope = families();
    const nothing = { ok: true, value: { scope, texts: new Map(), scanned: expect.any(Function) } };
    expect(readRemovalSources("/nonexistent-root", scope)).toEqual(nothing);
    expect(nothingRead(scope)).toEqual(nothing);
  });

  it("omits a file Git lists that is gone from the working tree: it is absent", () => {
    const root = tree(FILES, true);
    writeFileSync(join(root, ".gitignore"), "node_modules/\n");
    execFileSync("git", ["add", "src"], { cwd: root });
    unlinkSync(join(root, "src/alerts/router.tsx"));

    expect(pathsOf(readRemovalSources(root, families("ecmascript")))).toEqual(["src/catalogue/hysteresis.ts"]);
  });

  it("refuses a text file too large to read, never reading it as referencing nothing", () => {
    const root = tree({ ...FILES, "src/generated.ts": "x".repeat(4 * 1024 * 1024 + 1) }, true);
    expect(readRemovalSources(root, families("ecmascript"))).toEqual({
      ok: false,
      error: "file src/generated.ts is larger than 4194304 bytes and cannot be scanned",
    });
  });

  it.skipIf(process.getuid?.() === 0)("refuses a file it cannot read", () => {
    const root = tree(FILES, true);
    chmodSync(join(root, "src/alerts/router.tsx"), 0o000);
    const read = readRemovalSources(root, families("ecmascript"));
    chmodSync(join(root, "src/alerts/router.tsx"), 0o600);
    expect(read).toMatchObject({ ok: false, error: expect.stringContaining("cannot read file src/alerts/router.tsx") });
  });

  it("refuses a symlinked source whose target leaves the repository", () => {
    const outside = tree({ "caller.ts": "hysteresis();\n" }, false);
    const root = tree(FILES, true);
    symlinkSync(join(outside, "caller.ts"), join(root, "src/escape.ts"));

    expect(readRemovalSources(root, families("ecmascript"))).toEqual({
      ok: false,
      error: `file src/escape.ts is a symlink to ${join(outside, "caller.ts")}, outside the repository; ` +
        "it cannot be scanned, so what it references is unknown",
    });
  });
});
