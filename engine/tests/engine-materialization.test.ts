/**
 * ADR-0115: population and adoption materialize the running package in the
 * engine store under its revision, proved, whole, and reused; and the store
 * retires copies no launch has used.
 */
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { engineRevisionOf } from "../src/core/engine-revision-pin";
import {
  ENGINE_MATERIALIZATION_MARKER,
  ENGINE_RETENTION_MS,
  ENGINE_STAGING_ABANDON_MS,
  materializedEngineRoot,
  type EngineStore,
} from "../src/core/engine-store";
import type { DomainResult } from "../src/core/orchestration-contract";
import { materializationNotice, materializeEngine } from "../src/engine-materialization";
import { isMaterialized } from "../src/engine-store-observation";
import { captureLoomRuntimeIdentity } from "../src/runtime-compatibility";
import { canonicalTempDir } from "./fixtures/canonical-temp-dir";

const OTHER = engineRevisionOf(`sha256:${"0".repeat(64)}`);
const WORKTREE_ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const NOW = Date.UTC(2026, 11, 1);

const cleanup: string[] = [];
afterEach(() => {
  for (const path of cleanup.splice(0)) rmSync(path, { recursive: true, force: true });
});
const temp = (prefix: string): string => {
  const dir = canonicalTempDir(prefix);
  cleanup.push(dir);
  return dir;
};

const write = (path: string, text: string): void => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};

/** A small Loom-shaped package: the runtime revision domain, support files, harness state and dependencies. */
function fakePackage(): string {
  const root = temp("loom-materialize-package-");
  write(join(root, "package.json"), "{}");
  write(join(root, "engine", "package.json"), "{}");
  write(join(root, "engine", "bun.lock"), "lock");
  write(join(root, "engine", "src", "cli.ts"), "launcher");
  write(join(root, "engine", "src", "cli-main.ts"), "main");
  write(join(root, "pi", "extension.ts"), "pi");
  write(join(root, "agents", "code-reviewer.md"), "persona");
  write(join(root, "machines", "m.json"), "{}");
  write(join(root, ".git", "HEAD"), "ref: refs/heads/main");
  write(join(root, ".claude", "state", "active_task_graph.json"), "{}");
  write(join(root, "node_modules", "dep", "index.js"), "dep");
  write(join(root, "engine", "node_modules", "dep2", "index.js"), "dep2");
  mkdirSync(join(root, "node_modules", ".bin"));
  symlinkSync("../dep/index.js", join(root, "node_modules", ".bin", "dep"));
  return root;
}

const at = (root: string): DomainResult<EngineStore, string> => ({ ok: true, value: { kind: "at", root } });

