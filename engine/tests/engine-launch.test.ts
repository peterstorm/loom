/**
 * ADR-0115: the CLI's launcher runs the engine a TaskGraph is pinned to.
 * The choice reads only the governing graph's pin and the copy's marker, and
 * every fault runs the invocation's own engine, never a third.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import { locateDeclaredTaskGraph } from "../src/config";
import { BUN_IN_ROOT, ROOT_START } from "../src/core/bun-root-start";
import { engineRevisionOf } from "../src/core/engine-revision-pin";
import {
  ENGINE_LAUNCHER_ROOT_VARIABLE,
  ENGINE_MATERIALIZATION_MARKER,
  ENGINE_USE_REFRESH_MS,
  materializationMarkerText,
  materializedEngineRoot,
} from "../src/core/engine-store";
import { canonicalTaskGraphPath } from "../src/core/engine-owned-paths";
import { cliMainModule, launchNotice, launchTaskGraphPath, resolveEngineLaunch } from "../src/engine-launch";
import { SESSION_DIRECTORY_VARIABLE, enterSessionDirectory } from "../src/session-directory";
import { canonicalTempDir } from "./fixtures/canonical-temp-dir";

const REV_A = engineRevisionOf(`sha256:${"a".repeat(64)}`);
const REV_B = engineRevisionOf(`sha256:${"b".repeat(64)}`);
const WORKTREE_ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const CLI = join(WORKTREE_ROOT, "engine", "src", "cli.ts");
const NOW = Date.UTC(2026, 11, 1);

/** The graph path the engine's one entry point locates from `cwd`; a refusal fails the test. */
const engineGraphPath = (cwd: string): string => {
  const located = locateDeclaredTaskGraph(cwd);
  if (!located.ok) throw new Error(located.error.reason);
  return located.value.graphPath;
};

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
  resolveEngineLaunch({ env, cwd: () => cwd, ownRoot, args, nowMs: NOW });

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

  it("never skips an unreadable State File for another: it governs, as it does for the engine (fail closed)", () => {
    if (process.getuid?.() === 0) return; // root reads through any mode
    const root = project(REV_A);
    const nested = join(root, "packages", "app");
    const blocked = join(nested, ".claude");
    mkdirSync(join(blocked, "state"), { recursive: true });
    writeFileSync(join(nested, canonicalTaskGraphPath(".claude")), "{}");
    chmodSync(blocked, 0o000);
    try {
      expect(launchTaskGraphPath({}, nested)).toBe(join(nested, canonicalTaskGraphPath(".claude")));
      expect(launch({ LOOM_ENGINE_STORE: storeWith(REV_A) }, nested)).toEqual({ kind: "own", reason: "unpinned" });
    } finally {
      chmodSync(blocked, 0o755);
    }
  });
});

