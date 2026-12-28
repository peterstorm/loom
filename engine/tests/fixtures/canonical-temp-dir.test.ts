/**
 * `canonicalTempDir` under a symlinked temp root, which macOS always has
 * (`/var` → `/private/var`) and Linux usually does not: a `StateManager`
 * refuses a TaskGraph whose path crosses a symlink, so a suite that opens one
 * in-process from a raw `tmpdir()` path fails on macOS alone.
 */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StateManager } from "../../src/state-manager";
import { canonicalTempDir } from "./canonical-temp-dir";

describe("canonicalTempDir under a symlinked temp root", () => {
  let base: string;

  beforeEach(() => {
    base = canonicalTempDir("loom-linked-temp-");
    mkdirSync(join(base, "real"));
    symlinkSync(join(base, "real"), join(base, "link"));
    vi.stubEnv("TMPDIR", join(base, "link"));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(base, { recursive: true, force: true });
  });

  /** The path of a TaskGraph file written under `root`. */
  function graphUnder(root: string): string {
    const path = join(root, ".claude", "state", "active_task_graph.json");
    mkdirSync(join(root, ".claude", "state"), { recursive: true });
    writeFileSync(path, "{}");
    return path;
  }

  it("gives a root whose TaskGraph a StateManager opens, where it refuses one under the raw temp path", () => {
    const raw = mkdtempSync(join(tmpdir(), "raw-"));
    expect(raw.startsWith(join(base, "link"))).toBe(true);
    // ELOOP on macOS, ENOTDIR on Linux: either way the link itself is refused.
    expect(() => StateManager.fromPath(graphUnder(raw))).toThrow(/ELOOP|ENOTDIR/);

    const root = canonicalTempDir("canonical-");
    expect(root.startsWith(join(base, "real"))).toBe(true);
    const graph = graphUnder(root);
    expect(StateManager.fromPath(graph)?.getPath()).toBe(graph);
  });
});