describe("materializeEngine", () => {
  it("publishes a whole, proved copy: the package without Git or harness state, dependencies linked, marker last", () => {
    const pkg = fakePackage();
    const store = join(temp("loom-materialize-store-"), "engines");
    const revision = engineRevisionOf(captureLoomRuntimeIdentity(pkg).revision);

    const outcome = materializeEngine({ packageRoot: pkg, revision, store: at(store), nowMs: NOW });

    const root = materializedEngineRoot(store, revision);
    expect(outcome).toEqual({ kind: "materialized", root, retired: [] });
    expect(isMaterialized(root, revision)).toBe(true);
    expect(captureLoomRuntimeIdentity(root).revision).toBe(revision);
    expect(readFileSync(join(root, "agents", "code-reviewer.md"), "utf8")).toBe("persona");
    expect(readFileSync(join(root, "machines", "m.json"), "utf8")).toBe("{}");
    expect(existsSync(join(root, ".git"))).toBe(false);
    expect(existsSync(join(root, ".claude"))).toBe(false);
    expect(statSync(join(root, "node_modules", "dep", "index.js")).ino).toBe(statSync(join(pkg, "node_modules", "dep", "index.js")).ino);
    expect(statSync(join(root, "engine", "node_modules", "dep2", "index.js")).ino).toBe(statSync(join(pkg, "engine", "node_modules", "dep2", "index.js")).ino);
    expect(statSync(join(root, "engine", "src", "cli-main.ts")).ino).not.toBe(statSync(join(pkg, "engine", "src", "cli-main.ts")).ino);
    expect(lstatSync(join(root, "node_modules", ".bin", "dep")).isSymbolicLink()).toBe(true);
    expect(readlinkSync(join(root, "node_modules", ".bin", "dep"))).toBe("../dep/index.js");
    expect(readdirSync(store)).toEqual([revision.slice("sha256:".length)]);
  });

  it("reuses a copy already present, and a checkout edit after it never reaches it", () => {
    const pkg = fakePackage();
    const store = temp("loom-materialize-store-");
    const revision = engineRevisionOf(captureLoomRuntimeIdentity(pkg).revision);
    materializeEngine({ packageRoot: pkg, revision, store: at(store), nowMs: NOW });
    writeFileSync(join(pkg, "engine", "src", "cli-main.ts"), "a pull moved the checkout");

    expect(materializeEngine({ packageRoot: pkg, revision, store: at(store), nowMs: NOW }))
      .toEqual({ kind: "present", root: materializedEngineRoot(store, revision), retired: [] });
    expect(readFileSync(join(materializedEngineRoot(store, revision), "engine", "src", "cli-main.ts"), "utf8")).toBe("main");
  });

  it("refuses a copy that is not the pinned revision, publishing nothing and leaving no staging behind", () => {
    const pkg = fakePackage();
    const store = temp("loom-materialize-store-");
    const outcome = materializeEngine({ packageRoot: pkg, revision: OTHER, store: at(store), nowMs: NOW });
    expect(outcome).toMatchObject({ kind: "failed", reason: expect.stringContaining("the package changed while it was copied") });
    expect(readdirSync(store)).toEqual([]);
  });

  it("refuses a store inside the package it would copy into itself", () => {
    const pkg = fakePackage();
    const revision = engineRevisionOf(captureLoomRuntimeIdentity(pkg).revision);
    expect(materializeEngine({ packageRoot: pkg, revision, store: at(join(pkg, "store")), nowMs: NOW }))
      .toMatchObject({ kind: "failed", reason: expect.stringContaining("which it would copy into itself") });
  });

  it("refuses a package inside the store, publishing nothing", () => {
    const store = temp("loom-materialize-store-");
    const pkg = join(store, "checkout");
    cpSync(fakePackage(), pkg, { recursive: true, verbatimSymlinks: true });
    const revision = engineRevisionOf(captureLoomRuntimeIdentity(pkg).revision);
    expect(materializeEngine({ packageRoot: pkg, revision, store: at(store), nowMs: NOW }))
      .toMatchObject({ kind: "failed", reason: expect.stringContaining("lies inside the engine store") });
    expect(readdirSync(store)).toEqual(["checkout"]);
  });

  it("yields the copy a concurrent materialization published first, and leaves no staging behind", () => {
    const pkg = fakePackage();
    const store = temp("loom-materialize-store-");
    const revision = engineRevisionOf(captureLoomRuntimeIdentity(pkg).revision);
    // The race: another process publishes the same revision between this one's staging and its rename.
    const rival = join(temp("loom-materialize-rival-"), "engines");
    materializeEngine({ packageRoot: pkg, revision, store: at(rival), nowMs: NOW });
    const raced = (staged: string, root: string): void => {
      renameSync(materializedEngineRoot(rival, revision), root);
      renameSync(staged, root);
    };

    expect(materializeEngine({ packageRoot: pkg, revision, store: at(store), nowMs: NOW, publish: raced }))
      .toEqual({ kind: "present", root: materializedEngineRoot(store, revision), retired: [] });
    expect(readdirSync(store)).toEqual([revision.slice("sha256:".length)]);
    expect(isMaterialized(materializedEngineRoot(store, revision), revision)).toBe(true);
  });

  it("fails when the rename fails with no complete copy in its place, and leaves no staging behind", () => {
    const pkg = fakePackage();
    const store = temp("loom-materialize-store-");
    const revision = engineRevisionOf(captureLoomRuntimeIdentity(pkg).revision);
    const occupied = (staged: string, root: string): void => {
      mkdirSync(join(root, "half-made"), { recursive: true });
      renameSync(staged, root);
    };
    expect(materializeEngine({ packageRoot: pkg, revision, store: at(store), nowMs: NOW, publish: occupied }))
      .toMatchObject({ kind: "failed", root: materializedEngineRoot(store, revision) });
    expect(readdirSync(store)).toEqual([revision.slice("sha256:".length)]);
    expect(readdirSync(materializedEngineRoot(store, revision))).toEqual(["half-made"]);
  });

  it("fails on a copy that breaks partway, naming the cause, and leaves no staging behind", () => {
    if (process.getuid?.() === 0) return; // root reads through any mode
    const pkg = fakePackage();
    const store = temp("loom-materialize-store-");
    const revision = engineRevisionOf(captureLoomRuntimeIdentity(pkg).revision);
    const unreadable = join(pkg, "agents", "code-reviewer.md");
    chmodSync(unreadable, 0o000);
    try {
      expect(materializeEngine({ packageRoot: pkg, revision, store: at(store), nowMs: NOW }))
        .toMatchObject({ kind: "failed", reason: expect.stringContaining("code-reviewer.md") });
    } finally {
      chmodSync(unreadable, 0o644);
    }
    expect(readdirSync(store)).toEqual([]);
  });

  it("does nothing with the store off, and names a store it cannot locate", () => {
    const pkg = fakePackage();
    expect(materializeEngine({ packageRoot: pkg, revision: OTHER, store: { ok: true, value: { kind: "off" } } })).toEqual({ kind: "store-off" });
    expect(materializeEngine({ packageRoot: pkg, revision: OTHER, store: { ok: false, error: "no home" } }))
      .toEqual({ kind: "store-unnamed", reason: "no home" });
  });

  it("retires copies unused past retention and dead staging, keeping the one it serves and anything not Loom's", () => {
    const pkg = fakePackage();
    const store = temp("loom-materialize-store-");
    const revision = engineRevisionOf(captureLoomRuntimeIdentity(pkg).revision);
    const age = (path: string, ms: number) => {
      const when = new Date(NOW - ms);
      utimesSync(path, when, when);
    };
    const stale = join(store, "1".repeat(64));
    const fresh = join(store, "2".repeat(64));
    const deadStaging = join(store, `.staging-${"3".repeat(64)}-1-x`);
    const liveStaging = join(store, `.staging-${"4".repeat(64)}-2-y`);
    const foreign = join(store, "notes");
    for (const dir of [stale, fresh, deadStaging, liveStaging, foreign]) mkdirSync(dir);
    for (const dir of [stale, fresh]) writeFileSync(join(dir, ENGINE_MATERIALIZATION_MARKER), "x");
    age(join(stale, ENGINE_MATERIALIZATION_MARKER), ENGINE_RETENTION_MS + 1);
    age(join(fresh, ENGINE_MATERIALIZATION_MARKER), ENGINE_RETENTION_MS - 1);
    age(deadStaging, ENGINE_STAGING_ABANDON_MS + 1);
    age(liveStaging, 1);
    age(foreign, 10 * ENGINE_RETENTION_MS);

    const outcome = materializeEngine({ packageRoot: pkg, revision, store: at(store), nowMs: NOW });

    expect(outcome).toMatchObject({ kind: "materialized" });
    expect(outcome.kind === "materialized" ? [...outcome.retired].sort() : []).toEqual([".staging-" + "3".repeat(64) + "-1-x", "1".repeat(64)]);
    expect(readdirSync(store).sort()).toEqual([`.staging-${"4".repeat(64)}-2-y`, "2".repeat(64), revision.slice("sha256:".length), "notes"].sort());
  });
});

