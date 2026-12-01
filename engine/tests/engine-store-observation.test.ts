/**
 * ADR-0115 review follow-up: the one module that observes the engine store.
 * A copy is complete exactly when its marker names its revision, and the
 * marker's mtime is the copy's last use.
 */
import { mkdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { engineRevisionOf } from "../src/core/engine-revision-pin";
import {
  ENGINE_MATERIALIZATION_MARKER,
  ENGINE_USE_REFRESH_MS,
  materializationMarkerText,
  materializedEngineRoot,
} from "../src/core/engine-store";
import { isMaterialized, refreshLastUse, storeEntries } from "../src/engine-store-observation";
import { canonicalTempDir } from "./fixtures/canonical-temp-dir";

const REV_A = engineRevisionOf(`sha256:${"a".repeat(64)}`);
const REV_B = engineRevisionOf(`sha256:${"b".repeat(64)}`);
const NOW = Date.UTC(2026, 11, 1);

const cleanup: string[] = [];
afterEach(() => {
  for (const path of cleanup.splice(0)) rmSync(path, { recursive: true, force: true });
});
const store = (): string => {
  const dir = canonicalTempDir("loom-store-observation-");
  cleanup.push(dir);
  return dir;
};
const copy = (storeRoot: string, revision: typeof REV_A, markerRevision: typeof REV_A | null = revision): string => {
  const root = materializedEngineRoot(storeRoot, revision);
  mkdirSync(root, { recursive: true });
  if (markerRevision !== null) writeFileSync(join(root, ENGINE_MATERIALIZATION_MARKER), materializationMarkerText(markerRevision));
  return root;
};

describe("isMaterialized", () => {
  it("is true exactly when the marker exists and names the revision", () => {
    const root = store();
    expect(isMaterialized(copy(root, REV_A), REV_A)).toBe(true);
    expect(isMaterialized(copy(root, REV_B, REV_A), REV_B)).toBe(false);
    expect(isMaterialized(join(root, "absent"), REV_A)).toBe(false);
  });

  it("is false for a copy with no marker: one still being made, or broken", () => {
    expect(isMaterialized(copy(store(), REV_A, null), REV_A)).toBe(false);
  });
});

describe("refreshLastUse", () => {
  it("moves the marker's mtime at most once per refresh interval, and never throws", () => {
    const marker = join(copy(store(), REV_A), ENGINE_MATERIALIZATION_MARKER);
    const old = new Date(NOW - 2 * ENGINE_USE_REFRESH_MS);
    utimesSync(marker, old, old);
    refreshLastUse(join(marker, ".."), NOW);
    expect(statSync(marker).mtimeMs).toBe(NOW);
    refreshLastUse(join(marker, ".."), NOW + ENGINE_USE_REFRESH_MS / 2);
    expect(statSync(marker).mtimeMs).toBe(NOW);
    expect(() => refreshLastUse("/nonexistent/copy", NOW)).not.toThrow();
  });
});

describe("storeEntries", () => {
  it("reads a copy's last use off its marker, and any other entry's off itself", () => {
    const root = store();
    const marker = join(copy(root, REV_A), ENGINE_MATERIALIZATION_MARKER);
    const used = new Date(NOW - 1000);
    utimesSync(marker, used, used);
    const staging = join(root, "staging-entry");
    mkdirSync(staging);
    const touched = new Date(NOW - 5000);
    utimesSync(staging, touched, touched);
    expect([...storeEntries(root)].sort((a, b) => a.name.localeCompare(b.name))).toEqual([
      { name: "a".repeat(64), lastUsedMs: used.getTime() },
      { name: "staging-entry", lastUsedMs: touched.getTime() },
    ]);
  });
});