describe("the State File the launcher and the engine govern by", () => {
  /** Run `body` with the engine's view of the environment the launcher's `{}` stands for: Claude Code, no override. */
  function asClaudeCodeWithoutOverride<T>(body: () => T): T {
    const names = ["PI_CODING_AGENT", "PI_CODING_AGENT_DIR", "LOOM_STATE_PATH"] as const;
    const saved = names.map((name) => [name, process.env[name]] as const);
    for (const name of names) delete process.env[name];
    try {
      return body();
    } finally {
      for (const [name, value] of saved) if (value !== undefined) process.env[name] = value;
    }
  }

  it("property: over generated trees, the launcher picks the graph config.ts locateDeclaredTaskGraph picks, or none where it would create one", () => {
    const layouts = fc.record({
      depth: fc.integer({ min: 0, max: 3 }),
      atCwd: fc.boolean(),
      between: fc.boolean(),
      atRoot: fc.boolean(),
      innerRepository: fc.boolean(),
    });
    asClaudeCodeWithoutOverride(() => fc.assert(fc.property(layouts, ({ depth, atCwd, between, atRoot, innerRepository }) => {
      const root = temp("loom-launch-parity-");
      execFileSync("git", ["init", "--quiet"], { cwd: root });
      const chain = Array.from({ length: depth }, (_, index) => `d${index}`);
      const cwd = join(root, ...chain);
      mkdirSync(cwd, { recursive: true });
      if (innerRepository && depth > 0) execFileSync("git", ["init", "--quiet"], { cwd });
      const plant = (directory: string): void => {
        const path = join(directory, canonicalTaskGraphPath(".claude"));
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, "{}");
      };
      if (atCwd) plant(cwd);
      if (between && depth > 1) plant(join(root, "d0"));
      if (atRoot) plant(root);

      const engine = engineGraphPath(cwd);
      expect(launchTaskGraphPath({}, cwd)).toBe(existsSync(engine) ? engine : null);
    }), { numRuns: 40 }));
  }, 60_000);

  it.each([
    ["under the working directory", "d0"],
    ["at the repository root", "."],
  ] as const)("names the file the engine names for a working directory reached through a symlinked ancestor, graph %s", (_label, at) => {
    // macOS's tmpdir sits behind `/var` → `/private/var`. Git answers the
    // repository root physically and the launcher walks the path it was
    // given, so the two may spell the path differently, but never a different file.
    const parent = temp("loom-launch-alias-");
    const root = join(parent, "real");
    mkdirSync(join(root, "d0"), { recursive: true });
    execFileSync("git", ["init", "--quiet"], { cwd: root });
    const graph = join(root, at, canonicalTaskGraphPath(".claude"));
    mkdirSync(dirname(graph), { recursive: true });
    writeFileSync(graph, "{}");
    symlinkSync(root, join(parent, "alias"));
    const cwd = join(parent, "alias", "d0");

    const engine = asClaudeCodeWithoutOverride(() => engineGraphPath(cwd));
    const launcher = launchTaskGraphPath({}, cwd);
    expect(launcher).not.toBeNull();
    expect(realpathSync(launcher ?? "")).toBe(realpathSync(engine));
    // The engine resolves its base first (ADR-0116), so it spells the file physically.
    expect(engine).toBe(graph);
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

  it("is its own outcome when choosing fails, carrying the cause, and is never mistaken for no graph", () => {
    const store = storeWith(REV_A);
    expect(resolveEngineLaunch({
      env: { LOOM_ENGINE_STORE: store }, cwd: () => { throw new Error("the working directory is gone"); }, ownRoot: "/plugins/loom", args: [],
    })).toEqual({ kind: "own", reason: "launch-fault", cause: "the working directory is gone" });
    const hostile = new Proxy<Record<string, string>>({}, { get: () => { throw new Error("environment unreadable"); } });
    expect(resolveEngineLaunch({ env: hostile, cwd: () => project(REV_A), ownRoot: "/plugins/loom", args: [] }))
      .toEqual({ kind: "own", reason: "launch-fault", cause: "environment unreadable" });
  });

  it("refreshes the copy's last use when it runs it (the throttle is engine-store-observation's)", () => {
    const store = storeWith(REV_A);
    const marker = join(materializedEngineRoot(store, REV_A), ENGINE_MATERIALIZATION_MARKER);
    const old = new Date(NOW - 2 * ENGINE_USE_REFRESH_MS);
    utimesSync(marker, old, old);
    launch({ LOOM_ENGINE_STORE: store }, project(REV_A));
    expect(statSync(marker).mtimeMs).toBe(NOW);
  });
});

describe("launchNotice", () => {
  it("speaks for a missing copy and a fault while choosing, and is silent otherwise", () => {
    expect(launchNotice({ kind: "unmaterialized", revision: REV_A, root: "/s/a" }))
      .toContain(`pinned to engine ${REV_A}, but no materialized copy exists at /s/a`);
    expect(launchNotice({ kind: "own", reason: "launch-fault", cause: "EMFILE" }))
      .toContain("could not be chosen (EMFILE); running the plugin checkout");
    expect(launchNotice({ kind: "materialized", revision: REV_A, root: "/s/a" })).toBeNull();
    for (const reason of ["pi", "store-unnamed", "store-off", "adoption", "no-graph", "unpinned", "is-pinned-copy"] as const) {
      expect(launchNotice({ kind: "own", reason })).toBeNull();
    }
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

  it("enters the session's directory a hook names before it looks for the graph, and hands the name to no child", () => {
    const probe = join(temp("loom-launch-out-"), "probe.json");
    const store = storeWith(REV_A, [
      `import { writeFileSync } from "node:fs";`,
      `writeFileSync(${JSON.stringify(probe)}, JSON.stringify({ cwd: process.cwd(), named: process.env.${SESSION_DIRECTORY_VARIABLE} ?? null }));`,
    ].join("\n"));
    const session = project(REV_A);
    const result = run("/", { LOOM_ENGINE_STORE: store, [SESSION_DIRECTORY_VARIABLE]: session }, ["pre-tool-use", "rules-gate"]);
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(readFileSync(probe, "utf8"))).toEqual({ cwd: session, named: null });
  });

  it("runs no engine when the session's directory is gone: from / it would judge by another graph", () => {
    const gone = join(temp("loom-launch-gone-"), "gone");
    const result = run("/", { [SESSION_DIRECTORY_VARIABLE]: gone }, ["pre-tool-use", "rules-gate"]);
    expect({ status: result.status, stdout: result.stdout }).toEqual({ status: 1, stdout: "" });
    expect(result.stderr).toContain(`the session's directory ${JSON.stringify(gone)} cannot be entered`);
  });

  it("enters the directory a command was typed in, and says so when the shell names none", () => {
    const probe = join(temp("loom-launch-out-"), "probe.json");
    const store = storeWith(REV_A, `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(probe)}, process.cwd());`);
    const typed = project(REV_A);
    // The PWD is another program's: the shell corrects it.
    const env = { ...process.env, PI_CODING_AGENT: "", PI_CODING_AGENT_DIR: "", LOOM_ENGINE_STORE: store, PWD: "/" };
    const command = `${BUN_IN_ROOT} '${CLI}' helper orchestration status`;
    const result = spawnSync("bash", ["--norc", "-c", command], { cwd: typed, encoding: "utf8", input: "", env });
    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(probe, "utf8")).toBe(typed);

    rmSync(probe);
    const nameless = spawnSync("bash", ["--norc", "-c", `unset PWD; ${command}`], { cwd: typed, encoding: "utf8", input: "", env });
    expect({ status: nameless.status, stdout: nameless.stdout, ran: existsSync(probe) }).toEqual({ status: 1, stdout: "", ran: false });
    expect(nameless.stderr).toContain(`name the directory in ${SESSION_DIRECTORY_VARIABLE}`);
  });

  it("names its routed CLI module by package root", () => {
    expect(cliMainModule("/s/abc")).toBe("/s/abc/engine/src/cli-main.ts");
  });
});

describe("enterSessionDirectory", () => {
  const started = (env: Record<string, string | undefined>, ...execArgv: readonly string[]) => ({ env, execArgv });
  const never = (): void => { throw new Error("entered"); };

  it("enters what a hook names, once, and stays where bun was started when nothing names a directory", () => {
    const entered: string[] = [];
    const enter = (directory: string): void => { entered.push(directory); };
    const env: Record<string, string | undefined> = { [SESSION_DIRECTORY_VARIABLE]: "/repo", PWD: "/elsewhere" };
    expect(enterSessionDirectory(started(env), enter)).toEqual({ kind: "entered", directory: "/repo" });
    expect(enterSessionDirectory(started(env), enter)).toEqual({ kind: "unnamed" });
    expect({ entered, env }).toEqual({ entered: ["/repo"], env: { PWD: "/elsewhere" } });
  });

  it("enters the shell's directory when bun was started in /, unless a hook names another", () => {
    const enter = (): void => {};
    expect(enterSessionDirectory(started({ PWD: "/repo" }, ROOT_START), enter)).toEqual({ kind: "entered", directory: "/repo" });
    expect(enterSessionDirectory(started({ PWD: "/", [SESSION_DIRECTORY_VARIABLE]: "/repo" }, ROOT_START), enter)).toEqual({ kind: "entered", directory: "/repo" });
  });

  it.each([
    ["", "the hook script found no working directory; it may have been removed"],
    [".", "it is not an absolute path"],
    ["repo", "it is not an absolute path"],
  ])("refuses %j from a hook, which would be looked up from the directory the runtime started in", (directory, cause) => {
    expect(enterSessionDirectory(started({ [SESSION_DIRECTORY_VARIABLE]: directory, PWD: "/repo" }, ROOT_START), never))
      .toEqual({ kind: "refused", directory, cause });
  });

  it.each([
    [undefined, "", `the shell exports no PWD; name the directory in ${SESSION_DIRECTORY_VARIABLE}`],
    ["repo", "repo", "it is not an absolute path"],
  ])("refuses a PWD of %j when a command was started in /", (PWD, directory, cause) => {
    expect(enterSessionDirectory(started({ PWD }, ROOT_START), never)).toEqual({ kind: "refused", directory, cause });
  });

  it("says which directory it could not enter, and why, and still takes the name out", () => {
    const env: Record<string, string | undefined> = { [SESSION_DIRECTORY_VARIABLE]: "/gone" };
    expect(enterSessionDirectory(started(env), () => { throw new Error("ENOENT"); })).toEqual({ kind: "refused", directory: "/gone", cause: "ENOENT" });
    expect(env).toEqual({});
  });
});
