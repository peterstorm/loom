/**
 * ADR-0115: the CLI's launcher runs the engine a TaskGraph is pinned to.
 * The choice reads only the governing graph's pin and the copy's marker, and
 * every fault runs the invocation's own engine, never a third.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { engineRevisionOf } from "../src/core/engine-revision-pin";
import {
  ENGINE_LAUNCHER_ROOT_VARIABLE,
  ENGINE_MATERIALIZATION_MARKER,
  ENGINE_USE_REFRESH_MS,
  materializationMarkerText,
  materializedEngineRoot,
} from "../src/core/engine-store";
import { canonicalTaskGraphPath } from "../src/core/engine-owned-paths";
import { cliMainModule, launchTaskGraphPath, resolveEngineLaunch } from "../src/engine-launch";
import { canonicalTempDir } from "./fixtures/canonical-temp-dir";

const REV_A = engineRevisionOf(`sha256:${"a".repeat(64)}`);
const REV_B = engineRevisionOf(`sha256:${"b".repeat(64)}`);
const WORKTREE_ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const CLI = join(WORKTREE_ROOT, "engine", "src", "cli.ts");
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

/** A repository whose Claude Code State File is pinned to `revision` (or unpinned). */
function project(revision?: string): string {
  const root = temp("loom-launch-project-");
  mkdirSync(join(root, ".git"));
  const statePath = join(root, canonicalTaskGraphPath(".claude"));
  mkdirSync(dirname(statePath), { recursive: true });
  writeFileSync(statePath, JSON.stringify({
    current_phase: "execute", tasks: [],
    ...(revision === undefined ? {} : { engine_revision: { schemaVersion: 1, kind: "pinned", revision, adoptions: [] } }),
  }));
  return root;
}

/** A store holding a complete copy of `revision`, whose routed CLI is `cliMain`'s source. */
function storeWith(revision: typeof REV_A, cliMain = "", markerRevision = revision): string {
  const store = temp("loom-launch-store-");
  const root = materializedEngineRoot(store, revision);
  mkdirSync(join(root, "engine", "src"), { recursive: true });
  writeFileSync(join(root, "engine", "src", "cli-main.ts"), cliMain);
  writeFileSync(join(root, ENGINE_MATERIALIZATION_MARKER), materializationMarkerText(markerRevision));
  return store;
}

const launch = (env: Record<string, string>, cwd: string, args: readonly string[] = ["subagent-stop", "dispatch"], ownRoot = "/plugins/loom") =>
  resolveEngineLaunch({ env, cwd, ownRoot, args, nowMs: NOW });

describe("launchTaskGraphPath", () => {
  it("takes an existing LOOM_STATE_PATH, and only an existing one", () => {
    const root = project(REV_A);
    const statePath = join(root, canonicalTaskGraphPath(".claude"));
    expect(launchTaskGraphPath({ LOOM_STATE_PATH: statePath }, "/")).toBe(statePath);
    expect(launchTaskGraphPath({ LOOM_STATE_PATH: join(root, "absent.json") }, root)).toBeNull();
  });

  it("finds the State File as the engine does: under the working directory, else at its repository's root, and no further", () => {
    const root = project(REV_A);
    const nested = join(root, "packages", "app");
    mkdirSync(nested, { recursive: true });
    expect(launchTaskGraphPath({}, nested)).toBe(join(root, canonicalTaskGraphPath(".claude")));
    const between = join(root, "packages");
    mkdirSync(join(between, ".claude", "state"), { recursive: true });
    writeFileSync(join(between, canonicalTaskGraphPath(".claude")), "{}");
    expect(launchTaskGraphPath({}, nested)).toBe(join(root, canonicalTaskGraphPath(".claude")));
    expect(launchTaskGraphPath({}, between)).toBe(join(between, canonicalTaskGraphPath(".claude")));
    const inner = join(nested, "inner-repo");
    mkdirSync(join(inner, ".git"), { recursive: true });
    expect(launchTaskGraphPath({}, inner)).toBeNull();
    const worktree = join(nested, "linked-worktree");
    mkdirSync(worktree);
    writeFileSync(join(worktree, ".git"), "gitdir: /elsewhere");
    expect(launchTaskGraphPath({}, worktree)).toBeNull();
  });
});