describe("materializationNotice", () => {
  it("tells population and adoption where the graph's hooks run, for every outcome", () => {
    expect(materializationNotice({ kind: "materialized", root: "/s/r", retired: ["x"] }, OTHER))
      .toBe(`Engine ${OTHER} is materialized at /s/r: this TaskGraph's hooks run it until the graph adopts another revision. Retired 1 unused store entry.`);
    expect(materializationNotice({ kind: "present", root: "/s/r", retired: [] }, OTHER)).toContain("is materialized at /s/r");
    expect(materializationNotice({ kind: "store-off" }, OTHER)).toContain("LOOM_ENGINE_STORE=off");
    expect(materializationNotice({ kind: "store-unnamed", reason: "no home" }, OTHER)).toContain("NOT materialized (no home)");
    expect(materializationNotice({ kind: "failed", root: "/s/r", reason: "disk full" }, OTHER))
      .toContain("NOT materialized at /s/r (disk full)");
  });
});

describe("a materialized copy of this package", () => {
  it("runs on its own: its routed CLI resolves every module and dependency from the copy", () => {
    const store = temp("loom-materialize-real-store-");
    const revision = engineRevisionOf(captureLoomRuntimeIdentity(WORKTREE_ROOT).revision);
    const outcome = materializeEngine({ packageRoot: WORKTREE_ROOT, revision, store: at(store), nowMs: NOW });
    expect(outcome.kind, JSON.stringify(outcome)).toBe("materialized");
    const root = materializedEngineRoot(store, revision);

    const result = spawnSync("bun", [join(root, "engine", "src", "cli.ts"), "helper", "no-such-handler"], {
      cwd: store,
      encoding: "utf8",
      input: "",
      env: { ...process.env, PI_CODING_AGENT: "", PI_CODING_AGENT_DIR: "" },
    });
    expect(result.stderr).toContain("Unknown handler: helper/no-such-handler");
    expect(result.status).toBe(1);
  }, 120_000);
});