describe("resolveEngineLaunch", () => {
  it("runs the materialized copy of a pinned graph's revision", () => {
    const store = storeWith(REV_A);
    expect(launch({ LOOM_ENGINE_STORE: store }, project(REV_A)))
      .toEqual({ kind: "materialized", revision: REV_A, root: materializedEngineRoot(store, REV_A) });
  });

  it("says a pinned graph's copy is missing, or is not that revision, and runs its own engine", () => {
    const store = storeWith(REV_B);
    expect(launch({ LOOM_ENGINE_STORE: store }, project(REV_A)))
      .toEqual({ kind: "unmaterialized", revision: REV_A, root: materializedEngineRoot(store, REV_A) });
    const forged = storeWith(REV_A, "", REV_B);
    expect(launch({ LOOM_ENGINE_STORE: forged }, project(REV_A))).toMatchObject({ kind: "unmaterialized", revision: REV_A });
  });

  it.each([
    ["Pi", { PI_CODING_AGENT: "true" }, undefined, "pi"],
    ["a store switched off", { LOOM_ENGINE_STORE: "off" }, undefined, "store-off"],
    ["a store that names no directory", { LOOM_ENGINE_STORE: "relative/store" }, undefined, "store-unnamed"],
    ["an adoption", {}, ["helper", "orchestration", "adopt-engine-revision", "--reason", "r"], "adoption"],
  ] as const)("runs its own engine for %s", (_label, env, args, reason) => {
    const store = storeWith(REV_A);
    expect(launch({ LOOM_ENGINE_STORE: store, ...env }, project(REV_A), args)).toEqual({ kind: "own", reason });
  });

  it("runs its own engine for an unpinned graph, no graph, an unreadable graph, and the pinned copy itself", () => {
    const store = storeWith(REV_A);
    expect(launch({ LOOM_ENGINE_STORE: store }, project())).toEqual({ kind: "own", reason: "unpinned" });
    const bare = temp("loom-launch-bare-");
    mkdirSync(join(bare, ".git"));
    expect(launch({ LOOM_ENGINE_STORE: store }, bare)).toEqual({ kind: "own", reason: "no-graph" });
    const corrupt = project(REV_A);
    writeFileSync(join(corrupt, canonicalTaskGraphPath(".claude")), "{not json");
    expect(launch({ LOOM_ENGINE_STORE: store }, corrupt)).toEqual({ kind: "own", reason: "unpinned" });
    expect(launch({ LOOM_ENGINE_STORE: store }, project(REV_A), undefined, materializedEngineRoot(store, REV_A)))
      .toEqual({ kind: "own", reason: "is-pinned-copy" });
  });

  it("refreshes the copy's last use, at most once per refresh interval", () => {
    const store = storeWith(REV_A);
    const marker = join(materializedEngineRoot(store, REV_A), ENGINE_MATERIALIZATION_MARKER);
    const old = new Date(NOW - 2 * ENGINE_USE_REFRESH_MS);
    utimesSync(marker, old, old);
    launch({ LOOM_ENGINE_STORE: store }, project(REV_A));
    expect(statSync(marker).mtimeMs).toBe(NOW);
    const recent = new Date(NOW - ENGINE_USE_REFRESH_MS / 2);
    utimesSync(marker, recent, recent);
    launch({ LOOM_ENGINE_STORE: store }, project(REV_A));
    expect(statSync(marker).mtimeMs).toBe(recent.getTime());
  });
});

describe("the launcher, end to end", () => {
  const run = (cwd: string, env: Record<string, string>, args: readonly string[]) =>
    spawnSync("bun", [CLI, ...args], {
      cwd,
      encoding: "utf8",
      input: "",
      env: { ...process.env, PI_CODING_AGENT: "", PI_CODING_AGENT_DIR: "", ...env },
    });

  it("loads the pinned copy's routed CLI in this process, with this invocation's argv, and publishes the root it entered", () => {
    const out = temp("loom-launch-out-");
    const probe = join(out, "probe.json");
    const store = storeWith(REV_A, [
      `import { writeFileSync } from "node:fs";`,
      `writeFileSync(${JSON.stringify(probe)}, JSON.stringify({ argv: process.argv.slice(2), entered: process.env.${ENGINE_LAUNCHER_ROOT_VARIABLE} }));`,
      `process.exitCode = 7;`,
    ].join("\n"));
    const result = run(project(REV_A), { LOOM_ENGINE_STORE: store }, ["helper", "orchestration", "status"]);
    expect(result.status, result.stderr).toBe(7);
    expect(JSON.parse(readFileSync(probe, "utf8"))).toEqual({ argv: ["helper", "orchestration", "status"], entered: WORKTREE_ROOT });
  });

  it("runs its own engine, and says why, for a pinned graph with no copy", () => {
    const store = temp("loom-launch-empty-store-");
    const result = run(project(REV_A), { LOOM_ENGINE_STORE: store }, ["helper", "no-such-handler"]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`pinned to engine ${REV_A}, but no materialized copy exists at ${materializedEngineRoot(store, REV_A)}`);
    expect(result.stderr).toContain("Unknown handler: helper/no-such-handler");
  });

  it("names a copy it cannot load, and runs its own engine", () => {
    const store = storeWith(REV_A, `import "./missing-module-of-a-broken-copy";`);
    const result = run(project(REV_A), { LOOM_ENGINE_STORE: store }, ["helper", "no-such-handler"]);
    expect(result.stderr).toContain(`the materialized engine ${REV_A} at ${materializedEngineRoot(store, REV_A)} could not be loaded`);
    expect(result.stderr).toContain("Unknown handler: helper/no-such-handler");
    expect(result.status).toBe(1);
  });

  it("names its routed CLI module by package root", () => {
    expect(cliMainModule("/s/abc")).toBe("/s/abc/engine/src/cli-main.ts");
  });
});
